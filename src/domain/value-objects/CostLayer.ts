import { Decimal } from 'decimal.js';
import { DomainInvariantError } from '../errors.js';
import type {
  CostLayerMetadata,
  CostLayerSnapshot,
  LayerDepletionRecord,
  RoundingMode
} from '../types.js';
import { assertValidIanaTimezone, assertValidUtcTimestamp } from '../utils/timestamp.js';
import { normalizeWarehouseId, warehouseField } from '../utils/warehouse.js';
import { Money } from './Money.js';
import { UnitCost, assertValidUnitCost } from './UnitCost.js';
import { Quantity } from './Quantity.js';

export interface LayerDepletionOutcome {
  readonly depletion: LayerDepletionRecord;
  readonly remainingLayer: CostLayer;
}

export class CostLayer {
  public readonly layerId: string;
  public readonly tenantId: string;
  public readonly sku: string;
  /** Null when the stock is not assigned to a warehouse. */
  public readonly warehouseId: string | null;
  public readonly receivedAt: string;
  public readonly timezone: string;
  public readonly originalQuantity: Quantity;
  public readonly remainingQuantity: Quantity;
  public readonly unitCost: UnitCost;
  public readonly remainingValue: Money;
  public readonly metadata: CostLayerMetadata;

  private constructor(
    layerId: string,
    tenantId: string,
    sku: string,
    receivedAt: string,
    timezone: string,
    originalQuantity: Quantity,
    remainingQuantity: Quantity,
    unitCost: UnitCost,
    remainingValue: Money,
    metadata: CostLayerMetadata,
    warehouseId: string | null
  ) {
    this.layerId = layerId;
    this.tenantId = tenantId;
    this.sku = sku;
    this.warehouseId = warehouseId;
    this.receivedAt = receivedAt;
    this.timezone = timezone;
    this.originalQuantity = originalQuantity;
    this.remainingQuantity = remainingQuantity;
    this.unitCost = unitCost;
    this.remainingValue = remainingValue;
    this.metadata = Object.freeze({ ...metadata });
    Object.freeze(this);
  }

  public static create(snapshot: CostLayerSnapshot): CostLayer {
    if (!snapshot.layerId?.trim()) {
      throw new DomainInvariantError('INVALID_LAYER_ID', 'layerId must be a non-empty string');
    }
    if (!snapshot.tenantId?.trim()) {
      throw new DomainInvariantError('INVALID_TENANT_ID', 'tenantId must be a non-empty string');
    }
    if (!snapshot.sku?.trim()) {
      throw new DomainInvariantError('INVALID_SKU', 'sku must be a non-empty string');
    }

    const receivedAt = assertValidUtcTimestamp(snapshot.receivedAt, 'receivedAt');
    const timezone = assertValidIanaTimezone(snapshot.timezone, 'timezone');
    const expiresAt =
      snapshot.metadata?.expiresAt != null
        ? assertValidUtcTimestamp(snapshot.metadata.expiresAt, 'metadata.expiresAt')
        : null;

    const originalQuantity = Quantity.fromBase(snapshot.originalQuantity, snapshot.baseUnit);
    const remainingQuantity = Quantity.fromBase(snapshot.remainingQuantity, snapshot.baseUnit);

    if (remainingQuantity.gt(originalQuantity)) {
      throw new DomainInvariantError(
        'LAYER_REMAINING_EXCEEDS_ORIGINAL',
        `Layer "${snapshot.layerId}" remainingQuantity (${remainingQuantity.baseValueString}) exceeds originalQuantity (${originalQuantity.baseValueString})`
      );
    }

    const remainingValue = Money.fromMinorUnits(
      snapshot.remainingValueMinorUnits,
      snapshot.currency
    );
    const unitCost = UnitCost.create(
      snapshot.unitCostMinorUnits,
      remainingValue.currency,
      `Layer "${snapshot.layerId}" unitCostMinorUnits`
    );
    if (remainingValue.isNegative()) {
      throw new DomainInvariantError(
        'NEGATIVE_LAYER_VALUE',
        `Layer "${snapshot.layerId}" remainingValueMinorUnits cannot be negative`
      );
    }

    return new CostLayer(
      snapshot.layerId.trim(),
      snapshot.tenantId.trim(),
      snapshot.sku.trim(),
      receivedAt,
      timezone,
      originalQuantity,
      remainingQuantity,
      unitCost,
      remainingValue,
      {
        lotNumber: snapshot.metadata?.lotNumber ?? null,
        serialNumber: snapshot.metadata?.serialNumber ?? null,
        receiptReference: snapshot.metadata?.receiptReference ?? null,
        expiresAt
      },
      normalizeWarehouseId(snapshot.warehouseId)
    );
  }

  public get baseUnit(): string {
    return this.remainingQuantity.baseUnit;
  }

  public get currency(): string {
    return this.remainingValue.currency;
  }

  public get remainingQuantityString(): string {
    return this.remainingQuantity.baseValueString;
  }

  public get remainingValueMinorUnits(): number {
    return this.remainingValue.minorUnits;
  }

  public isDepleted(): boolean {
    return this.remainingQuantity.isZero();
  }

  public deplete(requested: Quantity, roundingMode: RoundingMode): LayerDepletionOutcome {
    if (requested.isZero()) {
      throw new DomainInvariantError(
        'ZERO_DEPLETION',
        `Cannot deplete zero quantity from layer "${this.layerId}"`
      );
    }
    if (this.isDepleted()) {
      throw new DomainInvariantError(
        'LAYER_ALREADY_DEPLETED',
        `Layer "${this.layerId}" is already fully depleted`
      );
    }

    const consumeQty = requested.min(this.remainingQuantity);
    const nextRemainingQty = this.remainingQuantity.subtract(consumeQty);
    const isFullDepletion = nextRemainingQty.isZero();

    let consumedMinorUnits: number;
    if (isFullDepletion) {
      consumedMinorUnits = this.remainingValue.minorUnits;
    } else {
      const proportion = consumeQty.baseValue.div(this.remainingQuantity.baseValue);
      consumedMinorUnits = Money.roundDecimalToMinorUnits(
        proportion.mul(this.remainingValue.minorUnits),
        roundingMode
      );
    }

    const nextRemainingValue = Money.fromMinorUnits(
      this.remainingValue.minorUnits - consumedMinorUnits,
      this.currency
    );

    const remainingLayer = new CostLayer(
      this.layerId,
      this.tenantId,
      this.sku,
      this.receivedAt,
      this.timezone,
      this.originalQuantity,
      nextRemainingQty,
      this.unitCost,
      nextRemainingValue,
      this.metadata,
      this.warehouseId
    );

    const depletion: LayerDepletionRecord = {
      layerId: this.layerId,
      quantityDepleted: consumeQty.baseValueString,
      baseUnit: this.baseUnit,
      unitCostMinorUnits: this.unitCost.minorUnits,
      totalCostMinorUnits: consumedMinorUnits,
      remainingQuantityAfter: nextRemainingQty.baseValueString,
      partialSplit: !isFullDepletion,
      lotNumber: this.metadata.lotNumber ?? null,
      expiresAt: this.metadata.expiresAt ?? null
    };

    return { depletion, remainingLayer };
  }

  public restore(
    quantityToRestore: Quantity,
    roundingMode: RoundingMode,
    overrideUnitCostMinorUnits?: number
  ): { restoredLayer: CostLayer; restoredValueMinorUnits: number } {
    if (quantityToRestore.isZero()) {
      throw new DomainInvariantError(
        'ZERO_RESTORE',
        `Cannot restore zero quantity to layer "${this.layerId}"`
      );
    }
    const nextRemainingQty = this.remainingQuantity.add(quantityToRestore);
    const nextOriginalQty = nextRemainingQty.gt(this.originalQuantity)
      ? nextRemainingQty
      : this.originalQuantity;

    const unitCostToUse =
      overrideUnitCostMinorUnits === undefined
        ? this.unitCost.minorUnits
        : assertValidUnitCost(overrideUnitCostMinorUnits);
    const addedMinorUnits = Money.roundDecimalToMinorUnits(
      new Decimal(unitCostToUse).mul(quantityToRestore.baseValue),
      roundingMode
    );

    const nextRemainingValue = Money.fromMinorUnits(
      this.remainingValue.minorUnits + addedMinorUnits,
      this.currency
    );

    const restoredLayer = new CostLayer(
      this.layerId,
      this.tenantId,
      this.sku,
      this.receivedAt,
      this.timezone,
      nextOriginalQty,
      nextRemainingQty,
      this.unitCost,
      nextRemainingValue,
      this.metadata,
      this.warehouseId
    );

    return { restoredLayer, restoredValueMinorUnits: addedMinorUnits };
  }

  /**
   * Returns a copy of this layer carrying a different remaining value, with the same
   * quantities and metadata. Used by pooled costing methods that re-spread value across layers.
   */
  public withRemainingValue(remainingValueMinorUnits: number): CostLayer {
    const nextRemainingValue = Money.fromMinorUnits(remainingValueMinorUnits, this.currency);
    if (nextRemainingValue.isNegative()) {
      throw new DomainInvariantError(
        'NEGATIVE_LAYER_VALUE',
        `Layer "${this.layerId}" remaining value cannot be negative`
      );
    }
    if (this.isDepleted() && remainingValueMinorUnits !== 0) {
      throw new DomainInvariantError(
        'DEPLETED_LAYER_HAS_VALUE',
        `Depleted layer "${this.layerId}" cannot carry remaining value`
      );
    }
    return new CostLayer(
      this.layerId,
      this.tenantId,
      this.sku,
      this.receivedAt,
      this.timezone,
      this.originalQuantity,
      this.remainingQuantity,
      this.unitCost,
      nextRemainingValue,
      this.metadata,
      this.warehouseId
    );
  }

  /**
   * The same layer as held by another warehouse: identity, received date, unit cost, lot and
   * expiry are unchanged, and only the balance held there differs.
   */
  public heldAt(
    warehouseId: string | null,
    remainingQuantity: Quantity,
    remainingValueMinorUnits: number
  ): CostLayer {
    return new CostLayer(
      this.layerId,
      this.tenantId,
      this.sku,
      this.receivedAt,
      this.timezone,
      remainingQuantity.gt(this.originalQuantity) ? remainingQuantity : this.originalQuantity,
      remainingQuantity,
      this.unitCost,
      Money.fromMinorUnits(remainingValueMinorUnits, this.currency),
      this.metadata,
      warehouseId
    );
  }

  public toSnapshot(): CostLayerSnapshot {
    return {
      layerId: this.layerId,
      tenantId: this.tenantId,
      sku: this.sku,
      ...warehouseField(this.warehouseId),
      receivedAt: this.receivedAt,
      timezone: this.timezone,
      originalQuantity: this.originalQuantity.baseValueString,
      remainingQuantity: this.remainingQuantity.baseValueString,
      baseUnit: this.baseUnit,
      unitCostMinorUnits: this.unitCost.minorUnits,
      remainingValueMinorUnits: this.remainingValue.minorUnits,
      currency: this.currency,
      metadata: { ...this.metadata }
    };
  }
}
