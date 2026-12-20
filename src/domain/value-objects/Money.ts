import { Decimal } from 'decimal.js';
import { CurrencyMismatchError, DomainInvariantError } from '../errors.js';
import type { MoneyProps, MoneySnapshot, RoundingMode } from '../types.js';

const CURRENCY_REGEX = /^[A-Z]{3}$/;

export function toDecimalRoundingMode(mode: RoundingMode): Decimal.Rounding {
  return mode === 'HALF_EVEN' ? Decimal.ROUND_HALF_EVEN : Decimal.ROUND_HALF_UP;
}

export class Money {
  public readonly minorUnits: number;
  public readonly currency: string;
  public readonly scale: number;

  private constructor(minorUnits: number, currency: string, scale: number) {
    this.minorUnits = minorUnits;
    this.currency = currency;
    this.scale = scale;
    Object.freeze(this);
  }

  public static create(props: MoneyProps): Money {
    if (!Number.isSafeInteger(props.minorUnits)) {
      throw new DomainInvariantError(
        'INVALID_MONEY_MINOR_UNITS',
        `Money minorUnits must be a safe integer (received ${String(props.minorUnits)})`,
        { minorUnits: props.minorUnits }
      );
    }
    const normalizedCurrency = String(props.currency ?? '').trim().toUpperCase();
    if (!CURRENCY_REGEX.test(normalizedCurrency)) {
      throw new DomainInvariantError(
        'INVALID_CURRENCY',
        `Currency must be a 3-letter ISO-4217 code (received "${String(props.currency)}")`,
        { currency: props.currency }
      );
    }
    const scale = props.scale ?? 2;
    if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
      throw new DomainInvariantError(
        'INVALID_MONEY_SCALE',
        `Money scale must be an integer between 0 and 6 (received ${String(scale)})`,
        { scale }
      );
    }
    return new Money(props.minorUnits, normalizedCurrency, scale);
  }

  public static fromMinorUnits(minorUnits: number, currency: string, scale = 2): Money {
    return Money.create({ minorUnits, currency, scale });
  }

  public static zero(currency: string, scale = 2): Money {
    return Money.create({ minorUnits: 0, currency, scale });
  }

  public static roundDecimalToMinorUnits(
    amount: Decimal.Value,
    roundingMode: RoundingMode
  ): number {
    const dec = new Decimal(amount);
    if (!dec.isFinite()) {
      throw new DomainInvariantError(
        'INVALID_MONEY_CALCULATION',
        `Calculated money amount is not finite: ${String(amount)}`
      );
    }
    const rounded = dec.toDecimalPlaces(0, toDecimalRoundingMode(roundingMode));
    const num = rounded.toNumber();
    if (!Number.isSafeInteger(num)) {
      throw new DomainInvariantError(
        'MONEY_OVERFLOW',
        `Calculated minorUnits exceeds safe integer bounds: ${rounded.toFixed(0)}`
      );
    }
    return num;
  }

  public add(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.create({
      minorUnits: this.minorUnits + other.minorUnits,
      currency: this.currency,
      scale: this.scale
    });
  }

  public subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.create({
      minorUnits: this.minorUnits - other.minorUnits,
      currency: this.currency,
      scale: this.scale
    });
  }

  public multiply(factor: Decimal.Value, roundingMode: RoundingMode): Money {
    const product = new Decimal(this.minorUnits).mul(new Decimal(factor));
    const rounded = Money.roundDecimalToMinorUnits(product, roundingMode);
    return Money.create({
      minorUnits: rounded,
      currency: this.currency,
      scale: this.scale
    });
  }

  public divide(divisor: Decimal.Value, roundingMode: RoundingMode): Money {
    const div = new Decimal(divisor);
    if (div.isZero()) {
      throw new DomainInvariantError('DIVISION_BY_ZERO', 'Cannot divide Money by zero');
    }
    const quotient = new Decimal(this.minorUnits).div(div);
    const rounded = Money.roundDecimalToMinorUnits(quotient, roundingMode);
    return Money.create({
      minorUnits: rounded,
      currency: this.currency,
      scale: this.scale
    });
  }

  public isZero(): boolean {
    return this.minorUnits === 0;
  }

  public isNegative(): boolean {
    return this.minorUnits < 0;
  }

  public equals(other: Money): boolean {
    return (
      this.minorUnits === other.minorUnits &&
      this.currency === other.currency &&
      this.scale === other.scale
    );
  }

  public toMajorDecimal(): string {
    const factor = new Decimal(10).pow(this.scale);
    return new Decimal(this.minorUnits).div(factor).toFixed(this.scale);
  }

  public toSnapshot(): MoneySnapshot {
    return {
      minorUnits: this.minorUnits,
      currency: this.currency,
      scale: this.scale
    };
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }
}
