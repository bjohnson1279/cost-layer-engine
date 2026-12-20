import { Decimal } from 'decimal.js';
import { CurrencyMismatchError, DomainInvariantError } from '../errors.js';
import type {
  AdjustmentMovementEvent,
  AuditEntrySnapshot,
  EventValuationDiff,
  IssueMovementEvent,
  MovementEvent,
  ReceiptMovementEvent,
  ReturnMovementEvent,
  SkuEndingBalance,
  SkuValuationDiff,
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
import { AuditEntry } from '../value-objects/AuditEntry.js';
import { CostLayer } from '../value-objects/CostLayer.js';
import { Money } from '../value-objects/Money.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import { KitValuationService } from './KitValuationService.js';
import { LayerAllocator } from './LayerAllocator.js';

interface TenantSkuBucket {
  readonly tenantId: string;
  readonly sku: string;
  readonly baseUnit: string;
  activeLayers: CostLayer[];
  archivedLayers: Map<string, CostLayer>;
  lastDepletedUnitCostMinorUnits: number | null;
}

function bucketKey(tenantId: string, sku: string): string {
  return `${tenantId}::${sku}`;
}

export class ValuationEngine {
  private readonly allocator: LayerAllocator;
  private readonly kitService: KitValuationService;

  constructor(
    allocator: LayerAllocator = new LayerAllocator(),
    kitService: KitValuationService = new KitValuationService(allocator)
  ) {
    this.allocator = allocator;
    this.kitService = kitService;
  }

  public calculate(input: ValuationInput): ValuationLedger {
    const policy = ValuationPolicyConfig.create(input.policy);
    const buckets = new Map<string, TenantSkuBucket>();
    const auditTrail: AuditEntrySnapshot[] = [];
    let auditSeq = 1;

    const recordAudit = (entry: Omit<AuditEntrySnapshot, 'sequence'>): void => {
      const built = AuditEntry.create({ ...entry, sequence: auditSeq++ });
      auditTrail.push(built.toSnapshot());
    };

    const getOrCreateBucket = (tenantId: string, sku: string, baseUnit?: string): TenantSkuBucket => {
      const key = bucketKey(tenantId, sku);
      const existing = buckets.get(key);
      if (existing) {
        return existing;
      }
      const created: TenantSkuBucket = {
        tenantId,
        sku,
        baseUnit: (baseUnit ?? policy.getBaseUnitForSku(sku)).trim().toUpperCase(),
        activeLayers: [],
        archivedLayers: new Map(),
        lastDepletedUnitCostMinorUnits: null
      };
      buckets.set(key, created);
      return created;
    };

    // 1. Ingest opening snapshot layers
    for (const snap of input.openingLayers) {
      const layer = CostLayer.create(snap);
      if (layer.currency !== policy.currency) {
        throw new CurrencyMismatchError(policy.currency, layer.currency);
      }
      const bucket = getOrCreateBucket(layer.tenantId, layer.sku, layer.baseUnit);
      if (layer.isDepleted()) {
        bucket.archivedLayers.set(layer.layerId, layer);
      } else {
        bucket.activeLayers.push(layer);
      }
      recordAudit({
        timestampUtc: layer.receivedAt,
        timezone: layer.timezone,
        eventId: null,
        tenantId: layer.tenantId,
        sku: layer.sku,
        action: 'OPENING_LAYER_LOADED',
        layerId: layer.layerId,
        message: `Loaded opening layer "${layer.layerId}" with ${layer.remainingQuantityString} ${layer.baseUnit} @ ${layer.unitCost.minorUnits} ${layer.currency}`
      });
    }

    // 2. Validate & deterministically order movement events chronologically
    const indexedEvents = input.events.map((event, index) => {
      const occurredAtUtc = assertValidUtcTimestamp(event.occurredAt, `events[${index}].occurredAt`);
      const timezone = assertValidIanaTimezone(event.timezone, `events[${index}].timezone`);
      return { event, occurredAtUtc, timezone, index };
    });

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

    // 3. Process events sequentially
    for (const { event, occurredAtUtc, timezone } of indexedEvents) {
      if (event.type === 'RECEIPT') {
        const line = this.handleReceipt(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        totalReceiptsMinorUnits += line.receiptValueMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'ISSUE') {
        const line = this.handleIssue(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        totalCogsMinorUnits += line.cogsMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'RETURN') {
        const line = this.handleReturn(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        totalReturnsMinorUnits += line.receiptValueMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'ADJUSTMENT') {
        const line = this.handleAdjustment(event, occurredAtUtc, timezone, policy, getOrCreateBucket, recordAudit);
        totalAdjustmentsMinorUnits += line.receiptValueMinorUnits - line.cogsMinorUnits;
        totalCogsMinorUnits += line.cogsMinorUnits;
        lineItems.push(line);
      } else if (event.type === 'KIT_BUILD') {
        const result = this.kitService.buildKit(
          event,
          occurredAtUtc,
          (tenantId, sku) => getOrCreateBucket(tenantId, sku).activeLayers,
          policy
        );

        for (const [compSku, updatedLayers] of result.updatedComponentLayers.entries()) {
          const compBucket = getOrCreateBucket(event.tenantId, compSku);
          compBucket.activeLayers = [...updatedLayers];
          const archived = result.depletedComponentArchive.get(compSku) ?? [];
          for (const arch of archived) {
            compBucket.archivedLayers.set(arch.layerId, arch);
          }
          const compVal = result.componentValuations.find((c) => c.componentSku === compSku);
          const lastDep = compVal?.depletions[compVal.depletions.length - 1];
          if (lastDep) {
            compBucket.lastDepletedUnitCostMinorUnits = lastDep.unitCostMinorUnits;
          }
        }

        const kitBucket = getOrCreateBucket(event.tenantId, event.sku, result.kitLayer.baseUnit);
        kitBucket.activeLayers.push(result.kitLayer);
        totalReceiptsMinorUnits += result.totalBuildValueMinorUnits;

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
          occurredAtUtc,
          timezone,
          quantityBase: result.kitLayer.remainingQuantityString,
          baseUnit: result.kitLayer.baseUnit,
          cogsMinorUnits: 0,
          receiptValueMinorUnits: result.totalBuildValueMinorUnits,
          depletions: [],
          createdLayerId: result.kitLayer.layerId,
          kitComponents: result.componentValuations
        });
      }
    }

    // 4. Build deterministic ending balances sorted by (tenantId, sku)
    const sortedBuckets = [...buckets.values()].sort((a, b) => {
      const tCmp = a.tenantId.localeCompare(b.tenantId);
      return tCmp !== 0 ? tCmp : a.sku.localeCompare(b.sku);
    });

    const endingBalances: SkuEndingBalance[] = [];
    let totalEndingValueMinorUnits = 0;

    for (const bucket of sortedBuckets) {
      const qtyOnHand = bucket.activeLayers.reduce(
        (sum, layer) => sum.plus(layer.remainingQuantity.baseValue),
        new Decimal(0)
      );
      const valueMinorUnits = bucket.activeLayers.reduce(
        (sum, layer) => sum + layer.remainingValueMinorUnits,
        0
      );
      totalEndingValueMinorUnits += valueMinorUnits;

      const weightedAvg = qtyOnHand.isZero()
        ? 0
        : Money.roundDecimalToMinorUnits(
            new Decimal(valueMinorUnits).div(qtyOnHand),
            policy.roundingMode
          );

      endingBalances.push({
        tenantId: bucket.tenantId,
        sku: bucket.sku,
        baseUnit: bucket.baseUnit,
        quantityOnHand: qtyOnHand.toFixed(),
        totalValueMinorUnits: valueMinorUnits,
        weightedAverageUnitCostMinorUnits: weightedAvg,
        currency: policy.currency,
        layers: bucket.activeLayers.map((l) => l.toSnapshot())
      });
    }

    const totals = {
      totalReceiptsMinorUnits,
      totalCogsMinorUnits,
      totalReturnsMinorUnits,
      totalAdjustmentsMinorUnits,
      totalEndingValueMinorUnits,
      currency: policy.currency
    };

    const correlationId =
      input.correlationId?.trim() ||
      sha256Hex({
        policy: policy.toSnapshot(),
        openingLayers: input.openingLayers,
        events: input.events
      });

    const statementId = sha256Hex({
      correlationId,
      policy: policy.toSnapshot(),
      lineItems,
      endingBalances,
      totals
    });

    return {
      statementId,
      correlationId,
      policy: policy.toSnapshot(),
      currency: policy.currency,
      lineItems,
      endingBalances,
      totals,
      auditTrail
    };
  }

  public diff(baselineInput: ValuationInput, revisedInput: ValuationInput): ValuationDiffResult {
    const baseline = this.calculate(baselineInput);
    const revised = this.calculate(revisedInput);

    if (baseline.currency !== revised.currency) {
      throw new CurrencyMismatchError(baseline.currency, revised.currency);
    }

    const skuKeys = new Set<string>();
    const baseSkuCogs = new Map<string, number>();
    const revSkuCogs = new Map<string, number>();

    for (const item of baseline.lineItems) {
      const key = bucketKey(item.tenantId, item.sku);
      skuKeys.add(key);
      baseSkuCogs.set(key, (baseSkuCogs.get(key) ?? 0) + item.cogsMinorUnits);
    }
    for (const item of revised.lineItems) {
      const key = bucketKey(item.tenantId, item.sku);
      skuKeys.add(key);
      revSkuCogs.set(key, (revSkuCogs.get(key) ?? 0) + item.cogsMinorUnits);
    }

    const baseBalances = new Map(
      baseline.endingBalances.map((b) => {
        const key = bucketKey(b.tenantId, b.sku);
        skuKeys.add(key);
        return [key, b] as const;
      })
    );
    const revBalances = new Map(
      revised.endingBalances.map((b) => {
        const key = bucketKey(b.tenantId, b.sku);
        skuKeys.add(key);
        return [key, b] as const;
      })
    );

    const skuDiffs: SkuValuationDiff[] = [...skuKeys]
      .sort()
      .map((key) => {
        const [tenantId = '', sku = ''] = key.split('::');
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
          baselineCogsMinorUnits: bCogs,
          revisedCogsMinorUnits: rCogs,
          cogsDeltaMinorUnits: rCogs - bCogs,
          baselineEndingQuantity: bQty.toFixed(),
          revisedEndingQuantity: rQty.toFixed(),
          endingQuantityDelta: rQty.minus(bQty).toFixed(),
          baselineEndingValueMinorUnits: bVal,
          revisedEndingValueMinorUnits: rVal,
          endingValueDeltaMinorUnits: rVal - bVal
        };
      });

    const baseEventsMap = new Map(baseline.lineItems.map((l) => [l.eventId, l] as const));
    const revEventsMap = new Map(revised.lineItems.map((l) => [l.eventId, l] as const));
    const allEventIds = [...new Set([...baseEventsMap.keys(), ...revEventsMap.keys()])];

    const eventDiffs: EventValuationDiff[] = allEventIds.map((eventId) => {
      const b = baseEventsMap.get(eventId);
      const r = revEventsMap.get(eventId);
      if (!b && r) {
        return {
          eventId,
          status: 'ADDED',
          tenantId: r.tenantId,
          sku: r.sku,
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
        bLine.quantityBase !== rLine.quantityBase;
      return {
        eventId,
        status: changed ? 'MODIFIED' : 'UNCHANGED',
        tenantId: rLine.tenantId,
        sku: rLine.sku,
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
    getOrCreateBucket: (tenantId: string, sku: string, baseUnit?: string) => TenantSkuBucket,
    recordAudit: (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void
  ): ValuationLineItem {
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_RECEIPT_QUANTITY',
        `RECEIPT event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const totalCostMinorUnits =
      event.totalCostMinorUnits ??
      Money.roundDecimalToMinorUnits(
        new Decimal(event.unitCostMinorUnits).mul(qty.baseValue),
        policy.roundingMode
      );

    const layerId = event.layerId?.trim() || `RCPT-${event.eventId}`;
    const layer = CostLayer.create({
      layerId,
      tenantId: event.tenantId,
      sku: event.sku,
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

    const bucket = getOrCreateBucket(event.tenantId, event.sku, qty.baseUnit);
    bucket.activeLayers.push(layer);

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

    return {
      eventId: event.eventId,
      eventType: 'RECEIPT',
      tenantId: event.tenantId,
      sku: event.sku,
      occurredAtUtc,
      timezone,
      quantityBase: qty.baseValueString,
      baseUnit: qty.baseUnit,
      cogsMinorUnits: 0,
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
    getOrCreateBucket: (tenantId: string, sku: string, baseUnit?: string) => TenantSkuBucket,
    recordAudit: (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void
  ): ValuationLineItem {
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_ISSUE_QUANTITY',
        `ISSUE event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const bucket = getOrCreateBucket(event.tenantId, event.sku, qty.baseUnit);
    const allocation = this.allocator.allocate(bucket.activeLayers, qty, policy, {
      tenantId: event.tenantId,
      sku: event.sku,
      occurredAtUtc,
      timezone
    });

    bucket.activeLayers = [...allocation.updatedLayers];
    for (const archived of allocation.depletedArchive) {
      bucket.archivedLayers.set(archived.layerId, archived);
    }
    const lastDep = allocation.depletions[allocation.depletions.length - 1];
    if (lastDep) {
      bucket.lastDepletedUnitCostMinorUnits = lastDep.unitCostMinorUnits;
    }

    for (const dep of allocation.depletions) {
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
    getOrCreateBucket: (tenantId: string, sku: string, baseUnit?: string) => TenantSkuBucket,
    recordAudit: (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void
  ): ValuationLineItem {
    const qty = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (qty.isZero()) {
      throw new DomainInvariantError(
        'ZERO_RETURN_QUANTITY',
        `RETURN event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const bucket = getOrCreateBucket(event.tenantId, event.sku, qty.baseUnit);

    if (policy.returnRestockStrategy === 'RETURN_TO_LAYER' && event.targetLayerId) {
      const activeIdx = bucket.activeLayers.findIndex((l) => l.layerId === event.targetLayerId);
      const existingActive = activeIdx >= 0 ? bucket.activeLayers[activeIdx] : undefined;
      const existingArchived = bucket.archivedLayers.get(event.targetLayerId);
      const targetLayer = existingActive ?? existingArchived;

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

      if (existingActive) {
        bucket.activeLayers[activeIdx] = restoredLayer;
      } else {
        bucket.archivedLayers.delete(event.targetLayerId);
        bucket.activeLayers.push(restoredLayer);
      }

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

      return {
        eventId: event.eventId,
        eventType: 'RETURN',
        tenantId: event.tenantId,
        sku: event.sku,
        occurredAtUtc,
        timezone,
        quantityBase: qty.baseValueString,
        baseUnit: qty.baseUnit,
        cogsMinorUnits: 0,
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

    bucket.activeLayers.push(newLayer);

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

    return {
      eventId: event.eventId,
      eventType: 'RETURN',
      tenantId: event.tenantId,
      sku: event.sku,
      occurredAtUtc,
      timezone,
      quantityBase: qty.baseValueString,
      baseUnit: qty.baseUnit,
      cogsMinorUnits: 0,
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
    getOrCreateBucket: (tenantId: string, sku: string, baseUnit?: string) => TenantSkuBucket,
    recordAudit: (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void
  ): ValuationLineItem {
    const rawDelta = new Decimal(event.quantityDelta);
    if (!rawDelta.isFinite() || rawDelta.isZero()) {
      throw new DomainInvariantError(
        'ZERO_ADJUSTMENT_DELTA',
        `ADJUSTMENT event "${event.eventId}" quantityDelta must be a non-zero finite number`
      );
    }

    const absQty = policy.normalizeQuantity(event.sku, rawDelta.abs().toFixed(), event.unit);
    const bucket = getOrCreateBucket(event.tenantId, event.sku, absQty.baseUnit);

    if (rawDelta.isPositive()) {
      const unitCostMinorUnits =
        event.unitCostMinorUnits ?? bucket.lastDepletedUnitCostMinorUnits ?? 0;
      const totalCostMinorUnits = Money.roundDecimalToMinorUnits(
        new Decimal(unitCostMinorUnits).mul(absQty.baseValue),
        policy.roundingMode
      );
      const layerId = event.layerId?.trim() || `ADJ-${event.eventId}`;

      const adjLayer = CostLayer.create({
        layerId,
        tenantId: event.tenantId,
        sku: event.sku,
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

      bucket.activeLayers.push(adjLayer);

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

      return {
        eventId: event.eventId,
        eventType: 'ADJUSTMENT',
        tenantId: event.tenantId,
        sku: event.sku,
        occurredAtUtc,
        timezone,
        quantityBase: absQty.baseValueString,
        baseUnit: absQty.baseUnit,
        cogsMinorUnits: 0,
        receiptValueMinorUnits: totalCostMinorUnits,
        depletions: [],
        createdLayerId: adjLayer.layerId
      };
    }

    // Negative adjustment -> deplete via active policy
    const allocation = this.allocator.allocate(bucket.activeLayers, absQty, policy, {
      tenantId: event.tenantId,
      sku: event.sku,
      occurredAtUtc,
      timezone
    });

    bucket.activeLayers = [...allocation.updatedLayers];
    for (const archived of allocation.depletedArchive) {
      bucket.archivedLayers.set(archived.layerId, archived);
    }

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
}
