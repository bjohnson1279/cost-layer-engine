import { Decimal } from 'decimal.js';
import { CurrencyMismatchError, DomainInvariantError } from '../errors.js';
import type {
  AdjustmentMovementEvent,
  AuditEntrySnapshot,
  EventValuationDiff,
  IssueMovementEvent,
  LayerDepletionRecord,
  MovementEvent,
  ReceiptMovementEvent,
  ReturnMovementEvent,
  SkuEndingBalance,
  SkuValuationDiff,
  TransferMovementEvent,
  ValuationDiffResult,
  ValuationInput,
  ValuationLedger,
  ValuationLineItem
} from '../types.js';
import { sha256Hex } from '../utils/hash.js';
import {
  assertValidIanaTimezone,
  assertValidUtcTimestamp,
  compareUtcTimestamps
} from '../utils/timestamp.js';
import { compareWarehouseIds, normalizeWarehouseId, warehouseField } from '../utils/warehouse.js';
import { AuditEntry } from '../value-objects/AuditEntry.js';
import { CostLayer } from '../value-objects/CostLayer.js';
import { Money } from '../value-objects/Money.js';
import { assertValidUnitCost, roundUnitCost } from '../value-objects/UnitCost.js';
import { Quantity } from '../value-objects/Quantity.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import { KitValuationService } from './KitValuationService.js';
import { LandedCostService, type TargetableMovement } from './LandedCostService.js';
import { LayerAllocator } from './LayerAllocator.js';
import { LayerBook } from './LayerBook.js';
import { PeriodCloseService } from './PeriodCloseService.js';
import { WriteDownService } from './WriteDownService.js';
import type { AllocationContext, AllocationResult } from './PolicyRegistry.js';
import {
  addToCohort,
  bucketBalance,
  drawFromCohorts,
  type SkuState,
  type StockBucket,
  type TransferCohort
} from './StockBucket.js';

interface BucketAllocation {
  readonly depletions: readonly LayerDepletionRecord[];
  readonly totalCostMinorUnits: number;
}

interface InflowSettlement {
  /** The inflow layer after any units were used to settle a negative balance. */
  readonly layer: CostLayer;
  /** Actual cost of the settled units minus their provisional cost; booked to the settling line. */
  readonly varianceMinorUnits: number;
}

type AuditRecorder = (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void;

type BucketProvider = (
  tenantId: string,
  sku: string,
  warehouseId: string | null,
  baseUnit?: string
) => StockBucket;

function bucketKey(tenantId: string, sku: string, warehouseId: string | null): string {
  return JSON.stringify([tenantId, sku, warehouseId]);
}

const NEGATIVE_BALANCE_LAYER_PREFIX = 'NEGATIVE:';

function negativeBalanceLayerId(bucket: StockBucket): string {
  const warehouse = bucket.warehouseId === null ? '' : `:${bucket.warehouseId}`;
  return `${NEGATIVE_BALANCE_LAYER_PREFIX}${bucket.tenantId}:${bucket.sku}${warehouse}`;
}

function isNegativeBalanceLayerId(layerId: string): boolean {
  return layerId.startsWith(NEGATIVE_BALANCE_LAYER_PREFIX);
}

function writeDownOf(line: ValuationLineItem): number {
  return line.writeDown?.writeDownMinorUnits ?? 0;
}

/** Output fragment that leaves the delta out when neither side has a write-down. */
function writeDownDeltaField(baseline = 0, revised = 0): { readonly writeDownDeltaMinorUnits?: number } {
  return baseline === 0 && revised === 0 ? {} : { writeDownDeltaMinorUnits: revised - baseline };
}

export class ValuationEngine {
  private readonly allocator: LayerAllocator;
  private readonly kitService: KitValuationService;
  private readonly landedCostService = new LandedCostService();
  private readonly writeDownService = new WriteDownService();
  private readonly periodCloseService = new PeriodCloseService();

  constructor(
    allocator: LayerAllocator = new LayerAllocator(),
    kitService: KitValuationService = new KitValuationService(allocator)
  ) {
    this.allocator = allocator;
    this.kitService = kitService;
  }

  public calculate(input: ValuationInput): ValuationLedger {
    const policy = ValuationPolicyConfig.create(input.policy);
    this.periodCloseService.validate(input, policy);
    const { period, previousClose } = input;
    const buckets = new Map<string, StockBucket>();
    const skuStates = new Map<string, SkuState>();
    const auditTrail: AuditEntrySnapshot[] = [];
    let auditSeq = 1;

    const recordAnyAudit: AuditRecorder = (entry) => {
      const built = AuditEntry.create({ ...entry, sequence: auditSeq++ });
      auditTrail.push(built.toSnapshot());
    };

    const getOrCreateBucket: BucketProvider = (tenantId, sku, warehouseId, baseUnit) => {
      const key = bucketKey(tenantId, sku, warehouseId);
      const existing = buckets.get(key);
      if (existing) {
        return existing;
      }
      const skuKey = bucketKey(tenantId, sku, null);
      let shared = skuStates.get(skuKey);
      if (!shared) {
        shared = { knownLayers: new Map(), buckets: [], transferCohorts: new Map() };
        skuStates.set(skuKey, shared);
      }
      const created: StockBucket = {
        tenantId,
        sku,
        warehouseId,
        baseUnit: (baseUnit ?? policy.getBaseUnitForSku(sku)).trim().toUpperCase(),
        book: new LayerBook(policy, (layers, qty, p, ctx) => this.allocator.allocate(layers, qty, p, ctx)),
        archivedLayers: new Map(),
        shared,
        lastDepletedUnitCostMinorUnits: null,
        lastInflowUnitCostMinorUnits: null,
        negativeBalance: null
      };
      buckets.set(key, created);
      shared.buckets.push(created);
      return created;
    };

    // 1. Ingest opening snapshot layers, or the previous close
    const loadOpeningLayer = (bucket: StockBucket, layer: CostLayer): void => {
      this.registerOpeningLayer(bucket, layer);
      bucket.lastInflowUnitCostMinorUnits = layer.fullUnitCostMinorUnits;
      this.placeInflowLayer(bucket, layer);
      recordAnyAudit({
        timestampUtc: layer.receivedAt,
        timezone: layer.timezone,
        eventId: null,
        tenantId: layer.tenantId,
        sku: layer.sku,
        ...warehouseField(layer.warehouseId),
        action: 'OPENING_LAYER_LOADED',
        layerId: layer.layerId,
        message: `Loaded opening layer "${layer.layerId}" with ${layer.remainingQuantityString} ${layer.baseUnit} @ ${layer.unitCost.minorUnits} ${layer.currency}`
      });
    };

    for (const snap of input.openingLayers) {
      const layer = CostLayer.create(snap);
      if (layer.currency !== policy.currency) {
        throw new CurrencyMismatchError(policy.currency, layer.currency);
      }
      loadOpeningLayer(getOrCreateBucket(layer.tenantId, layer.sku, layer.warehouseId, layer.baseUnit), layer);
    }

    if (previousClose) {
      recordAnyAudit({
        timestampUtc: previousClose.closesAt,
        timezone: 'UTC',
        eventId: null,
        tenantId: null,
        sku: null,
        action: 'PERIOD_OPENED',
        layerId: null,
        message: `Opened from the close of period "${previousClose.periodId}" with inventory of ${previousClose.totals.endingValueMinorUnits} ${policy.currency}`,
        details: { previousCloseId: previousClose.closeId }
      });
      for (const balance of previousClose.balances) {
        const bucket = getOrCreateBucket(
          balance.tenantId, balance.sku, normalizeWarehouseId(balance.warehouseId), balance.baseUnit
        );
        for (const snap of balance.layers) {
          loadOpeningLayer(bucket, CostLayer.create(snap));
        }
        for (const snap of balance.soldOutLayers) {
          const layer = CostLayer.create(snap);
          this.registerOpeningLayer(bucket, layer);
          this.placeInflowLayer(bucket, layer);
        }
        bucket.negativeBalance = balance.negativeBalance && {
          quantity: new Decimal(balance.negativeBalance.quantity),
          valueMinorUnits: balance.negativeBalance.valueMinorUnits
        };
        bucket.lastDepletedUnitCostMinorUnits = balance.lastIssuedUnitCostMinorUnits;
        bucket.lastInflowUnitCostMinorUnits = balance.lastInflowUnitCostMinorUnits;
      }
      for (const snap of previousClose.layerOrigins) {
        const origin = CostLayer.create(snap);
        skuStates.get(bucketKey(origin.tenantId, origin.sku, null))!.knownLayers.set(origin.layerId, origin);
      }
    }
    const openingBalances = new Map([...buckets.values()].map((b) => [b, bucketBalance(b)] as const));

    // 2. Validate & deterministically order movement events chronologically
    const indexedEvents = input.events.map((event, index) => {
      const occurredAtUtc = assertValidUtcTimestamp(event.occurredAt, `events[${index}].occurredAt`);
      const timezone = assertValidIanaTimezone(event.timezone, `events[${index}].timezone`);
      this.periodCloseService.assertInPeriod(event.eventId, occurredAtUtc, input);
      return { event, occurredAtUtc, timezone, index };
    });

    const seenEventIds = new Set<string>();
    for (const { event, index } of indexedEvents) {
      if (seenEventIds.has(event.eventId)) {
        throw new DomainInvariantError(
          'DUPLICATE_EVENT_ID',
          `events[${index}] reuses eventId "${event.eventId}"; every movement event needs a unique eventId`,
          { eventId: event.eventId, index }
        );
      }
      seenEventIds.add(event.eventId);
    }

    // Movements that a LANDED_COST targets by event id; only these need to be remembered.
    const targetedEventIds = new Set(
      input.events.flatMap((event) =>
        event.type === 'LANDED_COST'
          ? (event.targets ?? []).flatMap((target) => ('eventId' in target ? [target.eventId] : []))
          : []
      )
    );
    const targetableMovements = new Map<string, TargetableMovement>();

    indexedEvents.sort((a, b) => {
      const cmp = compareUtcTimestamps(a.occurredAtUtc, b.occurredAtUtc);
      if (cmp !== 0) return cmp;
      return a.index - b.index;
    });

    const lineItems: ValuationLineItem[] = [];
    let totalReceiptsMinorUnits = 0;
    let totalCogsMinorUnits = 0;
    let totalReturnsMinorUnits = 0;
    let totalAdjustmentsMinorUnits = 0;
    let totalWriteDownsMinorUnits = 0;

    // 3. Process events sequentially
    for (const { event, occurredAtUtc, timezone } of indexedEvents) {
      if (event.type === 'TRANSFER') {
        const { line, cohorts } = this.handleTransfer(
          event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAnyAudit, targetedEventIds.has(event.eventId)
        );
        if (targetedEventIds.has(event.eventId)) {
          targetableMovements.set(event.eventId, {
            tenantId: event.tenantId,
            sku: event.sku,
            warehouseId: line.warehouseId ?? null,
            stock: { cohorts }
          });
        }
        totalCogsMinorUnits += line.cogsMinorUnits;
        lineItems.push(line);
        continue;
      }

      if (event.type === 'LANDED_COST') {
        const lines = this.landedCostService.apply(event, {
          policy,
          occurredAtUtc,
          timezone,
          findSku: (tenantId, sku) => skuStates.get(bucketKey(tenantId, sku, null)),
          findMovement: (eventId) => targetableMovements.get(eventId),
          recordAudit: recordAnyAudit
        });
        for (const line of lines) {
          totalReceiptsMinorUnits += line.receiptValueMinorUnits;
          totalCogsMinorUnits += line.cogsMinorUnits;
          lineItems.push(line);
        }
        continue;
      }

      const warehouseId = normalizeWarehouseId(event.warehouseId);

      if (event.type === 'WRITE_DOWN') {
        const line = this.writeDownService.apply(event, {
          policy,
          occurredAtUtc,
          timezone,
          bucket: buckets.get(bucketKey(event.tenantId, event.sku, warehouseId)),
          recordAudit: recordAnyAudit
        });
        totalWriteDownsMinorUnits += writeDownOf(line);
        lineItems.push(line);
        continue;
      }

      const recordAudit: AuditRecorder = (entry) =>
        recordAnyAudit({ ...warehouseField(warehouseId), ...entry });

      if (event.type === 'RECEIPT') {
        const line = this.handleReceipt(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        if (targetedEventIds.has(event.eventId)) {
          targetableMovements.set(event.eventId, {
            tenantId: event.tenantId,
            sku: event.sku,
            warehouseId,
            stock: { layerId: line.createdLayerId! }
          });
        }
        totalReceiptsMinorUnits += line.receiptValueMinorUnits;
        totalCogsMinorUnits += line.cogsMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'ISSUE') {
        const line = this.handleIssue(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        totalCogsMinorUnits += line.cogsMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'RETURN') {
        const line = this.handleReturn(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        totalReturnsMinorUnits += line.receiptValueMinorUnits;
        totalCogsMinorUnits += line.cogsMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'ADJUSTMENT') {
        const line = this.handleAdjustment(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        // Net adjustment: value added minus value removed. Shrink is not COGS, so it is
        // reported here only (see ACCOUNTING_NOTES.md section 2).
        totalAdjustmentsMinorUnits += line.receiptValueMinorUnits - line.cogsMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'KIT_BUILD') {
        const result = this.kitService.buildKit(
          event,
          occurredAtUtc,
          (tenantId, sku) => getOrCreateBucket(tenantId, sku, warehouseId).book.layersWithValues(),
          policy,
          (componentSku, quantity) =>
            this.allocateFromBucket(
              getOrCreateBucket(event.tenantId, componentSku, warehouseId, quantity.baseUnit),
              quantity,
              policy,
              { tenantId: event.tenantId, sku: componentSku, ...warehouseField(warehouseId), occurredAtUtc, timezone },
              true,
              event.eventId,
              recordAudit
            )
        );

        const kitBucket = getOrCreateBucket(event.tenantId, event.sku, warehouseId, result.kitLayer.baseUnit);
        this.registerNewLayer(kitBucket, result.kitLayer);
        const kitSettlement = this.settleNegativeBalance(
          kitBucket, result.kitLayer, policy, event.eventId, occurredAtUtc, timezone, recordAudit
        );
        this.placeInflowLayer(kitBucket, kitSettlement.layer);
        // Component cost moves from component SKUs into the kit layer, so only the
        // assembly overhead is new value entering inventory.
        const overheadMinorUnits = result.totalBuildValueMinorUnits - result.componentValuations.reduce(
          (sum, c) => sum + c.totalCostMinorUnits,
          0
        );
        totalReceiptsMinorUnits += overheadMinorUnits;
        totalCogsMinorUnits += kitSettlement.varianceMinorUnits;

        recordAudit({
          timestampUtc: occurredAtUtc,
          timezone,
          eventId: event.eventId,
          tenantId: event.tenantId,
          sku: event.sku,
          action: 'KIT_BUILD_COMPLETED',
          layerId: result.kitLayer.layerId,
          message: `Built kit "${event.sku}" qty ${result.kitLayer.remainingQuantityString} ${result.kitLayer.baseUnit} into layer "${result.kitLayer.layerId}" with rolled-up value ${result.totalBuildValueMinorUnits} ${policy.currency}`,
          details: {
            componentCount: result.componentValuations.length,
            assemblyOverheadMinorUnits: event.assemblyOverheadMinorUnits ?? 0
          }
        });

        lineItems.push({
          eventId: event.eventId,
          eventType: 'KIT_BUILD',
          tenantId: event.tenantId,
          sku: event.sku,
          ...warehouseField(warehouseId),
          occurredAtUtc,
          timezone,
          quantityBase: result.kitLayer.remainingQuantityString,
          baseUnit: result.kitLayer.baseUnit,
          cogsMinorUnits: kitSettlement.varianceMinorUnits,
          receiptValueMinorUnits: result.totalBuildValueMinorUnits,
          depletions: [],
          createdLayerId: result.kitLayer.layerId,
          kitComponents: result.componentValuations
        });
      }
    }

    // 4. Build deterministic ending balances sorted by (tenantId, sku, warehouseId)
    const sortedBuckets = [...buckets.values()].sort((a, b) => {
      const tCmp = a.tenantId.localeCompare(b.tenantId);
      return (
        tCmp || a.sku.localeCompare(b.sku) || compareWarehouseIds(a.warehouseId, b.warehouseId)
      );
    });

    const endingBalances: SkuEndingBalance[] = [];
    let totalEndingValueMinorUnits = 0;

    for (const bucket of sortedBuckets) {
      const { quantity: qtyOnHand, valueMinorUnits } = bucketBalance(bucket);
      totalEndingValueMinorUnits += valueMinorUnits;

      const weightedAvg = qtyOnHand.isZero()
        ? 0
        : roundUnitCost(
            new Decimal(valueMinorUnits).div(qtyOnHand),
            policy.roundingMode
          );

      endingBalances.push({
        tenantId: bucket.tenantId,
        sku: bucket.sku,
        ...warehouseField(bucket.warehouseId),
        baseUnit: bucket.baseUnit,
        quantityOnHand: qtyOnHand.toFixed(),
        totalValueMinorUnits: valueMinorUnits,
        weightedAverageUnitCostMinorUnits: weightedAvg,
        currency: policy.currency,
        layers: bucket.book.layersWithValues().map((l) => l.toSnapshot())
      });
    }

    const totals = {
      totalReceiptsMinorUnits,
      totalCogsMinorUnits,
      totalReturnsMinorUnits,
      totalAdjustmentsMinorUnits,
      ...(totalWriteDownsMinorUnits === 0 ? {} : { totalWriteDownsMinorUnits }),
      totalEndingValueMinorUnits,
      currency: policy.currency
    };

    const correlationId =
      input.correlationId?.trim() ||
      sha256Hex({
        policy: policy.toSnapshot(),
        openingLayers: input.openingLayers,
        events: input.events,
        period,
        previousCloseId: previousClose?.closeId
      });

    const statementId = sha256Hex({
      correlationId,
      policy: policy.toSnapshot(),
      lineItems,
      endingBalances,
      totals
    });

    const periodClose = period && this.periodCloseService.close({
      period,
      previousClose,
      policy,
      buckets: sortedBuckets,
      skuStates: skuStates.values(),
      openingBalances,
      lineItems,
      findBucket: (tenantId, sku, warehouseId) => buckets.get(bucketKey(tenantId, sku, warehouseId))
    });
    if (periodClose) {
      recordAnyAudit({
        timestampUtc: periodClose.closesAt,
        timezone: 'UTC',
        eventId: null,
        tenantId: null,
        sku: null,
        action: 'PERIOD_CLOSED',
        layerId: null,
        message: `Closed period "${periodClose.periodId}" with inventory of ${periodClose.totals.endingValueMinorUnits} ${policy.currency}`,
        details: { closeId: periodClose.closeId, previousCloseId: periodClose.previousCloseId }
      });
    }

    return {
      statementId,
      correlationId,
      policy: policy.toSnapshot(),
      currency: policy.currency,
      lineItems,
      endingBalances,
      totals,
      auditTrail,
      ...(periodClose ? { periodClose } : {})
    };
  }

  public diff(baselineInput: ValuationInput, revisedInput: ValuationInput): ValuationDiffResult {
    const baseline = this.calculate(baselineInput);
    const revised = this.calculate(revisedInput);

    if (baseline.currency !== revised.currency) {
      throw new CurrencyMismatchError(baseline.currency, revised.currency);
    }

    // One row per (tenant, SKU, warehouse), like endingBalances.
    const skuKeys = new Map<string, { tenantId: string; sku: string; warehouseId: string | null }>();
    const keyOf = (row: { tenantId: string; sku: string; warehouseId?: string }): string => {
      const parts = { tenantId: row.tenantId, sku: row.sku, warehouseId: row.warehouseId ?? null };
      const key = bucketKey(parts.tenantId, parts.sku, parts.warehouseId);
      skuKeys.set(key, parts);
      return key;
    };
    const baseSkuCogs = new Map<string, number>();
    const revSkuCogs = new Map<string, number>();
    const baseSkuWriteDowns = new Map<string, number>();
    const revSkuWriteDowns = new Map<string, number>();

    // ADJUSTMENT lines are excluded so per-SKU COGS matches totals.totalCogsMinorUnits.
    const cogsOf = (item: ValuationLineItem): number =>
      item.eventType === 'ADJUSTMENT' ? 0 : item.cogsMinorUnits;
    for (const item of baseline.lineItems) {
      const key = keyOf(item);
      baseSkuCogs.set(key, (baseSkuCogs.get(key) ?? 0) + cogsOf(item));
      baseSkuWriteDowns.set(key, (baseSkuWriteDowns.get(key) ?? 0) + writeDownOf(item));
    }
    for (const item of revised.lineItems) {
      const key = keyOf(item);
      revSkuCogs.set(key, (revSkuCogs.get(key) ?? 0) + cogsOf(item));
      revSkuWriteDowns.set(key, (revSkuWriteDowns.get(key) ?? 0) + writeDownOf(item));
    }

    const baseBalances = new Map(
      baseline.endingBalances.map((b) => {
        const key = keyOf(b);
        return [key, b] as const;
      })
    );
    const revBalances = new Map(
      revised.endingBalances.map((b) => {
        const key = keyOf(b);
        return [key, b] as const;
      })
    );

    const skuDiffs: SkuValuationDiff[] = [...skuKeys]
      .sort(([, a], [, b]) => {
        const aSku = `${a.tenantId}::${a.sku}`;
        const bSku = `${b.tenantId}::${b.sku}`;
        if (aSku !== bSku) return aSku < bSku ? -1 : 1;
        return compareWarehouseIds(a.warehouseId, b.warehouseId);
      })
      .map(([key, { tenantId, sku, warehouseId }]) => {
        const bCogs = baseSkuCogs.get(key) ?? 0;
        const rCogs = revSkuCogs.get(key) ?? 0;
        const bBal = baseBalances.get(key);
        const rBal = revBalances.get(key);
        const bQty = new Decimal(bBal?.quantityOnHand ?? '0');
        const rQty = new Decimal(rBal?.quantityOnHand ?? '0');
        const bVal = bBal?.totalValueMinorUnits ?? 0;
        const rVal = rBal?.totalValueMinorUnits ?? 0;

        return {
          tenantId,
          sku,
          ...warehouseField(warehouseId),
          baselineCogsMinorUnits: bCogs,
          revisedCogsMinorUnits: rCogs,
          cogsDeltaMinorUnits: rCogs - bCogs,
          ...writeDownDeltaField(baseSkuWriteDowns.get(key), revSkuWriteDowns.get(key)),
          baselineEndingQuantity: bQty.toFixed(),
          revisedEndingQuantity: rQty.toFixed(),
          endingQuantityDelta: rQty.minus(bQty).toFixed(),
          baselineEndingValueMinorUnits: bVal,
          revisedEndingValueMinorUnits: rVal,
          endingValueDeltaMinorUnits: rVal - bVal
        };
      });

    // A LANDED_COST has one line per layer it covers; every other event has one line.
    const lineKey = (l: ValuationLineItem): string =>
      JSON.stringify([l.eventId, ...(l.landedCost ? [l.sku, l.landedCost.targetEventId, l.landedCost.layerId] : [])]);
    const baseEventsMap = new Map(baseline.lineItems.map((l) => [lineKey(l), l] as const));
    const revEventsMap = new Map(revised.lineItems.map((l) => [lineKey(l), l] as const));
    const allLineKeys = [...new Set([...baseEventsMap.keys(), ...revEventsMap.keys()])];

    const eventDiffs: EventValuationDiff[] = allLineKeys.map((key) => {
      const b = baseEventsMap.get(key);
      const r = revEventsMap.get(key);
      const { eventId } = (r ?? b)!;
      if (!b && r) {
        return {
          eventId,
          status: 'ADDED',
          tenantId: r.tenantId,
          sku: r.sku,
          ...warehouseField(r.warehouseId ?? null),
          baselineCogsMinorUnits: 0,
          revisedCogsMinorUnits: r.cogsMinorUnits,
          cogsDeltaMinorUnits: r.cogsMinorUnits
        };
      }
      if (b && !r) {
        return {
          eventId,
          status: 'REMOVED',
          tenantId: b.tenantId,
          sku: b.sku,
          ...warehouseField(b.warehouseId ?? null),
          baselineCogsMinorUnits: b.cogsMinorUnits,
          revisedCogsMinorUnits: 0,
          cogsDeltaMinorUnits: -b.cogsMinorUnits
        };
      }
      const bLine = b!;
      const rLine = r!;
      const changed =
        bLine.cogsMinorUnits !== rLine.cogsMinorUnits ||
        bLine.receiptValueMinorUnits !== rLine.receiptValueMinorUnits ||
        writeDownOf(bLine) !== writeDownOf(rLine) ||
        bLine.quantityBase !== rLine.quantityBase ||
        bLine.warehouseId !== rLine.warehouseId ||
        bLine.transfer?.fromWarehouseId !== rLine.transfer?.fromWarehouseId ||
        bLine.transfer?.transferredValueMinorUnits !== rLine.transfer?.transferredValueMinorUnits ||
        JSON.stringify(bLine.landedCost?.capitalized) !== JSON.stringify(rLine.landedCost?.capitalized);
      return {
        eventId,
        status: changed ? 'MODIFIED' : 'UNCHANGED',
        tenantId: rLine.tenantId,
        sku: rLine.sku,
        ...warehouseField(rLine.warehouseId ?? null),
        baselineCogsMinorUnits: bLine.cogsMinorUnits,
        revisedCogsMinorUnits: rLine.cogsMinorUnits,
        cogsDeltaMinorUnits: rLine.cogsMinorUnits - bLine.cogsMinorUnits
      };
    });

    const cogsDeltaMinorUnits =
      revised.totals.totalCogsMinorUnits - baseline.totals.totalCogsMinorUnits;
    const endingValueDeltaMinorUnits =
      revised.totals.totalEndingValueMinorUnits - baseline.totals.totalEndingValueMinorUnits;
    const policyChanged =
      baseline.policy.method !== revised.policy.method ||
      baseline.policy.roundingMode !== revised.policy.roundingMode ||
      baseline.policy.returnRestockStrategy !== revised.policy.returnRestockStrategy;

    const diffId = sha256Hex({
      baselineStatementId: baseline.statementId,
      revisedStatementId: revised.statementId
    });

    const diffTimestamp =
      revised.lineItems[revised.lineItems.length - 1]?.occurredAtUtc ??
      baseline.lineItems[baseline.lineItems.length - 1]?.occurredAtUtc ??
      '1970-01-01T00:00:00.000Z';

    const auditEntry = AuditEntry.create({
      sequence: 1,
      timestampUtc: diffTimestamp,
      timezone: 'UTC',
      eventId: null,
      tenantId: null,
      sku: null,
      action: 'VALUATION_DIFF_COMPUTED',
      layerId: null,
      message: `Computed diff (${baseline.policy.method} -> ${revised.policy.method}): COGS delta ${cogsDeltaMinorUnits}, ending value delta ${endingValueDeltaMinorUnits} ${baseline.currency}`,
      details: {
        baselineStatementId: baseline.statementId,
        revisedStatementId: revised.statementId,
        policyChanged
      }
    });

    return {
      diffId,
      baselineStatementId: baseline.statementId,
      revisedStatementId: revised.statementId,
      policyChanged,
      baselineMethod: baseline.policy.method,
      revisedMethod: revised.policy.method,
      currency: baseline.currency,
      cogsDeltaMinorUnits,
      ...writeDownDeltaField(
        baseline.totals.totalWriteDownsMinorUnits,
        revised.totals.totalWriteDownsMinorUnits
      ),
      endingValueDeltaMinorUnits,
      skuDiffs,
      eventDiffs,
      auditTrail: [auditEntry.toSnapshot()]
    };
  }

  private handleReceipt(
    event: ReceiptMovementEvent,
    occurredAtUtc: string,
    timezone: string,
    policy: ValuationPolicyConfig,
    getOrCreateBucket: BucketProvider,
    recordAudit: AuditRecorder
  ): ValuationLineItem {
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_RECEIPT_QUANTITY',
        `RECEIPT event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const unitCostMinorUnits = assertValidUnitCost(
      event.unitCostMinorUnits,
      `RECEIPT "${event.eventId}" unitCostMinorUnits`
    );
    let totalCostMinorUnits: number;
    if (event.totalCostMinorUnits === undefined) {
      totalCostMinorUnits = Money.roundDecimalToMinorUnits(
        new Decimal(unitCostMinorUnits).mul(qty.baseValue),
        policy.roundingMode
      );
    } else {
      totalCostMinorUnits = Money.fromMinorUnits(event.totalCostMinorUnits, policy.currency).minorUnits;
      // The quoted unit cost must be the total divided by quantity, rounded to the
      // precision the unit cost was given in.
      const unitCost = new Decimal(unitCostMinorUnits);
      const tolerance = new Decimal(0.5).div(new Decimal(10).pow(unitCost.decimalPlaces()));
      const perUnit = new Decimal(totalCostMinorUnits).div(qty.baseValue);
      if (totalCostMinorUnits < 0 || perUnit.minus(unitCost).abs().gt(tolerance)) {
        throw new DomainInvariantError(
          'RECEIPT_COST_MISMATCH',
          `RECEIPT "${event.eventId}" totalCostMinorUnits ${totalCostMinorUnits} is ${perUnit.toSignificantDigits(10).toFixed()} per ${qty.baseUnit}, which does not match unitCostMinorUnits ${unitCostMinorUnits}`,
          { eventId: event.eventId, totalCostMinorUnits, unitCostMinorUnits, quantity: qty.baseValueString }
        );
      }
    }

    const layerId = event.layerId?.trim() || `RCPT-${event.eventId}`;
    const layer = CostLayer.create({
      layerId,
      tenantId: event.tenantId,
      sku: event.sku,
      warehouseId: event.warehouseId,
      receivedAt: occurredAtUtc,
      timezone,
      originalQuantity: qty.baseValueString,
      remainingQuantity: qty.baseValueString,
      baseUnit: qty.baseUnit,
      unitCostMinorUnits: event.unitCostMinorUnits,
      remainingValueMinorUnits: totalCostMinorUnits,
      currency: policy.currency,
      metadata: {
        lotNumber: event.lotNumber ?? null,
        serialNumber: event.serialNumber ?? null,
        receiptReference: event.referenceId ?? event.eventId,
        expiresAt: event.expiresAt ?? null
      }
    });

    const bucket = getOrCreateBucket(
      event.tenantId, event.sku, normalizeWarehouseId(event.warehouseId), qty.baseUnit
    );

    recordAudit({
      timestampUtc: occurredAtUtc,
      timezone,
      eventId: event.eventId,
      tenantId: event.tenantId,
      sku: event.sku,
      action: 'LAYER_RECEIPT',
      layerId: layer.layerId,
      message: `Ingested receipt layer "${layer.layerId}" for ${qty.baseValueString} ${qty.baseUnit} @ ${event.unitCostMinorUnits} ${policy.currency} (total ${totalCostMinorUnits})`
    });

    this.registerNewLayer(bucket, layer);
    const settlement = this.settleNegativeBalance(
      bucket, layer, policy, event.eventId, occurredAtUtc, timezone, recordAudit
    );
    this.placeInflowLayer(bucket, settlement.layer);

    return {
      eventId: event.eventId,
      eventType: 'RECEIPT',
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(bucket.warehouseId),
      occurredAtUtc,
      timezone,
      quantityBase: qty.baseValueString,
      baseUnit: qty.baseUnit,
      cogsMinorUnits: settlement.varianceMinorUnits,
      receiptValueMinorUnits: totalCostMinorUnits,
      depletions: [],
      createdLayerId: layer.layerId
    };
  }

  private handleIssue(
    event: IssueMovementEvent,
    occurredAtUtc: string,
    timezone: string,
    policy: ValuationPolicyConfig,
    getOrCreateBucket: BucketProvider,
    recordAudit: AuditRecorder
  ): ValuationLineItem {
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_ISSUE_QUANTITY',
        `ISSUE event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const bucket = getOrCreateBucket(
      event.tenantId, event.sku, normalizeWarehouseId(event.warehouseId), qty.baseUnit
    );
    const allocation = this.allocateFromBucket(
      bucket,
      qty,
      policy,
      { tenantId: event.tenantId, sku: event.sku, ...warehouseField(bucket.warehouseId), occurredAtUtc, timezone },
      true,
      event.eventId,
      recordAudit
    );

    for (const dep of allocation.depletions) {
      if (isNegativeBalanceLayerId(dep.layerId)) continue;
      recordAudit({
        timestampUtc: occurredAtUtc,
        timezone,
        eventId: event.eventId,
        tenantId: event.tenantId,
        sku: event.sku,
        action: dep.partialSplit ? 'LAYER_PARTIAL_DEPLETION' : 'LAYER_FULL_DEPLETION',
        layerId: dep.layerId,
        message: `Depleted ${dep.quantityDepleted} ${dep.baseUnit} from "${dep.layerId}" via ${policy.method} for COGS ${dep.totalCostMinorUnits} ${policy.currency}`
      });
    }

    return {
      eventId: event.eventId,
      eventType: 'ISSUE',
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(bucket.warehouseId),
      occurredAtUtc,
      timezone,
      quantityBase: qty.baseValueString,
      baseUnit: qty.baseUnit,
      cogsMinorUnits: allocation.totalCostMinorUnits,
      receiptValueMinorUnits: 0,
      depletions: allocation.depletions,
      createdLayerId: null
    };
  }

  private handleReturn(
    event: ReturnMovementEvent,
    occurredAtUtc: string,
    timezone: string,
    policy: ValuationPolicyConfig,
    getOrCreateBucket: BucketProvider,
    recordAudit: AuditRecorder
  ): ValuationLineItem {
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_RETURN_QUANTITY',
        `RETURN event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const bucket = getOrCreateBucket(
      event.tenantId, event.sku, normalizeWarehouseId(event.warehouseId), qty.baseUnit
    );

    if (policy.returnRestockStrategy === 'RETURN_TO_LAYER' && event.targetLayerId) {
      const existingActive = bucket.book.find(event.targetLayerId);
      const existingArchived = bucket.archivedLayers.get(event.targetLayerId);
      // Stock may come back to a warehouse that never held the layer it was sold from.
      const heldElsewhere = bucket.shared.knownLayers
        .get(event.targetLayerId)
        ?.heldAt(bucket.warehouseId, Quantity.zero(qty.baseUnit), 0);
      const targetLayer = existingActive ?? existingArchived ?? heldElsewhere;

      if (!targetLayer) {
        throw new DomainInvariantError(
          'RETURN_TARGET_LAYER_NOT_FOUND',
          `Cannot restock RETURN "${event.eventId}": targetLayerId "${event.targetLayerId}" not found for tenant "${event.tenantId}" SKU "${event.sku}"`
        );
      }

      const { restoredLayer, restoredValueMinorUnits } = targetLayer.restore(
        qty,
        policy.roundingMode,
        event.unitCostMinorUnits
      );

      recordAudit({
        timestampUtc: occurredAtUtc,
        timezone,
        eventId: event.eventId,
        tenantId: event.tenantId,
        sku: event.sku,
        action: 'RETURN_RESTORED_TO_LAYER',
        layerId: restoredLayer.layerId,
        message: `Restored ${qty.baseValueString} ${qty.baseUnit} back to layer "${restoredLayer.layerId}" (+${restoredValueMinorUnits} ${policy.currency})`
      });

      let restoreVarianceMinorUnits = 0;
      if (existingActive) {
        // A bucket with active layers never carries a negative balance (inflows settle it first).
        bucket.book.replace(restoredLayer);
      } else {
        bucket.archivedLayers.delete(event.targetLayerId);
        const settlement = this.settleNegativeBalance(
          bucket, restoredLayer, policy, event.eventId, occurredAtUtc, timezone, recordAudit
        );
        this.placeInflowLayer(bucket, settlement.layer);
        restoreVarianceMinorUnits = settlement.varianceMinorUnits;
      }

      return {
        eventId: event.eventId,
        eventType: 'RETURN',
        tenantId: event.tenantId,
        sku: event.sku,
        ...warehouseField(bucket.warehouseId),
        occurredAtUtc,
        timezone,
        quantityBase: qty.baseValueString,
        baseUnit: qty.baseUnit,
        cogsMinorUnits: restoreVarianceMinorUnits,
        receiptValueMinorUnits: restoredValueMinorUnits,
        depletions: [],
        createdLayerId: restoredLayer.layerId
      };
    }

    // NEW_LAYER strategy (or RETURN_TO_LAYER without targetLayerId)
    const unitCostMinorUnits =
      event.unitCostMinorUnits ?? bucket.lastDepletedUnitCostMinorUnits;
    if (unitCostMinorUnits === null || unitCostMinorUnits === undefined) {
      throw new DomainInvariantError(
        'MISSING_RETURN_UNIT_COST',
        `RETURN event "${event.eventId}" requires unitCostMinorUnits when no prior depletion exists`
      );
    }

    const totalCostMinorUnits = Money.roundDecimalToMinorUnits(
      new Decimal(unitCostMinorUnits).mul(qty.baseValue),
      policy.roundingMode
    );
    const layerId = event.layerId?.trim() || `RET-${event.eventId}`;

    const newLayer = CostLayer.create({
      layerId,
      tenantId: event.tenantId,
      sku: event.sku,
      warehouseId: event.warehouseId,
      receivedAt: occurredAtUtc,
      timezone,
      originalQuantity: qty.baseValueString,
      remainingQuantity: qty.baseValueString,
      baseUnit: qty.baseUnit,
      unitCostMinorUnits,
      remainingValueMinorUnits: totalCostMinorUnits,
      currency: policy.currency,
      metadata: {
        lotNumber: event.lotNumber ?? null,
        serialNumber: event.serialNumber ?? null,
        receiptReference: event.referenceId ?? event.eventId,
        expiresAt: event.expiresAt ?? null
      }
    });

    recordAudit({
      timestampUtc: occurredAtUtc,
      timezone,
      eventId: event.eventId,
      tenantId: event.tenantId,
      sku: event.sku,
      action: 'RETURN_NEW_LAYER',
      layerId: newLayer.layerId,
      message: `Created return layer "${newLayer.layerId}" for ${qty.baseValueString} ${qty.baseUnit} @ ${unitCostMinorUnits} ${policy.currency}`
    });

    this.registerNewLayer(bucket, newLayer);
    const settlement = this.settleNegativeBalance(
      bucket, newLayer, policy, event.eventId, occurredAtUtc, timezone, recordAudit
    );
    this.placeInflowLayer(bucket, settlement.layer);

    return {
      eventId: event.eventId,
      eventType: 'RETURN',
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(bucket.warehouseId),
      occurredAtUtc,
      timezone,
      quantityBase: qty.baseValueString,
      baseUnit: qty.baseUnit,
      cogsMinorUnits: settlement.varianceMinorUnits,
      receiptValueMinorUnits: totalCostMinorUnits,
      depletions: [],
      createdLayerId: newLayer.layerId
    };
  }

  private handleAdjustment(
    event: AdjustmentMovementEvent,
    occurredAtUtc: string,
    timezone: string,
    policy: ValuationPolicyConfig,
    getOrCreateBucket: BucketProvider,
    recordAudit: AuditRecorder
  ): ValuationLineItem {
    const rawDelta = new Decimal(event.quantityDelta);
    if (!rawDelta.isFinite() || rawDelta.isZero()) {
      throw new DomainInvariantError(
        'ZERO_ADJUSTMENT_DELTA',
        `ADJUSTMENT event "${event.eventId}" quantityDelta must be a non-zero finite number`
      );
    }

    const absQty = policy.normalizeQuantity(event.sku, rawDelta.abs().toFixed(), event.unit);
    const bucket = getOrCreateBucket(
      event.tenantId, event.sku, normalizeWarehouseId(event.warehouseId), absQty.baseUnit
    );

    if (rawDelta.isPositive()) {
      const unitCostMinorUnits =
        event.unitCostMinorUnits ??
        bucket.lastDepletedUnitCostMinorUnits ??
        bucket.lastInflowUnitCostMinorUnits;
      if (unitCostMinorUnits === null) {
        throw new DomainInvariantError(
          'MISSING_ADJUSTMENT_UNIT_COST',
          `ADJUSTMENT "${event.eventId}" adds stock to tenant "${event.tenantId}" SKU "${event.sku}" but has no unitCostMinorUnits and the SKU has no cost history; pass unitCostMinorUnits (0 is allowed)`,
          { eventId: event.eventId, tenantId: event.tenantId, sku: event.sku }
        );
      }
      const totalCostMinorUnits = Money.roundDecimalToMinorUnits(
        new Decimal(unitCostMinorUnits).mul(absQty.baseValue),
        policy.roundingMode
      );
      const layerId = event.layerId?.trim() || `ADJ-${event.eventId}`;

      const adjLayer = CostLayer.create({
        layerId,
        tenantId: event.tenantId,
        sku: event.sku,
        warehouseId: event.warehouseId,
        receivedAt: occurredAtUtc,
        timezone,
        originalQuantity: absQty.baseValueString,
        remainingQuantity: absQty.baseValueString,
        baseUnit: absQty.baseUnit,
        unitCostMinorUnits,
        remainingValueMinorUnits: totalCostMinorUnits,
        currency: policy.currency,
        metadata: {
          lotNumber: event.lotNumber ?? null,
          serialNumber: null,
          receiptReference: event.reason ?? event.eventId,
          expiresAt: event.expiresAt ?? null
        }
      });

      recordAudit({
        timestampUtc: occurredAtUtc,
        timezone,
        eventId: event.eventId,
        tenantId: event.tenantId,
        sku: event.sku,
        action: 'ADJUSTMENT_POSITIVE',
        layerId: adjLayer.layerId,
        message: `Positive adjustment +${absQty.baseValueString} ${absQty.baseUnit} into "${adjLayer.layerId}" (${totalCostMinorUnits} ${policy.currency})`
      });

      this.registerNewLayer(bucket, adjLayer);
      const settlement = this.settleNegativeBalance(
        bucket, adjLayer, policy, event.eventId, occurredAtUtc, timezone, recordAudit
      );
      this.placeInflowLayer(bucket, settlement.layer);

      return {
        eventId: event.eventId,
        eventType: 'ADJUSTMENT',
        tenantId: event.tenantId,
        sku: event.sku,
        ...warehouseField(bucket.warehouseId),
        occurredAtUtc,
        timezone,
        quantityBase: absQty.baseValueString,
        baseUnit: absQty.baseUnit,
        cogsMinorUnits: settlement.varianceMinorUnits,
        receiptValueMinorUnits: totalCostMinorUnits,
        depletions: [],
        createdLayerId: adjLayer.layerId
      };
    }

    // Negative adjustment -> deplete via active policy. Shrink does not update the
    // last-depleted cost used to price returns.
    const allocation = this.allocateFromBucket(
      bucket,
      absQty,
      policy,
      { tenantId: event.tenantId, sku: event.sku, ...warehouseField(bucket.warehouseId), occurredAtUtc, timezone },
      false,
      event.eventId,
      recordAudit
    );

    recordAudit({
      timestampUtc: occurredAtUtc,
      timezone,
      eventId: event.eventId,
      tenantId: event.tenantId,
      sku: event.sku,
      action: 'ADJUSTMENT_NEGATIVE',
      layerId: allocation.depletions[0]?.layerId ?? null,
      message: `Negative adjustment -${absQty.baseValueString} ${absQty.baseUnit} depleted ${allocation.totalCostMinorUnits} ${policy.currency}`
    });

    return {
      eventId: event.eventId,
      eventType: 'ADJUSTMENT',
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(bucket.warehouseId),
      occurredAtUtc,
      timezone,
      quantityBase: `-${absQty.baseValueString}`,
      baseUnit: absQty.baseUnit,
      cogsMinorUnits: allocation.totalCostMinorUnits,
      receiptValueMinorUnits: 0,
      depletions: allocation.depletions,
      createdLayerId: null
    };
  }

  /**
   * Moves stock between two warehouses at cost. The source is drawn down by the active policy,
   * and each drawn layer arrives as the same layer, so nothing is received or expensed. Only
   * settling a negative balance at the destination can produce COGS (the usual variance).
   * With `trackCohorts` the moved units are followed from here on, for a later LANDED_COST.
   */
  private handleTransfer(
    event: TransferMovementEvent,
    occurredAtUtc: string,
    timezone: string,
    policy: ValuationPolicyConfig,
    getOrCreateBucket: BucketProvider,
    recordAudit: AuditRecorder,
    trackCohorts: boolean
  ): { readonly line: ValuationLineItem; readonly cohorts: readonly TransferCohort[] } {
    const fromWarehouseId = normalizeWarehouseId(event.fromWarehouseId, 'fromWarehouseId');
    const toWarehouseId = normalizeWarehouseId(event.toWarehouseId, 'toWarehouseId');
    if (toWarehouseId === null) {
      throw new DomainInvariantError(
        'INVALID_WAREHOUSE_ID',
        `TRANSFER event "${event.eventId}" requires toWarehouseId`,
        { eventId: event.eventId, fieldName: 'toWarehouseId' }
      );
    }
    if (fromWarehouseId === toWarehouseId) {
      throw new DomainInvariantError(
        'SAME_WAREHOUSE_TRANSFER',
        `TRANSFER event "${event.eventId}" has the same source and destination warehouse "${toWarehouseId}"`,
        { eventId: event.eventId, warehouseId: toWarehouseId }
      );
    }
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_TRANSFER_QUANTITY',
        `TRANSFER event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const source = getOrCreateBucket(event.tenantId, event.sku, fromWarehouseId, qty.baseUnit);
    const destination = getOrCreateBucket(event.tenantId, event.sku, toWarehouseId, qty.baseUnit);

    // Always needs stock on hand, even under allowNegativeInventory: a shortfall has no layer to move.
    const allocation = source.book.allocate(qty, {
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(fromWarehouseId),
      occurredAtUtc,
      timezone
    });
    const movedCohorts = this.applyAllocation(source, allocation, false);
    const drawnLayers = new Map(
      [...allocation.updatedLayers, ...allocation.depletedArchive].map((l) => [l.layerId, l] as const)
    );

    const cohorts: TransferCohort[] = [];
    let varianceMinorUnits = 0;
    for (const dep of allocation.depletions) {
      recordAudit({
        timestampUtc: occurredAtUtc,
        timezone,
        eventId: event.eventId,
        tenantId: event.tenantId,
        sku: event.sku,
        warehouseId: toWarehouseId,
        action: 'LAYER_TRANSFERRED',
        layerId: dep.layerId,
        message: `Transferred ${dep.quantityDepleted} ${dep.baseUnit} of "${dep.layerId}" from ${fromWarehouseId === null ? 'unassigned stock' : `warehouse "${fromWarehouseId}"`} to warehouse "${toWarehouseId}" at cost ${dep.totalCostMinorUnits} ${policy.currency}`,
        details: {
          fromWarehouseId,
          toWarehouseId,
          quantity: dep.quantityDepleted,
          transferredValueMinorUnits: dep.totalCostMinorUnits
        }
      });

      const drawn = drawnLayers.get(dep.layerId)!;
      const arriving = source.shared.knownLayers
        .get(dep.layerId)!
        .heldAt(toWarehouseId, Quantity.fromBase(dep.quantityDepleted, dep.baseUnit), dep.totalCostMinorUnits)
        .withUnitCostChanges(drawn.landedUnitCostMinorUnits, drawn.writeDownUnitCostMinorUnits, policy.roundingMode);
      const settlement = this.settleNegativeBalance(
        destination, arriving, policy, event.eventId, occurredAtUtc, timezone, recordAudit
      );
      varianceMinorUnits += settlement.varianceMinorUnits;
      // Under weighted average the stock arrives at the source's average, not the receipt cost.
      destination.lastInflowUnitCostMinorUnits = dep.unitCostMinorUnits;

      // Units used up settling a negative balance are gone; the rest arrive.
      const arrived = settlement.layer.remainingQuantity.baseValue;
      for (const [cohort, quantity] of movedCohorts.get(dep.layerId) ?? []) {
        addToCohort(cohort, destination, quantity.mul(arrived).div(dep.quantityDepleted));
      }
      if (trackCohorts) {
        const cohort: TransferCohort = {
          layerId: dep.layerId,
          quantity: new Decimal(dep.quantityDepleted),
          unitCostMinorUnits: dep.unitCostMinorUnits,
          held: new Map()
        };
        addToCohort(cohort, destination, arrived);
        cohorts.push(cohort);
        const tracked = source.shared.transferCohorts;
        tracked.set(dep.layerId, [...(tracked.get(dep.layerId) ?? []), cohort]);
      }

      if (destination.book.has(dep.layerId)) {
        destination.book.merge(settlement.layer);
      } else {
        destination.archivedLayers.delete(dep.layerId);
        this.placeInflowLayer(destination, settlement.layer);
      }
    }

    const line: ValuationLineItem = {
      eventId: event.eventId,
      eventType: 'TRANSFER',
      tenantId: event.tenantId,
      sku: event.sku,
      warehouseId: toWarehouseId,
      occurredAtUtc,
      timezone,
      quantityBase: qty.baseValueString,
      baseUnit: qty.baseUnit,
      cogsMinorUnits: varianceMinorUnits,
      receiptValueMinorUnits: 0,
      depletions: allocation.depletions,
      createdLayerId: null,
      transfer: {
        fromWarehouseId,
        toWarehouseId,
        transferredValueMinorUnits: allocation.totalCostMinorUnits
      }
    };
    return { line, cohorts };
  }

  /**
   * Depletes `requested` from a bucket via the active policy and applies the result.
   * Under allowNegativeInventory, any quantity beyond what is on hand is issued at the
   * SKU's last known unit cost and carried as a negative balance until an inflow settles it.
   */
  private allocateFromBucket(
    bucket: StockBucket,
    requested: Quantity,
    policy: ValuationPolicyConfig,
    context: AllocationContext,
    updateLastDepletedCost: boolean,
    eventId: string,
    recordAudit: AuditRecorder
  ): BucketAllocation {
    const available = bucket.book.quantity;

    if (!policy.allowNegativeInventory || available.gte(requested.baseValue)) {
      const allocation = bucket.book.allocate(requested, context);
      this.applyAllocation(bucket, allocation, updateLastDepletedCost);
      return allocation;
    }

    const depletions: LayerDepletionRecord[] = [];
    let totalCostMinorUnits = 0;
    let lastUnitCostInThisAllocation: number | null = null;

    if (available.gt(0)) {
      const allocation = bucket.book.allocate(Quantity.fromBase(available, requested.baseUnit), context);
      this.applyAllocation(bucket, allocation, updateLastDepletedCost);
      depletions.push(...allocation.depletions);
      totalCostMinorUnits += allocation.totalCostMinorUnits;
      lastUnitCostInThisAllocation =
        allocation.depletions[allocation.depletions.length - 1]?.unitCostMinorUnits ?? null;
    }

    const unitCostMinorUnits =
      lastUnitCostInThisAllocation ??
      bucket.lastDepletedUnitCostMinorUnits ??
      bucket.lastInflowUnitCostMinorUnits;
    if (unitCostMinorUnits === null) {
      throw new DomainInvariantError(
        'NEGATIVE_INVENTORY_NO_COST_BASIS',
        `Cannot issue tenant "${context.tenantId}" SKU "${context.sku}" below zero for event "${eventId}": no cost basis (the SKU has no prior receipts or depletions)`,
        { tenantId: context.tenantId, sku: context.sku, eventId }
      );
    }

    const shortfall = requested.baseValue.minus(available);
    const shortfallValueMinorUnits = Money.roundDecimalToMinorUnits(
      new Decimal(unitCostMinorUnits).mul(shortfall),
      policy.roundingMode
    );
    const nextQuantity = (bucket.negativeBalance?.quantity ?? new Decimal(0)).plus(shortfall);
    bucket.negativeBalance = {
      quantity: nextQuantity,
      valueMinorUnits: (bucket.negativeBalance?.valueMinorUnits ?? 0) + shortfallValueMinorUnits
    };

    const layerId = negativeBalanceLayerId(bucket);
    depletions.push({
      layerId,
      quantityDepleted: shortfall.toFixed(),
      baseUnit: requested.baseUnit,
      unitCostMinorUnits,
      totalCostMinorUnits: shortfallValueMinorUnits,
      remainingQuantityAfter: nextQuantity.neg().toFixed(),
      partialSplit: false,
      lotNumber: null,
      expiresAt: null
    });
    totalCostMinorUnits += shortfallValueMinorUnits;

    recordAudit({
      timestampUtc: context.occurredAtUtc,
      timezone: context.timezone,
      eventId,
      tenantId: context.tenantId,
      sku: context.sku,
      action: 'NEGATIVE_INVENTORY_ISSUED',
      layerId,
      message: `Issued ${shortfall.toFixed()} ${requested.baseUnit} beyond on-hand stock at provisional cost ${unitCostMinorUnits} ${policy.currency} (${shortfallValueMinorUnits}); balance now -${nextQuantity.toFixed()}`
    });

    return { depletions, totalCostMinorUnits };
  }

  /** Records a draw on the bucket, and returns what it took from tracked transfers, by layer id. */
  private applyAllocation(
    bucket: StockBucket,
    allocation: AllocationResult,
    updateLastDepletedCost: boolean
  ): ReadonlyMap<string, ReadonlyMap<TransferCohort, Decimal>> {
    for (const archived of allocation.depletedArchive) {
      bucket.archivedLayers.set(archived.layerId, archived);
    }
    const lastDep = allocation.depletions[allocation.depletions.length - 1];
    if (updateLastDepletedCost && lastDep) {
      bucket.lastDepletedUnitCostMinorUnits = lastDep.unitCostMinorUnits;
    }
    return new Map(
      bucket.shared.transferCohorts.size === 0
        ? []
        : allocation.depletions.map((dep) => [dep.layerId, drawFromCohorts(bucket, dep)] as const)
    );
  }

  /**
   * Uses a new or restored inflow layer to settle any negative balance on the bucket.
   * The settled units leave the layer at the layer's cost; the difference from their
   * provisional cost is returned as a variance for the settling line.
   */
  private settleNegativeBalance(
    bucket: StockBucket,
    layer: CostLayer,
    policy: ValuationPolicyConfig,
    eventId: string,
    occurredAtUtc: string,
    timezone: string,
    recordAudit: AuditRecorder
  ): InflowSettlement {
    bucket.lastInflowUnitCostMinorUnits = layer.fullUnitCostMinorUnits;
    const negative = bucket.negativeBalance;
    if (!negative || layer.isDepleted()) {
      return { layer, varianceMinorUnits: 0 };
    }

    const covered = Decimal.min(negative.quantity, layer.remainingQuantity.baseValue);
    const { depletion, remainingLayer } = layer.deplete(
      Quantity.fromBase(covered, layer.baseUnit),
      policy.roundingMode
    );
    const settlesAll = covered.eq(negative.quantity);
    const clearedProvisionalMinorUnits = settlesAll
      ? negative.valueMinorUnits
      : Money.roundDecimalToMinorUnits(
          covered.div(negative.quantity).mul(negative.valueMinorUnits),
          policy.roundingMode
        );
    bucket.negativeBalance = settlesAll
      ? null
      : {
          quantity: negative.quantity.minus(covered),
          valueMinorUnits: negative.valueMinorUnits - clearedProvisionalMinorUnits
        };
    const varianceMinorUnits = depletion.totalCostMinorUnits - clearedProvisionalMinorUnits;

    recordAudit({
      timestampUtc: occurredAtUtc,
      timezone,
      eventId,
      tenantId: bucket.tenantId,
      sku: bucket.sku,
      ...warehouseField(bucket.warehouseId),
      action: 'NEGATIVE_BALANCE_SETTLED',
      layerId: layer.layerId,
      message: `Settled ${covered.toFixed()} ${layer.baseUnit} of negative balance from "${layer.layerId}" at ${depletion.totalCostMinorUnits} vs provisional ${clearedProvisionalMinorUnits} ${policy.currency} (variance ${varianceMinorUnits})`,
      details: {
        settledQuantity: covered.toFixed(),
        actualCostMinorUnits: depletion.totalCostMinorUnits,
        provisionalCostMinorUnits: clearedProvisionalMinorUnits,
        varianceMinorUnits,
        remainingNegativeQuantity: bucket.negativeBalance?.quantity.toFixed() ?? '0'
      }
    });

    return { layer: remainingLayer, varianceMinorUnits };
  }

  /** Claims the id of a layer created by a movement; ids are unique per (tenant, SKU) across warehouses. */
  private registerNewLayer(bucket: StockBucket, layer: CostLayer): void {
    if (bucket.shared.knownLayers.has(layer.layerId)) {
      throw this.duplicateLayerId(bucket, layer);
    }
    bucket.shared.knownLayers.set(layer.layerId, layer);
  }

  /**
   * Opening balances may list one layer in several warehouses (it was split by transfers),
   * but every part must describe the same original receipt.
   */
  private registerOpeningLayer(bucket: StockBucket, layer: CostLayer): void {
    if (bucket.book.has(layer.layerId) || bucket.archivedLayers.has(layer.layerId)) {
      throw this.duplicateLayerId(bucket, layer);
    }
    const known = bucket.shared.knownLayers.get(layer.layerId);
    if (!known) {
      // A write-down belongs to the stock of one warehouse, not to the layer everywhere.
      bucket.shared.knownLayers.set(layer.layerId, layer.withoutWriteDown());
      return;
    }
    if (
      known.receivedAt !== layer.receivedAt ||
      known.unitCost.minorUnits !== layer.unitCost.minorUnits ||
      known.metadata.lotNumber !== layer.metadata.lotNumber ||
      known.metadata.serialNumber !== layer.metadata.serialNumber ||
      known.metadata.expiresAt !== layer.metadata.expiresAt
    ) {
      throw new DomainInvariantError(
        'LAYER_ORIGIN_CONFLICT',
        `Opening layer "${layer.layerId}" for tenant "${bucket.tenantId}" SKU "${bucket.sku}" appears in several warehouses with a different received date, unit cost, lot, serial or expiry; use distinct layer ids for distinct receipts`,
        { tenantId: bucket.tenantId, sku: bucket.sku, layerId: layer.layerId }
      );
    }
  }

  private duplicateLayerId(bucket: StockBucket, layer: CostLayer): DomainInvariantError {
    return new DomainInvariantError(
      'DUPLICATE_LAYER_ID',
      `Layer id "${layer.layerId}" is already used for tenant "${bucket.tenantId}" SKU "${bucket.sku}"`,
      { tenantId: bucket.tenantId, sku: bucket.sku, layerId: layer.layerId }
    );
  }

  private placeInflowLayer(bucket: StockBucket, layer: CostLayer): void {
    if (layer.isDepleted()) {
      bucket.archivedLayers.set(layer.layerId, layer);
    } else {
      bucket.book.insert(layer);
    }
  }
}
