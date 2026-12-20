import { Decimal } from 'decimal.js';
import { DomainInvariantError, InsufficientStockError } from '../errors.js';
import type {
  LayerDepletionRecord,
  ValuationMethod
} from '../types.js';
import { compareUtcTimestamps } from '../utils/timestamp.js';
import { CostLayer } from '../value-objects/CostLayer.js';
import { Money } from '../value-objects/Money.js';
import { Quantity } from '../value-objects/Quantity.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';

export interface AllocationContext {
  readonly tenantId: string;
  readonly sku: string;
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
  allocate(
    activeLayers: readonly CostLayer[],
    requested: Quantity,
    policy: ValuationPolicyConfig,
    context: AllocationContext
  ): AllocationResult;
}

type LayerComparator = (a: CostLayer, b: CostLayer, policy: ValuationPolicyConfig) => number;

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
      requested.baseUnit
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

function compareFifo(a: CostLayer, b: CostLayer): number {
  const timeCmp = compareUtcTimestamps(a.receivedAt, b.receivedAt);
  if (timeCmp !== 0) return timeCmp;
  return a.layerId.localeCompare(b.layerId);
}

function compareLifo(a: CostLayer, b: CostLayer): number {
  const timeCmp = compareUtcTimestamps(b.receivedAt, a.receivedAt);
  if (timeCmp !== 0) return timeCmp;
  return b.layerId.localeCompare(a.layerId);
}

function compareFefo(a: CostLayer, b: CostLayer, policy: ValuationPolicyConfig): number {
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
      requested.baseUnit
    );
  }

  const avgUnitCostMinorUnits = Money.roundDecimalToMinorUnits(
    new Decimal(totalValueMinorUnits).div(totalQtyDec),
    policy.roundingMode
  );

  const remainingQtyDec = totalQtyDec.minus(requested.baseValue);
  const isFullDepletion = remainingQtyDec.isZero();

  const consumedMinorUnits = isFullDepletion
    ? totalValueMinorUnits
    : Money.roundDecimalToMinorUnits(
        requested.baseValue.div(totalQtyDec).mul(totalValueMinorUnits),
        policy.roundingMode
      );

  const remainingValueMinorUnits = totalValueMinorUnits - consumedMinorUnits;
  const poolLayerId = `WAC-POOL:${context.tenantId}:${context.sku}`;

  const depletion: LayerDepletionRecord = {
    layerId: poolLayerId,
    quantityDepleted: requested.baseValueString,
    baseUnit: requested.baseUnit,
    unitCostMinorUnits: avgUnitCostMinorUnits,
    totalCostMinorUnits: consumedMinorUnits,
    remainingQuantityAfter: remainingQtyDec.toFixed(),
    partialSplit: !isFullDepletion,
    lotNumber: null,
    expiresAt: null
  };

  if (isFullDepletion) {
    const emptyPool = CostLayer.create({
      layerId: poolLayerId,
      tenantId: context.tenantId,
      sku: context.sku,
      receivedAt: context.occurredAtUtc,
      timezone: context.timezone,
      originalQuantity: totalQtyDec.toFixed(),
      remainingQuantity: '0',
      baseUnit: requested.baseUnit,
      unitCostMinorUnits: avgUnitCostMinorUnits,
      remainingValueMinorUnits: 0,
      currency: policy.currency,
      metadata: { receiptReference: 'WEIGHTED_AVERAGE_POOL' }
    });
    return {
      depletions: [depletion],
      totalCostMinorUnits: consumedMinorUnits,
      updatedLayers: [],
      depletedArchive: [emptyPool]
    };
  }

  const nextAvgUnitCost = Money.roundDecimalToMinorUnits(
    new Decimal(remainingValueMinorUnits).div(remainingQtyDec),
    policy.roundingMode
  );

  const consolidatedPool = CostLayer.create({
    layerId: poolLayerId,
    tenantId: context.tenantId,
    sku: context.sku,
    receivedAt: context.occurredAtUtc,
    timezone: context.timezone,
    originalQuantity: remainingQtyDec.toFixed(),
    remainingQuantity: remainingQtyDec.toFixed(),
    baseUnit: requested.baseUnit,
    unitCostMinorUnits: nextAvgUnitCost,
    remainingValueMinorUnits,
    currency: policy.currency,
    metadata: { receiptReference: 'WEIGHTED_AVERAGE_POOL' }
  });

  return {
    depletions: [depletion],
    totalCostMinorUnits: consumedMinorUnits,
    updatedLayers: [consolidatedPool],
    depletedArchive: []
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
    allocate: (layers, qty, policy, ctx) =>
      allocateDiscreteLayers(layers, qty, policy, ctx, compareFefo)
  },
  WEIGHTED_AVERAGE: {
    descriptor: {
      method: 'WEIGHTED_AVERAGE',
      name: 'Moving Weighted Average',
      description: 'Pools active cost layers and allocates COGS at the moving weighted average unit cost.',
      mode: 'POOLED_AVERAGE',
      supportsExpiryOrdering: false
    },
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
