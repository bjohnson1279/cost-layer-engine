import { Decimal } from 'decimal.js';
import type { LayerDepletionRecord } from '../types.js';
import type { CostLayer } from '../value-objects/CostLayer.js';
import type { LayerBook } from './LayerBook.js';

/** State shared by every warehouse holding one (tenant, SKU). */
export interface SkuState {
  /**
   * Every layer id ever used for this (tenant, SKU). A layer keeps its id when it is
   * transferred, so one id always means one original receipt.
   */
  readonly knownLayers: Map<string, CostLayer>;
  /** The SKU's stock in each warehouse. */
  readonly buckets: StockBucket[];
  /** Stock moved by transfers that a later LANDED_COST targets, by layer id. */
  readonly transferCohorts: Map<string, TransferCohort[]>;
}

/** Stock and cost state of one SKU in one warehouse. */
export interface StockBucket {
  readonly tenantId: string;
  readonly sku: string;
  /** Null for stock not assigned to a warehouse. */
  readonly warehouseId: string | null;
  readonly baseUnit: string;
  /** Active layers in policy draw order, with running totals. */
  readonly book: LayerBook;
  readonly archivedLayers: Map<string, CostLayer>;
  readonly shared: SkuState;
  lastDepletedUnitCostMinorUnits: number | null;
  /** Unit cost of the most recent layer that entered this bucket (cost basis fallback for negative inventory). */
  lastInflowUnitCostMinorUnits: number | null;
  /** Units issued beyond zero under allowNegativeInventory, and their provisional value. */
  negativeBalance: NegativeBalance | null;
}

export interface NegativeBalance {
  readonly quantity: Decimal;
  readonly valueMinorUnits: number;
}

/** Quantity and value on hand, less any negative balance. */
export function bucketBalance(bucket: StockBucket): { readonly quantity: Decimal; readonly valueMinorUnits: number } {
  return {
    quantity: bucket.book.quantity.minus(bucket.negativeBalance?.quantity ?? 0),
    valueMinorUnits: bucket.book.valueMinorUnits - (bucket.negativeBalance?.valueMinorUnits ?? 0)
  };
}

/**
 * The units of one layer moved by one transfer, and where they are now. Units of a layer are
 * interchangeable, so when a warehouse holds more of the layer than the transfer brought, each
 * draw takes from the cohort in proportion.
 */
export interface TransferCohort {
  readonly layerId: string;
  readonly quantity: Decimal;
  /** Unit cost the stock moved at. */
  readonly unitCostMinorUnits: number;
  readonly held: Map<StockBucket, Decimal>;
}

/**
 * Takes a draw out of the cohorts it touches. Returns what left each cohort, so that a
 * transfer can carry it to the destination.
 */
export function drawFromCohorts(
  bucket: StockBucket,
  depletion: LayerDepletionRecord
): ReadonlyMap<TransferCohort, Decimal> {
  const drawn = new Map<TransferCohort, Decimal>();
  const cohorts = bucket.shared.transferCohorts.get(depletion.layerId);
  if (!cohorts) return drawn;

  const taken = new Decimal(depletion.quantityDepleted);
  const after = new Decimal(depletion.remainingQuantityAfter);
  for (const cohort of cohorts) {
    const held = cohort.held.get(bucket);
    if (!held) continue;
    if (after.isZero()) {
      cohort.held.delete(bucket);
      drawn.set(cohort, held);
    } else {
      const share = held.mul(taken).div(taken.plus(after));
      cohort.held.set(bucket, held.minus(share));
      drawn.set(cohort, share);
    }
  }
  return drawn;
}

export function addToCohort(cohort: TransferCohort, bucket: StockBucket, quantity: Decimal): void {
  if (quantity.isZero()) return;
  cohort.held.set(bucket, (cohort.held.get(bucket) ?? new Decimal(0)).plus(quantity));
}
