import { Decimal } from 'decimal.js';
import { DomainInvariantError } from '../errors.js';
import type {
  KitBuildMovementEvent,
  KitComponentValuation,
  LayerDepletionRecord
} from '../types.js';
import { CostLayer } from '../value-objects/CostLayer.js';
import { Money } from '../value-objects/Money.js';
import { roundUnitCost } from '../value-objects/UnitCost.js';
import type { Quantity } from '../value-objects/Quantity.js';
import { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import { LayerAllocator } from './LayerAllocator.js';

export interface KitBuildExecutionResult {
  readonly kitLayer: CostLayer;
  readonly componentValuations: readonly KitComponentValuation[];
  readonly updatedComponentLayers: ReadonlyMap<string, readonly CostLayer[]>;
  readonly depletedComponentArchive: ReadonlyMap<string, readonly CostLayer[]>;
  readonly totalBuildValueMinorUnits: number;
}

/**
 * Depletes a component SKU and applies the result to the caller's own state.
 * When supplied to {@link KitValuationService.buildKit}, the service does not
 * track component layers itself, and the returned layer maps are empty.
 */
export type KitComponentAllocator = (
  componentSku: string,
  quantity: Quantity
) => { readonly depletions: readonly LayerDepletionRecord[]; readonly totalCostMinorUnits: number };

export class KitValuationService {
  private readonly allocator: LayerAllocator;

  constructor(allocator: LayerAllocator = new LayerAllocator()) {
    this.allocator = allocator;
  }

  public buildKit(
    event: KitBuildMovementEvent,
    occurredAtUtc: string,
    getActiveLayers: (tenantId: string, sku: string) => readonly CostLayer[],
    policy: ValuationPolicyConfig,
    allocateComponent?: KitComponentAllocator
  ): KitBuildExecutionResult {
    if (!event.components || event.components.length === 0) {
      throw new DomainInvariantError(
        'EMPTY_KIT_COMPONENTS',
        `KIT_BUILD event "${event.eventId}" must specify at least one component`
      );
    }

    const kitQuantity = policy.normalizeQuantity(event.sku, event.quantity, event.unit);
    if (kitQuantity.isZero()) {
      throw new DomainInvariantError(
        'ZERO_KIT_QUANTITY',
        `KIT_BUILD event "${event.eventId}" quantity must be greater than zero`
      );
    }

    const overhead = event.assemblyOverheadMinorUnits ?? 0;
    if (!Number.isSafeInteger(overhead) || overhead < 0) {
      throw new DomainInvariantError(
        'INVALID_ASSEMBLY_OVERHEAD',
        `KIT_BUILD event "${event.eventId}" assemblyOverheadMinorUnits must be a non-negative safe integer`
      );
    }

    const updatedComponentLayers = new Map<string, readonly CostLayer[]>();
    const depletedComponentArchive = new Map<string, readonly CostLayer[]>();
    const componentValuations: KitComponentValuation[] = [];
    let componentCostTotal = 0;

    for (const component of event.components) {
      const compQty = policy.normalizeQuantity(component.sku, component.quantity, component.unit);
      if (compQty.isZero()) {
        throw new DomainInvariantError(
          'ZERO_COMPONENT_QUANTITY',
          `Component "${component.sku}" in KIT_BUILD "${event.eventId}" must have positive quantity`
        );
      }

      let allocation: { readonly depletions: readonly LayerDepletionRecord[]; readonly totalCostMinorUnits: number };
      if (allocateComponent) {
        allocation = allocateComponent(component.sku, compQty);
      } else {
        const currentLayers =
          updatedComponentLayers.get(component.sku) ?? getActiveLayers(event.tenantId, component.sku);

        const layerAllocation = this.allocator.allocate(currentLayers, compQty, policy, {
          tenantId: event.tenantId,
          sku: component.sku,
          warehouseId: event.warehouseId,
          occurredAtUtc,
          timezone: event.timezone
        });

        updatedComponentLayers.set(component.sku, layerAllocation.updatedLayers);
        const prevArchive = depletedComponentArchive.get(component.sku) ?? [];
        depletedComponentArchive.set(component.sku, [...prevArchive, ...layerAllocation.depletedArchive]);
        allocation = layerAllocation;
      }

      componentCostTotal += allocation.totalCostMinorUnits;
      componentValuations.push({
        componentSku: component.sku,
        quantityConsumed: compQty.baseValueString,
        baseUnit: compQty.baseUnit,
        totalCostMinorUnits: allocation.totalCostMinorUnits,
        depletions: allocation.depletions
      });
    }

    const totalBuildValueMinorUnits = componentCostTotal + overhead;
    const unitCostMinorUnits = roundUnitCost(
      new Decimal(totalBuildValueMinorUnits).div(kitQuantity.baseValue),
      policy.roundingMode
    );

    const layerId = event.layerId?.trim() || `KIT-${event.eventId}`;
    const kitLayer = CostLayer.create({
      layerId,
      tenantId: event.tenantId,
      sku: event.sku,
      warehouseId: event.warehouseId,
      receivedAt: occurredAtUtc,
      timezone: event.timezone,
      originalQuantity: kitQuantity.baseValueString,
      remainingQuantity: kitQuantity.baseValueString,
      baseUnit: kitQuantity.baseUnit,
      unitCostMinorUnits,
      remainingValueMinorUnits: totalBuildValueMinorUnits,
      currency: policy.currency,
      metadata: {
        lotNumber: event.lotNumber ?? null,
        serialNumber: null,
        receiptReference: event.referenceId ?? event.eventId,
        expiresAt: event.expiresAt ?? null
      }
    });

    return {
      kitLayer,
      componentValuations,
      updatedComponentLayers,
      depletedComponentArchive,
      totalBuildValueMinorUnits
    };
  }
}
