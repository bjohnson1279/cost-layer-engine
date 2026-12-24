import { Decimal } from 'decimal.js';
import { DomainInvariantError, InsufficientStockError } from '../errors.js';
import type {
  LayerDepletionRecord,
  ValuationMethod
} from '../types.js';
import { compareUtcTimestamps } from '../utils/timestamp.js';
import { CostLayer } from '../value-objects/CostLayer.js';
import { Money } from '../value-objects/Money.js';
import { roundUnitCost } from '../value-objects/UnitCost.js';
import { Quantity } from '../value-objects/Quantity.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';

export interface AllocationContext {
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
  readonly occurredAtUtc: string;
  readonly timezone: string;
}

export interface AllocationResult {
  readonly depletions: readonly LayerDepletionRecord[];
  readonly totalCostMinorUnits: number;
  readonly updatedLayers: readonly CostLayer[];
  readonly depletedArchive: readonly CostLayer[];
}

export interface PolicyDescriptor {
  readonly method: ValuationMethod;
  readonly name: string;
  readonly description: string;
  readonly mode: 'DISCRETE_LAYERS' | 'POOLED_AVERAGE';
  readonly supportsExpiryOrdering: boolean;
}

export interface PolicyStrategy {
  readonly descriptor: PolicyDescriptor;
  /**
   * Total order in which this policy draws from layers (negative: `a` is drawn first).
   * Allocating from the first N layers in this order gives the same result as allocating
   * from all of them, which lets callers keep layers pre-sorted and pass only a prefix.
   */
  compare(a: CostLayer, b: CostLayer, policy: ValuationPolicyConfig): number;
  allocate(
    activeLayers: readonly CostLayer[],
    requested: Quantity,
    policy: ValuationPolicyConfig,
    context: AllocationContext
  ): AllocationResult;
}

export type LayerComparator = (a: CostLayer, b: CostLayer, policy: ValuationPolicyConfig) => number;

function allocateDiscreteLayers(
  activeLayers: readonly CostLayer[],
  requested: Quantity,
  policy: ValuationPolicyConfig,
  context: AllocationContext,
  comparator: LayerComparator
): AllocationResult {
  const availableBase = activeLayers.reduce(
    (sum, layer) => sum.plus(layer.remainingQuantity.baseValue),
    new Decimal(0)
  );

  if (availableBase.lt(requested.baseValue)) {
    throw new InsufficientStockError(
      context.tenantId,
      context.sku,
      requested.baseValueString,
      availableBase.toFixed(),
      requested.baseUnit,
      context.warehouseId
    );
  }

  const ordered = [...activeLayers].sort((a, b) => comparator(a, b, policy));
  let remainingToDeplete = requested;
  const depletions: LayerDepletionRecord[] = [];
  const nextActive: CostLayer[] = [];
  const newlyDepleted: CostLayer[] = [];
  let totalCostMinorUnits = 0;

  for (const layer of ordered) {
    if (remainingToDeplete.isZero()) {
      nextActive.push(layer);
      continue;
    }

    const { depletion, remainingLayer } = layer.deplete(remainingToDeplete, policy.roundingMode);
    depletions.push(depletion);
    totalCostMinorUnits += depletion.totalCostMinorUnits;
    remainingToDeplete = remainingToDeplete.subtract(
      Quantity.fromBase(depletion.quantityDepleted, requested.baseUnit)
    );

    if (remainingLayer.isDepleted()) {
      newlyDepleted.push(remainingLayer);
    } else {
      nextActive.push(remainingLayer);
    }
  }

  return {
    depletions,
    totalCostMinorUnits,
    updatedLayers: nextActive,
    depletedArchive: newlyDepleted
  };
}

export function compareFifo(a: CostLayer, b: CostLayer): number {
  const timeCmp = compareUtcTimestamps(a.receivedAt, b.receivedAt);
  if (timeCmp !== 0) return timeCmp;
  return a.layerId.localeCompare(b.layerId);
}

export function compareLifo(a: CostLayer, b: CostLayer): number {
  const timeCmp = compareUtcTimestamps(b.receivedAt, a.receivedAt);
  if (timeCmp !== 0) return timeCmp;
  return b.layerId.localeCompare(a.layerId);
}

export function compareFefo(a: CostLayer, b: CostLayer, policy: ValuationPolicyConfig): number {
  const expA = a.metadata.expiresAt ?? null;
  const expB = b.metadata.expiresAt ?? null;

  if (policy.fefoMissingExpiryBehavior === 'REJECT' && (expA === null || expB === null)) {
    const missingId = expA === null ? a.layerId : b.layerId;
    throw new DomainInvariantError(
      'MISSING_EXPIRY_FOR_FEFO',
      `Layer "${missingId}" is missing expiresAt under FEFO policy with fefoMissingExpiryBehavior="REJECT"`,
      { layerId: missingId }
    );
  }

  if (expA !== null && expB !== null) {
    const expCmp = compareUtcTimestamps(expA, expB);
    if (expCmp !== 0) return expCmp;
    return compareFifo(a, b);
  }
  if (expA === null && expB === null) {
    return compareFifo(a, b);
  }
  if (policy.fefoMissingExpiryBehavior === 'FIRST') {
    return expA === null ? -1 : 1;
  }
  return expA === null ? 1 : -1;
}

/**
 * Splits a non-negative integer amount across weights so the parts sum exactly to the
 * amount (largest-remainder method, ties to the earlier weight).
 */
export function distributeMinorUnits(amount: number, weights: readonly Decimal[]): number[] {
  const totalWeight = weights.reduce((sum, w) => sum.plus(w), new Decimal(0));
  if (totalWeight.isZero()) {
    return weights.map(() => 0);
  }
  const raw = weights.map((w) => new Decimal(amount).mul(w).div(totalWeight));
  const parts = raw.map((r) => r.floor().toNumber());
  let leftover = amount - parts.reduce((sum, p) => sum + p, 0);
  const byRemainder = raw
    .map((r, index) => ({ index, fraction: r.minus(r.floor()) }))
    .sort((a, b) => b.fraction.comparedTo(a.fraction) || a.index - b.index);
  for (const { index } of byRemainder) {
    if (leftover <= 0) break;
    parts[index] = (parts[index] ?? 0) + 1;
    leftover -= 1;
  }
  return parts;
}

/**
 * Moving weighted average that keeps the receipt layers.
 *
 * COGS is the average cost of the whole pool times the quantity issued. Quantity is taken
 * from layers oldest first so lots and expiries stay traceable, and the value left behind is
 * re-spread across the remaining layers by quantity, so every remaining unit carries the
 * same average cost. Layer ids are preserved, so returns can target the original layer.
 */
function allocateWeightedAverage(
  activeLayers: readonly CostLayer[],
  requested: Quantity,
  policy: ValuationPolicyConfig,
  context: AllocationContext
): AllocationResult {
  const totalQtyDec = activeLayers.reduce(
    (sum, layer) => sum.plus(layer.remainingQuantity.baseValue),
    new Decimal(0)
  );
  const totalValueMinorUnits = activeLayers.reduce(
    (sum, layer) => sum + layer.remainingValueMinorUnits,
    0
  );

  if (totalQtyDec.lt(requested.baseValue)) {
    throw new InsufficientStockError(
      context.tenantId,
      context.sku,
      requested.baseValueString,
      totalQtyDec.toFixed(),
      requested.baseUnit,
      context.warehouseId
    );
  }

  const ordered = [...activeLayers].sort(compareFifo);
  const draw = drawAtWeightedAverage(ordered, requested, totalQtyDec, totalValueMinorUnits, policy);

  // Re-spread what is left so every remaining unit carries the average cost.
  const remaining = [...draw.remainders, ...ordered.slice(draw.drawnCount)];
  const shares = distributeMinorUnits(
    totalValueMinorUnits - draw.totalCostMinorUnits,
    remaining.map((layer) => layer.remainingQuantity.baseValue)
  );

  return {
    depletions: draw.depletions,
    totalCostMinorUnits: draw.totalCostMinorUnits,
    updatedLayers: remaining.map((layer, i) => layer.withRemainingValue(shares[i] ?? 0)),
    depletedArchive: draw.depletedArchive
  };
}

export interface WeightedAverageDraw {
  readonly depletions: readonly LayerDepletionRecord[];
  readonly totalCostMinorUnits: number;
  /** How many of the leading layers were drawn from. */
  readonly drawnCount: number;
  /**
   * Drawn layers that still have quantity, in order. Their remaining values are not
   * meaningful: under weighted average, value belongs to the pool, not to a layer.
   */
  readonly remainders: readonly CostLayer[];
  readonly depletedArchive: readonly CostLayer[];
}

/**
 * Draws `requested` at the pool's moving-average cost from layers already in draw order.
 * Only as many leading layers as needed are touched, so `ordered` may be just a prefix of
 * the pool, as long as `poolQuantity`/`poolValueMinorUnits` describe the whole pool.
 */
export function drawAtWeightedAverage(
  ordered: readonly CostLayer[],
  requested: Quantity,
  poolQuantity: Decimal,
  poolValueMinorUnits: number,
  policy: ValuationPolicyConfig
): WeightedAverageDraw {
  const avgUnitCostMinorUnits = roundUnitCost(
    new Decimal(poolValueMinorUnits).div(poolQuantity),
    policy.roundingMode
  );
  const consumedMinorUnits = poolQuantity.eq(requested.baseValue)
    ? poolValueMinorUnits
    : Money.roundDecimalToMinorUnits(
        requested.baseValue.div(poolQuantity).mul(poolValueMinorUnits),
        policy.roundingMode
      );

  // Quantity leaves the oldest layers first.
  let stillToTake = requested.baseValue;
  const takes: Decimal[] = [];
  for (const layer of ordered) {
    if (stillToTake.isZero()) break;
    const take = Decimal.min(stillToTake, layer.remainingQuantity.baseValue);
    takes.push(take);
    stillToTake = stillToTake.minus(take);
  }
  const consumedShares = distributeMinorUnits(consumedMinorUnits, takes);

  const depletions: LayerDepletionRecord[] = [];
  const remainders: CostLayer[] = [];
  const depletedArchive: CostLayer[] = [];
  takes.forEach((take, i) => {
    const layer = ordered[i]!;
    const next = layer.deplete(Quantity.fromBase(take, requested.baseUnit), policy.roundingMode).remainingLayer;
    depletions.push({
      layerId: layer.layerId,
      quantityDepleted: take.toFixed(),
      baseUnit: requested.baseUnit,
      unitCostMinorUnits: avgUnitCostMinorUnits,
      totalCostMinorUnits: consumedShares[i] ?? 0,
      remainingQuantityAfter: next.remainingQuantityString,
      partialSplit: !next.isDepleted(),
      lotNumber: layer.metadata.lotNumber ?? null,
      expiresAt: layer.metadata.expiresAt ?? null
    });
    if (next.isDepleted()) {
      depletedArchive.push(next);
    } else {
      remainders.push(next);
    }
  });

  return {
    depletions,
    totalCostMinorUnits: consumedMinorUnits,
    drawnCount: takes.length,
    remainders,
    depletedArchive
  };
}

export const POLICY_REGISTRY: Readonly<Record<ValuationMethod, PolicyStrategy>> = Object.freeze({
  FIFO: {
    descriptor: {
      method: 'FIFO',
      name: 'First-In, First-Out',
      description: 'Depletes oldest received cost layers first with deterministic layerId tie-breaking.',
      mode: 'DISCRETE_LAYERS',
      supportsExpiryOrdering: false
    },
    compare: compareFifo,
    allocate: (layers, qty, policy, ctx) =>
      allocateDiscreteLayers(layers, qty, policy, ctx, compareFifo)
  },
  LIFO: {
    descriptor: {
      method: 'LIFO',
      name: 'Last-In, First-Out',
      description: 'Depletes most recently received cost layers first with deterministic layerId tie-breaking.',
      mode: 'DISCRETE_LAYERS',
      supportsExpiryOrdering: false
    },
    compare: compareLifo,
    allocate: (layers, qty, policy, ctx) =>
      allocateDiscreteLayers(layers, qty, policy, ctx, compareLifo)
  },
  FEFO: {
    descriptor: {
      method: 'FEFO',
      name: 'First-Expired, First-Out',
      description: 'Depletes layers by earliest expiration timestamp first, falling back to FIFO order.',
      mode: 'DISCRETE_LAYERS',
      supportsExpiryOrdering: true
    },
    compare: compareFefo,
    allocate: (layers, qty, policy, ctx) =>
      allocateDiscreteLayers(layers, qty, policy, ctx, compareFefo)
  },
  WEIGHTED_AVERAGE: {
    descriptor: {
      method: 'WEIGHTED_AVERAGE',
      name: 'Moving Weighted Average',
      description: 'Allocates COGS at the moving weighted average unit cost of all active layers, drawing quantity from the oldest layers and keeping lot and expiry traceability.',
      mode: 'POOLED_AVERAGE',
      supportsExpiryOrdering: false
    },
    compare: compareFifo,
    allocate: allocateWeightedAverage
  }
});

export function getPolicyStrategy(method: ValuationMethod): PolicyStrategy {
  const strategy = POLICY_REGISTRY[method];
  if (!strategy) {
    throw new DomainInvariantError(
      'UNKNOWN_VALUATION_METHOD',
      `No policy strategy registered for method "${String(method)}"`
    );
  }
  return strategy;
}

export function listPolicyDescriptors(): readonly PolicyDescriptor[] {
  return Object.values(POLICY_REGISTRY).map((s) => s.descriptor);
}
