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
import { UnitCost, assertValidUnitCost, roundUnitCost } from './UnitCost.js';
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
  /** Purchase cost per unit, without landed cost. */
  public readonly unitCost: UnitCost;
  /** Landed cost per unit on top of the purchase cost; negative after a net credit. */
  public readonly landedUnitCostMinorUnits: number;
  /** Part of the unit cost already written off. */
  public readonly writeDownUnitCostMinorUnits: number;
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
    warehouseId: string | null,
    landedUnitCostMinorUnits: number,
    writeDownUnitCostMinorUnits: number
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
    this.landedUnitCostMinorUnits = landedUnitCostMinorUnits;
    this.writeDownUnitCostMinorUnits = writeDownUnitCostMinorUnits;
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
    const landedUnitCostMinorUnits = snapshot.landedUnitCostMinorUnits ?? 0;
    assertValidUnitCost(
      new Decimal(unitCost.minorUnits).plus(landedUnitCostMinorUnits).toNumber(),
      `Layer "${snapshot.layerId}" unitCostMinorUnits + landedUnitCostMinorUnits`
    );
    const writeDownUnitCostMinorUnits = assertValidUnitCost(
      snapshot.writeDownUnitCostMinorUnits ?? 0,
      `Layer "${snapshot.layerId}" writeDownUnitCostMinorUnits`
    );
    assertValidUnitCost(
      new Decimal(unitCost.minorUnits).plus(landedUnitCostMinorUnits).minus(writeDownUnitCostMinorUnits).toNumber(),
      `Layer "${snapshot.layerId}" unit cost after writeDownUnitCostMinorUnits`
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
      normalizeWarehouseId(snapshot.warehouseId),
      landedUnitCostMinorUnits,
      writeDownUnitCostMinorUnits
    );
  }

  /** A copy with a different balance; identity, dates, costs, lot and expiry are kept. */
  private copy(changes: {
    readonly originalQuantity?: Quantity;
    readonly remainingQuantity?: Quantity;
    readonly remainingValue?: Money;
    readonly warehouseId?: string | null;
    readonly landedUnitCostMinorUnits?: number;
    readonly writeDownUnitCostMinorUnits?: number;
  }): CostLayer {
    return new CostLayer(
      this.layerId,
      this.tenantId,
      this.sku,
      this.receivedAt,
      this.timezone,
      changes.originalQuantity ?? this.originalQuantity,
      changes.remainingQuantity ?? this.remainingQuantity,
      this.unitCost,
      changes.remainingValue ?? this.remainingValue,
      this.metadata,
      changes.warehouseId === undefined ? this.warehouseId : changes.warehouseId,
      changes.landedUnitCostMinorUnits ?? this.landedUnitCostMinorUnits,
      changes.writeDownUnitCostMinorUnits ?? this.writeDownUnitCostMinorUnits
    );
  }

  /** Purchase cost plus landed cost less write-downs, per unit. */
  public get fullUnitCostMinorUnits(): number {
    return new Decimal(this.unitCost.minorUnits)
      .plus(this.landedUnitCostMinorUnits)
      .minus(this.writeDownUnitCostMinorUnits)
      .toNumber();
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

    const remainingLayer = this.copy({ remainingQuantity: nextRemainingQty, remainingValue: nextRemainingValue });

    const depletion: LayerDepletionRecord = {
      layerId: this.layerId,
      quantityDepleted: consumeQty.baseValueString,
      baseUnit: this.baseUnit,
      unitCostMinorUnits: this.fullUnitCostMinorUnits,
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
        ? this.fullUnitCostMinorUnits
        : assertValidUnitCost(overrideUnitCostMinorUnits);
    const addedMinorUnits = Money.roundDecimalToMinorUnits(
      new Decimal(unitCostToUse).mul(quantityToRestore.baseValue),
      roundingMode
    );

    const nextRemainingValue = Money.fromMinorUnits(
      this.remainingValue.minorUnits + addedMinorUnits,
      this.currency
    );

    const restoredLayer = this.copy({
      originalQuantity: nextOriginalQty,
      remainingQuantity: nextRemainingQty,
      remainingValue: nextRemainingValue
    });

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
    return this.copy({ remainingValue: nextRemainingValue });
  }

  /**
   * The same layer as held by another warehouse: identity, received date, costs, lot and
   * expiry are unchanged, and only the balance held there differs.
   */
  public heldAt(
    warehouseId: string | null,
    remainingQuantity: Quantity,
    remainingValueMinorUnits: number
  ): CostLayer {
    return this.copy({
      originalQuantity: remainingQuantity.gt(this.originalQuantity) ? remainingQuantity : this.originalQuantity,
      remainingQuantity,
      remainingValue: Money.fromMinorUnits(remainingValueMinorUnits, this.currency),
      warehouseId
    });
  }

  /** Adds a landed cost charge (or credit) to the value on hand and to the unit cost. */
  public withLandedCostAdded(
    valueMinorUnits: number,
    perUnitMinorUnits: Decimal,
    roundingMode: RoundingMode
  ): CostLayer {
    return this.withRemainingValue(this.remainingValueMinorUnits + valueMinorUnits).withUnitCostChanges(
      perUnitMinorUnits.plus(this.landedUnitCostMinorUnits),
      this.writeDownUnitCostMinorUnits,
      roundingMode
    );
  }

  /**
   * Sets the landed cost and the write-down per unit. A credit cannot take the unit cost below
   * zero, and no more can be written off than the unit cost.
   */
  public withUnitCostChanges(
    landedPerUnitMinorUnits: Decimal.Value,
    writeDownPerUnitMinorUnits: Decimal.Value,
    roundingMode: RoundingMode
  ): CostLayer {
    const landedUnitCostMinorUnits = Math.max(
      roundUnitCost(landedPerUnitMinorUnits, roundingMode),
      0 - this.unitCost.minorUnits
    );
    return this.copy({
      landedUnitCostMinorUnits,
      writeDownUnitCostMinorUnits: Math.min(
        roundUnitCost(writeDownPerUnitMinorUnits, roundingMode),
        new Decimal(this.unitCost.minorUnits).plus(landedUnitCostMinorUnits).toNumber()
      )
    });
  }

  /** Takes a write-down off the value on hand and caps the unit cost at `unitValueMinorUnits`. */
  public withWriteDown(valueMinorUnits: number, unitValueMinorUnits: number): CostLayer {
    const excess = new Decimal(this.fullUnitCostMinorUnits).minus(unitValueMinorUnits);
    const next = this.withRemainingValue(this.remainingValueMinorUnits - valueMinorUnits);
    return excess.lte(0)
      ? next
      : next.copy({ writeDownUnitCostMinorUnits: excess.plus(this.writeDownUnitCostMinorUnits).toNumber() });
  }

  /** The layer as first received, before any write-down. */
  public withoutWriteDown(): CostLayer {
    return this.copy({ writeDownUnitCostMinorUnits: 0 });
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
      ...(this.landedUnitCostMinorUnits === 0 ? {} : { landedUnitCostMinorUnits: this.landedUnitCostMinorUnits }),
      ...(this.writeDownUnitCostMinorUnits === 0
        ? {}
        : { writeDownUnitCostMinorUnits: this.writeDownUnitCostMinorUnits }),
      remainingValueMinorUnits: this.remainingValue.minorUnits,
      currency: this.currency,
      metadata: { ...this.metadata }
    };
  }
}
