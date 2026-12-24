import { Decimal } from 'decimal.js';
import { CurrencyMismatchError, DomainInvariantError } from '../errors.js';
import type {
  CostLayerSnapshot,
  PeriodBalance,
  PeriodClose,
  PeriodInput,
  PeriodRollForward,
  PeriodTotals,
  ValuationInput,
  ValuationLineItem
} from '../types.js';
import { canonicalJson, sha256Hex } from '../utils/hash.js';
import { assertValidUtcTimestamp, compareUtcTimestamps } from '../utils/timestamp.js';
import { warehouseField } from '../utils/warehouse.js';
import type { CostLayer } from '../value-objects/CostLayer.js';
import { Quantity } from '../value-objects/Quantity.js';
import type { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import { bucketBalance, type SkuState, type StockBucket } from './StockBucket.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface CloseContext {
  readonly period: PeriodInput;
  readonly previousClose: PeriodClose | undefined;
  readonly policy: ValuationPolicyConfig;
  /** Every bucket, in the order of the ending balances. */
  readonly buckets: readonly StockBucket[];
  readonly skuStates: Iterable<SkuState>;
  /** Balances before the first movement. Buckets that did not exist yet are absent. */
  readonly openingBalances: ReadonlyMap<StockBucket, { readonly quantity: Decimal; readonly valueMinorUnits: number }>;
  readonly lineItems: readonly ValuationLineItem[];
  readonly findBucket: (tenantId: string, sku: string, warehouseId: string | null) => StockBucket | undefined;
}

/** Locks closed periods and builds the document that opens the next one. */
export class PeriodCloseService {
  /** Checks the period bounds and the previous close before anything is calculated. */
  public validate(input: ValuationInput, policy: ValuationPolicyConfig): void {
    const { period, previousClose } = input;
    if (previousClose) {
      if (input.openingLayers.length > 0) {
        throw new DomainInvariantError(
          'OPENING_LAYERS_WITH_PREVIOUS_CLOSE',
          'Give either openingLayers or previousClose: a close already holds the layers that open the next period',
          { previousCloseId: previousClose.closeId }
        );
      }
      const { closeId, ...content } = previousClose;
      if (sha256Hex(content) !== closeId) {
        throw new DomainInvariantError(
          'PERIOD_CLOSE_ALTERED',
          `The close of period "${previousClose.periodId}" does not match its closeId; pass it back exactly as it was returned`,
          { periodId: previousClose.periodId, closeId }
        );
      }
      if (previousClose.currency !== policy.currency) {
        throw new CurrencyMismatchError(previousClose.currency, policy.currency);
      }
      if (previousClose.method !== policy.method) {
        throw new DomainInvariantError(
          'PERIOD_METHOD_MISMATCH',
          `Period "${previousClose.periodId}" was closed under ${previousClose.method}, not ${policy.method}; to change method deliberately, pass the layers of the close as openingLayers`,
          { periodId: previousClose.periodId, closedMethod: previousClose.method, method: policy.method }
        );
      }
    }
    if (period) {
      const closesAt = assertValidUtcTimestamp(period.closesAt, 'period.closesAt');
      if (period.keepSoldOutLayersSince !== undefined) {
        assertValidUtcTimestamp(period.keepSoldOutLayersSince, 'period.keepSoldOutLayersSince');
      }
      if (previousClose && compareUtcTimestamps(closesAt, previousClose.closesAt) <= 0) {
        throw new DomainInvariantError(
          'INVALID_PERIOD_END',
          `Period "${period.periodId}" must close after the previous period, which closed at ${previousClose.closesAt}`,
          { periodId: period.periodId, closesAt, previousClosesAt: previousClose.closesAt }
        );
      }
    }
  }

  /** Rejects a movement outside the open period. `closesAt` itself belongs to the next period. */
  public assertInPeriod(eventId: string, occurredAtUtc: string, input: ValuationInput): void {
    const { period, previousClose } = input;
    if (previousClose && compareUtcTimestamps(occurredAtUtc, previousClose.closesAt) < 0) {
      throw new DomainInvariantError(
        'PERIOD_CLOSED',
        `Event "${eventId}" at ${occurredAtUtc} falls in a closed period: "${previousClose.periodId}" closed at ${previousClose.closesAt}`,
        { eventId, occurredAtUtc, periodId: previousClose.periodId, closedAt: previousClose.closesAt }
      );
    }
    if (period && compareUtcTimestamps(occurredAtUtc, period.closesAt) >= 0) {
      throw new DomainInvariantError(
        'EVENT_AFTER_PERIOD_END',
        `Event "${eventId}" at ${occurredAtUtc} is after the end of period "${period.periodId}", which closes at ${period.closesAt}`,
        { eventId, occurredAtUtc, periodId: period.periodId, closesAt: period.closesAt }
      );
    }
  }

  public close(context: CloseContext): PeriodClose {
    const { period, previousClose, policy } = context;
    const rollForward = this.rollForward(context);
    const total = (key: keyof PeriodTotals): number => rollForward.reduce((sum, row) => sum + row[key], 0);
    const isKept = this.soldOutFilter(period);

    const content: Omit<PeriodClose, 'closeId'> = {
      version: 1,
      periodId: period.periodId,
      opensAt: previousClose?.closesAt ?? null,
      closesAt: assertValidUtcTimestamp(period.closesAt, 'period.closesAt'),
      previousCloseId: previousClose?.closeId ?? null,
      method: policy.method,
      currency: policy.currency,
      rollForward,
      totals: {
        openingValueMinorUnits: total('openingValueMinorUnits'),
        receiptsMinorUnits: total('receiptsMinorUnits'),
        returnsMinorUnits: total('returnsMinorUnits'),
        adjustmentsMinorUnits: total('adjustmentsMinorUnits'),
        cogsMinorUnits: total('cogsMinorUnits'),
        writeDownsMinorUnits: total('writeDownsMinorUnits'),
        endingValueMinorUnits: total('endingValueMinorUnits')
      },
      balances: context.buckets.map((bucket): PeriodBalance => ({
        tenantId: bucket.tenantId,
        sku: bucket.sku,
        ...warehouseField(bucket.warehouseId),
        baseUnit: bucket.baseUnit,
        layers: bucket.book.layersWithValues().map((l) => l.toSnapshot()),
        soldOutLayers: [...bucket.archivedLayers.values()]
          .filter((l) => isKept(l, bucket.shared))
          .map((l) => l.toSnapshot()),
        negativeBalance: bucket.negativeBalance && {
          quantity: bucket.negativeBalance.quantity.toFixed(),
          valueMinorUnits: bucket.negativeBalance.valueMinorUnits
        },
        lastIssuedUnitCostMinorUnits: bucket.lastDepletedUnitCostMinorUnits,
        lastInflowUnitCostMinorUnits: bucket.lastInflowUnitCostMinorUnits
      })),
      layerOrigins: this.layerOrigins(context, isKept)
    };
    return { ...content, closeId: sha256Hex(content) };
  }

  /** Sold-out layers may be dropped by age once no warehouse holds any of them. */
  private soldOutFilter(period: PeriodInput): (layer: CostLayer, shared: SkuState) => boolean {
    const since = period.keepSoldOutLayersSince;
    return (layer, shared) =>
      since === undefined ||
      compareUtcTimestamps(layer.receivedAt, since) >= 0 ||
      shared.buckets.some((b) => b.book.has(layer.layerId));
  }

  /**
   * On opening, a layer's original receipt is taken from the first balance that lists it. That is
   * not always right for a layer split across warehouses (it may have been received elsewhere, or
   * carry freight from one transfer), so the originals that differ are listed.
   */
  private layerOrigins(
    { buckets, skuStates }: CloseContext,
    isKept: (layer: CostLayer, shared: SkuState) => boolean
  ): CostLayerSnapshot[] {
    const firstHeld = new Map<SkuState, Map<string, CostLayer>>();
    for (const bucket of buckets) {
      const held = firstHeld.get(bucket.shared) ?? new Map<string, CostLayer>();
      firstHeld.set(bucket.shared, held);
      for (const layer of [...bucket.book.layersWithValues(), ...bucket.archivedLayers.values()]) {
        if (!held.has(layer.layerId)) held.set(layer.layerId, layer);
      }
    }
    const asOrigin = (layer: CostLayer): CostLayerSnapshot =>
      layer.withoutWriteDown().heldAt(layer.warehouseId, Quantity.zero(layer.baseUnit), 0).toSnapshot();

    return [...skuStates].flatMap((shared) =>
      [...shared.knownLayers.values()].flatMap((known) => {
        const held = firstHeld.get(shared)?.get(known.layerId);
        if (!held || !isKept(known, shared)) return [];
        const origin = asOrigin(known);
        return canonicalJson(origin) === canonicalJson(asOrigin(held)) ? [] : [origin];
      })
    );
  }

  private rollForward({ buckets, openingBalances, lineItems, findBucket }: CloseContext): PeriodRollForward[] {
    const rows = new Map(
      buckets.map((bucket): [StockBucket, Mutable<PeriodRollForward>] => {
        const opening = openingBalances.get(bucket);
        const ending = bucketBalance(bucket);
        return [
          bucket,
          {
            tenantId: bucket.tenantId,
            sku: bucket.sku,
            ...warehouseField(bucket.warehouseId),
            baseUnit: bucket.baseUnit,
            openingQuantity: opening?.quantity.toFixed() ?? '0',
            openingValueMinorUnits: opening?.valueMinorUnits ?? 0,
            receiptsMinorUnits: 0,
            returnsMinorUnits: 0,
            adjustmentsMinorUnits: 0,
            transfersInMinorUnits: 0,
            transfersOutMinorUnits: 0,
            kitComponentsInMinorUnits: 0,
            kitComponentsOutMinorUnits: 0,
            cogsMinorUnits: 0,
            writeDownsMinorUnits: 0,
            endingQuantity: ending.quantity.toFixed(),
            endingValueMinorUnits: ending.valueMinorUnits
          }
        ];
      })
    );

    for (const line of lineItems) {
      const rowOf = (warehouseId: string | null | undefined, sku = line.sku): Mutable<PeriodRollForward> =>
        rows.get(findBucket(line.tenantId, sku, warehouseId ?? null)!)!;
      const row = rowOf(line.warehouseId);

      if (line.eventType === 'ADJUSTMENT') {
        row.adjustmentsMinorUnits += line.receiptValueMinorUnits - line.cogsMinorUnits;
        continue;
      }
      row.cogsMinorUnits += line.cogsMinorUnits;
      switch (line.eventType) {
        case 'RECEIPT':
          row.receiptsMinorUnits += line.receiptValueMinorUnits;
          break;
        case 'RETURN':
          row.returnsMinorUnits += line.receiptValueMinorUnits;
          break;
        case 'LANDED_COST':
          // The capitalized share belongs to the warehouse that holds the stock now.
          row.receiptsMinorUnits += line.landedCost!.expensedMinorUnits;
          for (const part of line.landedCost!.capitalized) {
            rowOf(part.warehouseId).receiptsMinorUnits += part.valueMinorUnits;
          }
          break;
        case 'TRANSFER':
          row.transfersInMinorUnits += line.transfer!.transferredValueMinorUnits;
          rowOf(line.transfer!.fromWarehouseId).transfersOutMinorUnits += line.transfer!.transferredValueMinorUnits;
          break;
        case 'KIT_BUILD': {
          let componentsMinorUnits = 0;
          for (const component of line.kitComponents!) {
            componentsMinorUnits += component.totalCostMinorUnits;
            rowOf(line.warehouseId, component.componentSku).kitComponentsOutMinorUnits += component.totalCostMinorUnits;
          }
          row.kitComponentsInMinorUnits += componentsMinorUnits;
          row.receiptsMinorUnits += line.receiptValueMinorUnits - componentsMinorUnits;
          break;
        }
        case 'WRITE_DOWN':
          row.writeDownsMinorUnits += line.writeDown!.writeDownMinorUnits;
          break;
      }
    }
    return [...rows.values()];
  }
}
