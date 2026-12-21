import { Decimal } from 'decimal.js';
import { DomainInvariantError } from '../errors.js';
import type { RoundingMode } from '../types.js';
import { toDecimalRoundingMode } from './Money.js';

/** Unit costs may carry fractions of a minor unit (e.g. 0.3 cents per screw), up to this many places. */
export const MAX_UNIT_COST_DECIMAL_PLACES = 6;

/**
 * Cost of one base unit, in minor units of the currency. Unlike {@link Money}, a unit cost
 * may be fractional; extended amounts (unit cost x quantity) are rounded to whole minor units.
 */
export class UnitCost {
  public readonly minorUnits: number;
  public readonly currency: string;

  private constructor(minorUnits: number, currency: string) {
    this.minorUnits = minorUnits;
    this.currency = currency;
    Object.freeze(this);
  }

  public static create(minorUnits: number, currency: string, fieldName = 'unitCostMinorUnits'): UnitCost {
    return new UnitCost(assertValidUnitCost(minorUnits, fieldName), currency);
  }

  public get decimal(): Decimal {
    return new Decimal(this.minorUnits);
  }
}

/** Validates a unit cost: finite, non-negative, at most {@link MAX_UNIT_COST_DECIMAL_PLACES} decimals. */
export function assertValidUnitCost(value: number, fieldName = 'unitCostMinorUnits'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new DomainInvariantError(
      'INVALID_UNIT_COST',
      `${fieldName} must be a finite, non-negative number of minor units (received ${String(value)})`,
      { fieldName, value }
    );
  }
  if (new Decimal(value).decimalPlaces() > MAX_UNIT_COST_DECIMAL_PLACES) {
    throw new DomainInvariantError(
      'INVALID_UNIT_COST',
      `${fieldName} may have at most ${MAX_UNIT_COST_DECIMAL_PLACES} decimal places (received ${String(value)})`,
      { fieldName, value }
    );
  }
  return value;
}

/** Rounds a derived unit cost (e.g. an average) to the supported precision. */
export function roundUnitCost(value: Decimal.Value, roundingMode: RoundingMode): number {
  const dec = new Decimal(value);
  if (!dec.isFinite()) {
    throw new DomainInvariantError('INVALID_UNIT_COST', `Calculated unit cost is not finite: ${String(value)}`);
  }
  return dec.toDecimalPlaces(MAX_UNIT_COST_DECIMAL_PLACES, toDecimalRoundingMode(roundingMode)).toNumber();
}
