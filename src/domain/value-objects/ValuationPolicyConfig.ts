import { DomainInvariantError, InvalidUnitConversionError } from '../errors.js';
import type {
  FefoMissingExpiryBehavior,
  ReturnRestockStrategy,
  RoundingMode,
  SkuUnitConfig,
  ValuationMethod,
  ValuationPolicyConfigProps,
  ValuationPolicyConfigSnapshot
} from '../types.js';
import { Quantity } from './Quantity.js';

const VALID_METHODS = new Set<ValuationMethod>(['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE']);
const VALID_ROUNDING = new Set<RoundingMode>(['HALF_EVEN', 'HALF_UP']);
const VALID_RETURN_STRATEGIES = new Set<ReturnRestockStrategy>(['RETURN_TO_LAYER', 'NEW_LAYER']);
const VALID_FEFO_MISSING = new Set<FefoMissingExpiryBehavior>(['LAST', 'FIRST', 'REJECT']);
const CURRENCY_REGEX = /^[A-Z]{3}$/;

export class ValuationPolicyConfig {
  public readonly policyId: string;
  public readonly method: ValuationMethod;
  public readonly currency: string;
  public readonly roundingMode: RoundingMode;
  public readonly returnRestockStrategy: ReturnRestockStrategy;
  public readonly allowNegativeInventory: boolean;
  public readonly fefoMissingExpiryBehavior: FefoMissingExpiryBehavior;
  public readonly defaultBaseUnit: string;
  public readonly uomConversions: Readonly<Record<string, SkuUnitConfig>>;

  private constructor(snapshot: ValuationPolicyConfigSnapshot) {
    this.policyId = snapshot.policyId;
    this.method = snapshot.method;
    this.currency = snapshot.currency;
    this.roundingMode = snapshot.roundingMode;
    this.returnRestockStrategy = snapshot.returnRestockStrategy;
    this.allowNegativeInventory = snapshot.allowNegativeInventory;
    this.fefoMissingExpiryBehavior = snapshot.fefoMissingExpiryBehavior;
    this.defaultBaseUnit = snapshot.defaultBaseUnit;
    this.uomConversions = snapshot.uomConversions;
    Object.freeze(this);
  }

  public static create(props: ValuationPolicyConfigProps): ValuationPolicyConfig {
    if (!props.policyId?.trim()) {
      throw new DomainInvariantError('INVALID_POLICY_ID', 'policyId must be a non-empty string');
    }
    if (!VALID_METHODS.has(props.method)) {
      throw new DomainInvariantError(
        'INVALID_VALUATION_METHOD',
        `Unsupported valuation method: "${String(props.method)}"`
      );
    }
    const currency = String(props.currency ?? '').trim().toUpperCase();
    if (!CURRENCY_REGEX.test(currency)) {
      throw new DomainInvariantError(
        'INVALID_CURRENCY',
        `Policy currency must be a 3-letter ISO-4217 code (received "${String(props.currency)}")`
      );
    }
    if (!VALID_ROUNDING.has(props.roundingMode)) {
      throw new DomainInvariantError(
        'INVALID_ROUNDING_MODE',
        `Unsupported rounding mode: "${String(props.roundingMode)}"`
      );
    }
    const returnRestockStrategy = props.returnRestockStrategy ?? 'RETURN_TO_LAYER';
    if (!VALID_RETURN_STRATEGIES.has(returnRestockStrategy)) {
      throw new DomainInvariantError(
        'INVALID_RETURN_STRATEGY',
        `Unsupported returnRestockStrategy: "${String(returnRestockStrategy)}"`
      );
    }
    const fefoMissingExpiryBehavior = props.fefoMissingExpiryBehavior ?? 'LAST';
    if (!VALID_FEFO_MISSING.has(fefoMissingExpiryBehavior)) {
      throw new DomainInvariantError(
        'INVALID_FEFO_BEHAVIOR',
        `Unsupported fefoMissingExpiryBehavior: "${String(fefoMissingExpiryBehavior)}"`
      );
    }

    const defaultBaseUnit = (props.defaultBaseUnit ?? 'EA').trim().toUpperCase();
    const normalizedUom: Record<string, SkuUnitConfig> = {};
    if (props.uomConversions) {
      for (const [sku, config] of Object.entries(props.uomConversions)) {
        const normalizedBase = config.baseUnit.trim().toUpperCase();
        const conversions: Record<string, number | string> = { [normalizedBase]: 1 };
        for (const [unit, factor] of Object.entries(config.conversions)) {
          conversions[unit.trim().toUpperCase()] = factor;
        }
        normalizedUom[sku] = Object.freeze({
          baseUnit: normalizedBase,
          conversions: Object.freeze(conversions)
        });
      }
    }

    return new ValuationPolicyConfig({
      policyId: props.policyId.trim(),
      method: props.method,
      currency,
      roundingMode: props.roundingMode,
      returnRestockStrategy,
      allowNegativeInventory: props.allowNegativeInventory ?? false,
      fefoMissingExpiryBehavior,
      defaultBaseUnit,
      uomConversions: Object.freeze(normalizedUom)
    });
  }

  public getBaseUnitForSku(sku: string): string {
    return this.uomConversions[sku]?.baseUnit ?? this.defaultBaseUnit;
  }

  public normalizeQuantity(sku: string, value: number | string, unit: string): Quantity {
    const normalizedUnit = unit.trim().toUpperCase();
    const skuConfig = this.uomConversions[sku];

    if (!skuConfig) {
      if (normalizedUnit === this.defaultBaseUnit) {
        return Quantity.create(value, normalizedUnit, this.defaultBaseUnit, 1);
      }
      // If no UoM table is configured for the SKU, allow identity unit if matching defaultBaseUnit,
      // otherwise treat the unit itself as base if defaultBaseUnit is not explicitly overridden?
      // No — strict UoM safety: if no conversion table is registered and unit !== defaultBaseUnit, throw.
      throw new InvalidUnitConversionError(sku, normalizedUnit, this.defaultBaseUnit);
    }

    const factor = skuConfig.conversions[normalizedUnit];
    if (factor === undefined) {
      throw new InvalidUnitConversionError(sku, normalizedUnit, skuConfig.baseUnit);
    }
    return Quantity.create(value, normalizedUnit, skuConfig.baseUnit, factor);
  }

  public toSnapshot(): ValuationPolicyConfigSnapshot {
    return {
      policyId: this.policyId,
      method: this.method,
      currency: this.currency,
      roundingMode: this.roundingMode,
      returnRestockStrategy: this.returnRestockStrategy,
      allowNegativeInventory: this.allowNegativeInventory,
      fefoMissingExpiryBehavior: this.fefoMissingExpiryBehavior,
      defaultBaseUnit: this.defaultBaseUnit,
      uomConversions: this.uomConversions
    };
  }
}
