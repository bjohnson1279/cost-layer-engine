import { Decimal } from 'decimal.js';
import { DomainInvariantError } from '../errors.js';
import type {
  AuditEntrySnapshot,
  LandedCostCapitalization,
  LandedCostMovementEvent,
  LandedCostTarget,
  ValuationLineItem
} from '../types.js';
import { compareWarehouseIds, warehouseField } from '../utils/warehouse.js';
import type { CostLayer } from '../value-objects/CostLayer.js';
import { roundUnitCost } from '../value-objects/UnitCost.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import { distributeMinorUnits } from './PolicyRegistry.js';
import type { SkuState, StockBucket, TransferCohort } from './StockBucket.js';

/** What a RECEIPT or TRANSFER did, kept so that a later LANDED_COST can target it by event id. */
export interface TargetableMovement {
  readonly tenantId: string;
  readonly sku: string;
  /** Where the stock arrived. */
  readonly warehouseId: string | null;
  /** The layer a receipt created, or the stock a transfer moved. */
  readonly stock: { readonly layerId: string } | { readonly cohorts: readonly TransferCohort[] };
}

export interface LandedCostContext {
  readonly policy: ValuationPolicyConfig;
  readonly occurredAtUtc: string;
  readonly timezone: string;
  readonly findSku: (tenantId: string, sku: string) => SkuState | undefined;
  readonly findMovement: (eventId: string) => TargetableMovement | undefined;
  readonly recordAudit: (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void;
}

/** Units of one layer that a charge covers. */
interface CoveredStock {
  readonly layer: CostLayer;
  readonly quantity: Decimal;
  readonly unitCostMinorUnits: number;
  /** Set when only the units moved by one transfer are covered; null for the whole layer. */
  readonly cohort: TransferCohort | null;
}

interface ResolvedTarget {
  readonly key: string;
  readonly sku: string;
  readonly warehouseId: string | null;
  readonly targetEventId: string | null;
  readonly shared: SkuState;
  readonly stock: readonly CoveredStock[];
  readonly weight: number | string | undefined;
}

interface Holding {
  readonly bucket: StockBucket;
  readonly quantity: Decimal;
}

/**
 * Adds freight, duty and similar charges to the cost of stock already received or transferred.
 * The share of units still on hand is added to their layers; the share of units already gone
 * is expensed to COGS.
 */
export class LandedCostService {
  /** Applies one charge and returns a line item per layer it covers. */
  public apply(event: LandedCostMovementEvent, context: LandedCostContext): ValuationLineItem[] {
    if (!Number.isSafeInteger(event.amountMinorUnits) || event.amountMinorUnits === 0) {
      throw new DomainInvariantError(
        'INVALID_LANDED_COST_AMOUNT',
        `LANDED_COST "${event.eventId}" amountMinorUnits must be a non-zero safe integer`,
        { eventId: event.eventId, amountMinorUnits: event.amountMinorUnits }
      );
    }
    if (!event.targets || event.targets.length === 0) {
      throw new DomainInvariantError(
        'EMPTY_LANDED_COST_TARGETS',
        `LANDED_COST "${event.eventId}" must name at least one target`,
        { eventId: event.eventId }
      );
    }

    const targets = event.targets.map((target) => this.resolve(event, target, context));
    const seen = new Set<string>();
    for (const { key } of targets) {
      if (seen.has(key)) {
        throw new DomainInvariantError(
          'DUPLICATE_LANDED_COST_TARGET',
          `LANDED_COST "${event.eventId}" names the same stock more than once`,
          { eventId: event.eventId }
        );
      }
      seen.add(key);
    }

    const bases = this.allocationBases(event, targets);
    const targetAmounts =
      targets.length === 1 ? [event.amountMinorUnits] : distributeSigned(event.amountMinorUnits, bases);

    return targets.flatMap((target, t) => {
      // Within a transfer every unit carries the same charge.
      const amounts = distributeSigned(targetAmounts[t]!, target.stock.map((s) => s.quantity));
      return target.stock.map((stock, i) => this.applyToStock(event, target, stock, amounts[i]!, context));
    });
  }

  private resolve(
    event: LandedCostMovementEvent,
    target: LandedCostTarget,
    context: LandedCostContext
  ): ResolvedTarget {
    const notFound = (description: string): DomainInvariantError =>
      new DomainInvariantError(
        'LANDED_COST_TARGET_NOT_FOUND',
        `LANDED_COST "${event.eventId}" targets ${description}, which does not exist for tenant "${event.tenantId}" at that time`,
        { eventId: event.eventId, target }
      );
    const wholeLayer = (layer: CostLayer): CoveredStock => ({
      layer,
      quantity: layer.originalQuantity.baseValue,
      unitCostMinorUnits: layer.unitCost.minorUnits,
      cohort: null
    });

    if ('eventId' in target) {
      const movement = context.findMovement(target.eventId);
      const shared = movement && context.findSku(movement.tenantId, movement.sku);
      if (!movement || !shared || movement.tenantId !== event.tenantId) {
        throw notFound(`RECEIPT or TRANSFER "${target.eventId}"`);
      }
      const { stock } = movement;
      return {
        key: JSON.stringify('layerId' in stock ? ['layer', movement.sku, stock.layerId] : ['transfer', target.eventId]),
        sku: movement.sku,
        warehouseId: movement.warehouseId,
        targetEventId: target.eventId,
        shared,
        stock:
          'layerId' in stock
            ? [wholeLayer(shared.knownLayers.get(stock.layerId)!)]
            : stock.cohorts.map((cohort) => ({
                layer: shared.knownLayers.get(cohort.layerId)!,
                quantity: cohort.quantity,
                unitCostMinorUnits: cohort.unitCostMinorUnits,
                cohort
              })),
        weight: target.weight
      };
    }

    const shared = context.findSku(event.tenantId, target.sku);
    const layer = shared?.knownLayers.get(target.layerId);
    if (!shared || !layer) {
      throw notFound(`layer "${target.layerId}" of SKU "${target.sku}"`);
    }
    return {
      key: JSON.stringify(['layer', target.sku, target.layerId]),
      sku: target.sku,
      warehouseId: layer.warehouseId,
      targetEventId: null,
      shared,
      stock: [wholeLayer(layer)],
      weight: target.weight
    };
  }

  private allocationBases(event: LandedCostMovementEvent, targets: readonly ResolvedTarget[]): Decimal[] {
    const allocateBy = event.allocateBy ?? 'VALUE';
    const bases = targets.map(({ stock, weight }) => {
      if (allocateBy !== 'WEIGHT') {
        if (weight !== undefined) {
          throw new DomainInvariantError(
            'INVALID_LANDED_COST_WEIGHT',
            `LANDED_COST "${event.eventId}" gives a target weight but allocates by ${allocateBy}; set allocateBy to WEIGHT`,
            { eventId: event.eventId, allocateBy }
          );
        }
        return stock.reduce(
          (sum, s) => sum.plus(allocateBy === 'VALUE' ? s.quantity.mul(s.unitCostMinorUnits) : s.quantity),
          new Decimal(0)
        );
      }
      const parsed = weight === undefined ? null : new Decimal(weight);
      if (!parsed || !parsed.isFinite() || parsed.lte(0)) {
        throw new DomainInvariantError(
          'INVALID_LANDED_COST_WEIGHT',
          `LANDED_COST "${event.eventId}" allocates by WEIGHT, so every target needs a weight greater than zero`,
          { eventId: event.eventId, allocateBy }
        );
      }
      return parsed;
    });

    if (targets.length > 1) {
      const units = new Set(targets.flatMap((t) => t.stock.map((s) => s.layer.baseUnit)));
      if (allocateBy === 'QUANTITY' && units.size > 1) {
        throw new DomainInvariantError(
          'LANDED_COST_MIXED_UNITS',
          `LANDED_COST "${event.eventId}" cannot allocate by QUANTITY across base units ${[...units].join(', ')}`,
          { eventId: event.eventId, baseUnits: [...units] }
        );
      }
      if (bases.every((b) => b.isZero())) {
        throw new DomainInvariantError(
          'LANDED_COST_NO_BASIS',
          `LANDED_COST "${event.eventId}" cannot allocate by ${allocateBy}: every target has a basis of zero`,
          { eventId: event.eventId, allocateBy }
        );
      }
    }
    return bases;
  }

  private applyToStock(
    event: LandedCostMovementEvent,
    target: ResolvedTarget,
    stock: CoveredStock,
    amountMinorUnits: number,
    context: LandedCostContext
  ): ValuationLineItem {
    const { policy } = context;
    const { layer, cohort } = stock;
    const holdings = this.holdings(target.shared, layer, cohort);
    const onHand = holdings.reduce((sum, h) => sum.plus(h.quantity), new Decimal(0));
    // Returns can bring a layer back above the quantity it was received with.
    const covered = Decimal.max(stock.quantity, onHand);
    const gone = covered.minus(onHand);
    const shares = distributeSigned(amountMinorUnits, [...holdings.map((h) => h.quantity), gone]);
    const expensedMinorUnits = shares[holdings.length]!;
    const perUnit = new Decimal(amountMinorUnits).div(covered);

    const capitalized: LandedCostCapitalization[] = holdings.map(({ bucket, quantity }, i) => {
      const held = bucket.book.findActive(layer)!.remainingQuantity.baseValue;
      bucket.book.addLandedCost(layer, shares[i]!, perUnit.mul(quantity).div(held));
      return {
        warehouseId: bucket.warehouseId,
        quantity: quantity.toDecimalPlaces(6).toFixed(),
        valueMinorUnits: shares[i]!
      };
    });

    // Sold-out stock keeps the charge in its unit cost, so a later return comes back at landed cost.
    for (const bucket of target.shared.buckets) {
      const archived = bucket.archivedLayers.get(layer.layerId);
      if (archived && (!cohort || bucket.warehouseId === target.warehouseId)) {
        bucket.archivedLayers.set(layer.layerId, archived.withLandedCostAdded(0, perUnit, policy.roundingMode));
      }
    }
    if (!cohort) {
      target.shared.knownLayers.set(layer.layerId, layer.withLandedCostAdded(0, perUnit, policy.roundingMode));
    }

    context.recordAudit({
      timestampUtc: context.occurredAtUtc,
      timezone: context.timezone,
      eventId: event.eventId,
      tenantId: event.tenantId,
      sku: target.sku,
      ...warehouseField(target.warehouseId),
      action: 'LANDED_COST_ALLOCATED',
      layerId: layer.layerId,
      message: `Allocated ${amountMinorUnits} ${policy.currency} of ${event.chargeType ?? 'landed cost'} to "${layer.layerId}": ${amountMinorUnits - expensedMinorUnits} added to stock on hand, ${expensedMinorUnits} expensed to COGS`,
      details: { capitalized, expensedMinorUnits, unitCostChange: roundUnitCost(perUnit, policy.roundingMode) }
    });

    return {
      eventId: event.eventId,
      eventType: 'LANDED_COST',
      tenantId: event.tenantId,
      sku: target.sku,
      ...warehouseField(target.warehouseId),
      occurredAtUtc: context.occurredAtUtc,
      timezone: context.timezone,
      quantityBase: covered.toFixed(),
      baseUnit: layer.baseUnit,
      cogsMinorUnits: expensedMinorUnits,
      receiptValueMinorUnits: amountMinorUnits,
      depletions: [],
      createdLayerId: null,
      landedCost: {
        chargeType: event.chargeType ?? null,
        targetEventId: target.targetEventId,
        layerId: layer.layerId,
        capitalized,
        expensedQuantity: gone.toDecimalPlaces(6).toFixed(),
        expensedMinorUnits
      }
    };
  }

  /** Where the covered units are on hand now, in warehouse order. */
  private holdings(shared: SkuState, layer: CostLayer, cohort: TransferCohort | null): Holding[] {
    const holdings: Holding[] = [];
    for (const bucket of shared.buckets) {
      const onHand = bucket.book.findActive(layer)?.remainingQuantity.baseValue;
      if (!onHand) continue;
      const quantity = cohort ? Decimal.min(cohort.held.get(bucket) ?? 0, onHand) : onHand;
      if (quantity.gt(0)) holdings.push({ bucket, quantity });
    }
    return holdings.sort((a, b) => compareWarehouseIds(a.bucket.warehouseId, b.bucket.warehouseId));
  }
}

/** Like {@link distributeMinorUnits}, and also splits credits (negative amounts). */
function distributeSigned(amount: number, weights: readonly Decimal[]): number[] {
  const parts = distributeMinorUnits(Math.abs(amount), weights);
  return amount < 0 ? parts.map((p) => (p === 0 ? 0 : -p)) : parts;
}
