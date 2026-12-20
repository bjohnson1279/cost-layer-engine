import { Decimal } from 'decimal.js';
import { DomainInvariantError } from '../errors.js';
import type { QuantitySnapshot } from '../types.js';

export class Quantity {
  public readonly value: Decimal;
  public readonly unit: string;
  public readonly baseUnit: string;
  public readonly toBaseFactor: Decimal;
  public readonly baseValue: Decimal;

  private constructor(
    value: Decimal,
    unit: string,
    baseUnit: string,
    toBaseFactor: Decimal
  ) {
    this.value = value;
    this.unit = unit;
    this.baseUnit = baseUnit;
    this.toBaseFactor = toBaseFactor;
    this.baseValue = value.mul(toBaseFactor);
    Object.freeze(this);
  }

  public static create(
    value: Decimal.Value,
    unit: string,
    baseUnit: string,
    toBaseFactor: Decimal.Value = 1
  ): Quantity {
    const decValue = new Decimal(value);
    const decFactor = new Decimal(toBaseFactor);

    if (!decValue.isFinite() || decValue.isNegative()) {
      throw new DomainInvariantError(
        'INVALID_QUANTITY',
        `Quantity value must be a finite non-negative number (received "${String(value)}")`,
        { value }
      );
    }
    if (!decFactor.isFinite() || decFactor.lte(0)) {
      throw new DomainInvariantError(
        'INVALID_UOM_FACTOR',
        `UoM conversion factor must be a positive finite number (received "${String(toBaseFactor)}")`,
        { toBaseFactor }
      );
    }
    const normalizedUnit = String(unit ?? '').trim().toUpperCase();
    const normalizedBase = String(baseUnit ?? '').trim().toUpperCase();
    if (!normalizedUnit || !normalizedBase) {
      throw new DomainInvariantError(
        'INVALID_UNIT',
        'Unit and baseUnit must be non-empty strings',
        { unit, baseUnit }
      );
    }
    return new Quantity(decValue, normalizedUnit, normalizedBase, decFactor);
  }

  public static fromBase(baseValue: Decimal.Value, baseUnit: string): Quantity {
    return Quantity.create(baseValue, baseUnit, baseUnit, 1);
  }

  public static zero(baseUnit: string): Quantity {
    return Quantity.fromBase(0, baseUnit);
  }

  public get baseValueString(): string {
    return this.baseValue.toFixed();
  }

  public isZero(): boolean {
    return this.baseValue.isZero();
  }

  public gt(other: Quantity): boolean {
    this.assertSameBaseUnit(other);
    return this.baseValue.gt(other.baseValue);
  }

  public gte(other: Quantity): boolean {
    this.assertSameBaseUnit(other);
    return this.baseValue.gte(other.baseValue);
  }

  public lt(other: Quantity): boolean {
    this.assertSameBaseUnit(other);
    return this.baseValue.lt(other.baseValue);
  }

  public lte(other: Quantity): boolean {
    this.assertSameBaseUnit(other);
    return this.baseValue.lte(other.baseValue);
  }

  public equals(other: Quantity): boolean {
    return this.baseUnit === other.baseUnit && this.baseValue.equals(other.baseValue);
  }

  public add(other: Quantity): Quantity {
    this.assertSameBaseUnit(other);
    return Quantity.fromBase(this.baseValue.plus(other.baseValue), this.baseUnit);
  }

  public subtract(other: Quantity): Quantity {
    this.assertSameBaseUnit(other);
    const diff = this.baseValue.minus(other.baseValue);
    if (diff.isNegative()) {
      throw new DomainInvariantError(
        'NEGATIVE_QUANTITY',
        `Quantity subtraction resulted in negative value: ${diff.toFixed()} ${this.baseUnit}`,
        { left: this.baseValueString, right: other.baseValueString, baseUnit: this.baseUnit }
      );
    }
    return Quantity.fromBase(diff, this.baseUnit);
  }

  public min(other: Quantity): Quantity {
    this.assertSameBaseUnit(other);
    return this.baseValue.lte(other.baseValue)
      ? Quantity.fromBase(this.baseValue, this.baseUnit)
      : Quantity.fromBase(other.baseValue, other.baseUnit);
  }

  public toSnapshot(): QuantitySnapshot {
    return {
      value: this.value.toFixed(),
      unit: this.unit,
      baseUnit: this.baseUnit,
      baseValue: this.baseValue.toFixed(),
      toBaseFactor: this.toBaseFactor.toFixed()
    };
  }

  private assertSameBaseUnit(other: Quantity): void {
    if (this.baseUnit !== other.baseUnit) {
      throw new DomainInvariantError(
        'BASE_UNIT_MISMATCH',
        `Cannot combine quantities with different base units: "${this.baseUnit}" vs "${other.baseUnit}"`,
        { leftBaseUnit: this.baseUnit, rightBaseUnit: other.baseUnit }
      );
    }
  }
}
