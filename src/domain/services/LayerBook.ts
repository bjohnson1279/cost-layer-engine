import { Decimal } from 'decimal.js';
import { DomainInvariantError, InsufficientStockError } from '../errors.js';
import type { LayerWriteDown } from '../types.js';
import type { CostLayer } from '../value-objects/CostLayer.js';
import { Money } from '../value-objects/Money.js';
import { Quantity } from '../value-objects/Quantity.js';
import type { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import {
  type AllocationContext,
  type AllocationResult,
  type PolicyStrategy,
  distributeMinorUnits,
  drawAtWeightedAverage,
  getPolicyStrategy
} from './PolicyRegistry.js';

export type LayerAllocateFn = (
  activeLayers: readonly CostLayer[],
  requested: Quantity,
  policy: ValuationPolicyConfig,
  context: AllocationContext
) => AllocationResult;

export interface WriteDownResult {
  /** Units tested. */
  readonly quantity: Decimal;
  /** Their value before the write-down. */
  readonly carryingValueMinorUnits: number;
  readonly writeDownMinorUnits: number;
  /** The layers that lost value. */
  readonly layers: readonly LayerWriteDown[];
}

/**
 * The active cost layers of one (tenant, SKU, warehouse), kept in the policy's draw order with running
 * totals. An issue only touches the layers it draws from, so its cost does not grow with the
 * number of open layers (apart from an array splice).
 *
 * Under WEIGHTED_AVERAGE the book's total value is the pool value, and individual layer values
 * are only spread out when layers are read through {@link layersWithValues}.
 */
export class LayerBook {
  private readonly layers: CostLayer[] = [];
  private readonly layerIds = new Set<string>();
  private totalQuantity = new Decimal(0);
  private totalValue = 0;
  private readonly strategy: PolicyStrategy;
  private readonly pooled: boolean;

  constructor(
    private readonly policy: ValuationPolicyConfig,
    private readonly allocateDiscrete: LayerAllocateFn
  ) {
    this.strategy = getPolicyStrategy(policy.method);
    this.pooled = this.strategy.descriptor.mode === 'POOLED_AVERAGE';
  }

  public get quantity(): Decimal {
    return this.totalQuantity;
  }

  public get valueMinorUnits(): number {
    return this.totalValue;
  }

  public has(layerId: string): boolean {
    return this.layerIds.has(layerId);
  }

  public find(layerId: string): CostLayer | undefined {
    if (!this.layerIds.has(layerId)) return undefined;
    return this.layers.find((l) => l.layerId === layerId);
  }

  /** Like {@link find}, but by draw-order key, so it stays fast with many open layers. */
  public findActive(layer: CostLayer): CostLayer | undefined {
    return this.layerIds.has(layer.layerId) ? this.locate(layer).held : undefined;
  }

  /** Adds a non-depleted layer at its place in draw order (after any equal keys). */
  public insert(layer: CostLayer): void {
    if (layer.isDepleted()) {
      throw new DomainInvariantError('INSERT_DEPLETED_LAYER', `Layer "${layer.layerId}" has no remaining quantity`);
    }
    this.layers.splice(this.insertionIndex(layer), 0, layer);
    this.layerIds.add(layer.layerId);
    this.totalQuantity = this.totalQuantity.plus(layer.remainingQuantity.baseValue);
    this.totalValue += layer.remainingValueMinorUnits;
  }

  /** Adds an arriving part of a layer to the part already active here, which has the same draw-order key. */
  public merge(arriving: CostLayer): void {
    const { index, held } = this.locate(arriving);
    const quantity = held.remainingQuantity.add(arriving.remainingQuantity);
    const merged = held.heldAt(
      held.warehouseId,
      quantity,
      held.remainingValueMinorUnits + arriving.remainingValueMinorUnits
    );
    // Freight on a transfer, or a write-down in one warehouse, lands on one part only, so the
    // parts can differ in landed cost and write-down.
    const average = (a: number, b: number): Decimal.Value =>
      a === b || quantity.isZero()
        ? a
        : held.remainingQuantity.baseValue
            .mul(a)
            .plus(arriving.remainingQuantity.baseValue.mul(b))
            .div(quantity.baseValue);
    this.layers[index] = merged.withUnitCostChanges(
      average(held.landedUnitCostMinorUnits, arriving.landedUnitCostMinorUnits),
      average(held.writeDownUnitCostMinorUnits, arriving.writeDownUnitCostMinorUnits),
      this.policy.roundingMode
    );
    this.totalQuantity = this.totalQuantity.plus(arriving.remainingQuantity.baseValue);
    this.totalValue += arriving.remainingValueMinorUnits;
  }

  /** Adds a landed cost charge (or credit) to the part of `layer` that is active here. */
  public addLandedCost(layer: CostLayer, valueMinorUnits: number, perUnitMinorUnits: Decimal): void {
    const { index, held } = this.locate(layer);
    const nextValue = (this.pooled ? this.totalValue : held.remainingValueMinorUnits) + valueMinorUnits;
    if (nextValue < 0) {
      throw new DomainInvariantError(
        'LANDED_COST_CREDIT_EXCEEDS_VALUE',
        `A landed cost credit of ${-valueMinorUnits} is more than the value of the stock of layer "${layer.layerId}" on hand`,
        { layerId: layer.layerId, valueMinorUnits }
      );
    }
    // Under weighted average the value belongs to the pool, not to the layer.
    this.layers[index] = held.withLandedCostAdded(
      this.pooled ? 0 : valueMinorUnits,
      perUnitMinorUnits,
      this.policy.roundingMode
    );
    this.totalValue += valueMinorUnits;
  }

  /**
   * Lowers stock carried above `unitValueMinorUnits` to that value: all of it, or one active
   * layer. Discrete layers are tested one by one; under weighted average the pool is tested.
   */
  public writeDown(unitValueMinorUnits: number, layerId?: string): WriteDownResult {
    const valueAtUnitPrice = (quantity: Decimal): number =>
      Money.roundDecimalToMinorUnits(quantity.mul(unitValueMinorUnits), this.policy.roundingMode);
    const tested = this.layers.flatMap((layer, index) =>
      layerId === undefined || layer.layerId === layerId ? [{ layer, index, quantity: layer.remainingQuantity.baseValue }] : []
    );
    const quantity = layerId === undefined ? this.totalQuantity : (tested[0]?.quantity ?? new Decimal(0));

    let carryingValueMinorUnits: number;
    let losses: number[];
    if (this.pooled) {
      // Every unit carries the average, whichever layer it is in.
      const pooledValue = (units: Decimal): Decimal =>
        units.isZero() ? units : units.mul(this.totalValue).div(this.totalQuantity);
      carryingValueMinorUnits = Money.roundDecimalToMinorUnits(pooledValue(quantity), this.policy.roundingMode);
      let excess = carryingValueMinorUnits - valueAtUnitPrice(quantity);
      if (layerId !== undefined && tested[0]) {
        // The rest of the pool keeps the average above a layer's own value. Going by the layer's
        // own unit cost as well keeps a repeated write-down from being taken twice.
        const ownExcess = new Decimal(tested[0].layer.fullUnitCostMinorUnits).minus(unitValueMinorUnits);
        excess = Math.min(excess, Money.roundDecimalToMinorUnits(ownExcess.mul(quantity), this.policy.roundingMode));
      }
      losses = excess > 0 ? distributeMinorUnits(excess, tested.map((t) => t.quantity)) : [];
    } else {
      carryingValueMinorUnits = tested.reduce((sum, t) => sum + t.layer.remainingValueMinorUnits, 0);
      losses = tested.map((t) => Math.max(0, t.layer.remainingValueMinorUnits - valueAtUnitPrice(t.quantity)));
    }

    const writeDownMinorUnits = losses.reduce((sum, l) => sum + l, 0);
    if (writeDownMinorUnits > 0) {
      tested.forEach(({ layer, index }, i) => {
        if (!this.pooled && losses[i] === 0) return;
        // Under weighted average the value belongs to the pool, not to the layer.
        this.layers[index] = layer.withWriteDown(this.pooled ? 0 : losses[i]!, unitValueMinorUnits);
      });
      this.totalValue -= writeDownMinorUnits;
    }

    return {
      quantity,
      carryingValueMinorUnits,
      writeDownMinorUnits,
      layers: tested.flatMap((t, i) =>
        (losses[i] ?? 0) > 0
          ? [{ layerId: t.layer.layerId, quantity: t.quantity.toFixed(), writeDownMinorUnits: losses[i]! }]
          : []
      )
    };
  }

  /** Finds the active part of a layer by its draw-order key. */
  private locate(layer: CostLayer): { readonly index: number; readonly held: CostLayer } {
    // The draw order is total (it ends in layerId), so the match sits just before the insertion point.
    const index = this.insertionIndex(layer) - 1;
    const held = this.layers[index];
    if (held?.layerId !== layer.layerId) {
      throw new DomainInvariantError('LAYER_NOT_ACTIVE', `Layer "${layer.layerId}" is not active`);
    }
    return { index, held };
  }

  private insertionIndex(layer: CostLayer): number {
    let lo = 0;
    let hi = this.layers.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.strategy.compare(layer, this.layers[mid]!, this.policy) < 0) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return lo;
  }

  /** Swaps in a new version of an active layer whose draw-order key is unchanged (e.g. a restock). */
  public replace(next: CostLayer): void {
    const index = this.layers.findIndex((l) => l.layerId === next.layerId);
    const previous = this.layers[index];
    if (!previous) {
      throw new DomainInvariantError('LAYER_NOT_ACTIVE', `Layer "${next.layerId}" is not active`);
    }
    this.layers[index] = next;
    this.totalQuantity = this.totalQuantity
      .minus(previous.remainingQuantity.baseValue)
      .plus(next.remainingQuantity.baseValue);
    this.totalValue += next.remainingValueMinorUnits - previous.remainingValueMinorUnits;
  }

  /** Draws `requested` by the policy. `updatedLayers` holds only the layers that were drawn from and remain. */
  public allocate(requested: Quantity, context: AllocationContext): AllocationResult {
    if (this.totalQuantity.lt(requested.baseValue)) {
      throw new InsufficientStockError(
        context.tenantId,
        context.sku,
        requested.baseValueString,
        this.totalQuantity.toFixed(),
        requested.baseUnit,
        context.warehouseId
      );
    }

    // The leading layers that cover the request.
    let prefixLength = 0;
    let covered = new Decimal(0);
    while (covered.lt(requested.baseValue) && prefixLength < this.layers.length) {
      covered = covered.plus(this.layers[prefixLength]!.remainingQuantity.baseValue);
      prefixLength++;
    }
    const prefix = this.layers.slice(0, prefixLength);

    let result: AllocationResult;
    if (this.pooled) {
      const draw = drawAtWeightedAverage(prefix, requested, this.totalQuantity, this.totalValue, this.policy);
      result = {
        depletions: draw.depletions,
        totalCostMinorUnits: draw.totalCostMinorUnits,
        updatedLayers: draw.remainders,
        depletedArchive: draw.depletedArchive
      };
    } else {
      result = this.allocateDiscrete(prefix, requested, this.policy, context);
    }

    this.layers.splice(0, prefixLength, ...result.updatedLayers);
    for (const archived of result.depletedArchive) {
      this.layerIds.delete(archived.layerId);
    }
    this.totalQuantity = this.totalQuantity.minus(requested.baseValue);
    this.totalValue -= result.totalCostMinorUnits;
    return result;
  }

  /**
   * Active layers in draw order with their remaining values. Under weighted average the pool
   * value is spread across layers by quantity, so every unit carries the average cost.
   */
  public layersWithValues(): CostLayer[] {
    if (!this.pooled) {
      return [...this.layers];
    }
    const shares = distributeMinorUnits(
      this.totalValue,
      this.layers.map((l) => l.remainingQuantity.baseValue)
    );
    return this.layers.map((l, i) => l.withRemainingValue(shares[i] ?? 0));
  }
}
