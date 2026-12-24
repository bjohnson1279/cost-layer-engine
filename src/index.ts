import { CalculateValuationUseCase } from './application/CalculateValuationUseCase.js';
import type {
  ValuationDiffResult,
  ValuationInput,
  ValuationLedger
} from './domain/types.js';
import {
  listPolicyDescriptors,
  type PolicyDescriptor
} from './domain/services/PolicyRegistry.js';

const defaultUseCase = new CalculateValuationUseCase();

/**
 * Pure, stateless, deterministic cost-layer valuation calculation.
 */
export function calculateValuation(input: ValuationInput): ValuationLedger {
  return defaultUseCase.execute(input);
}

/**
 * Computes a deterministic diff between a baseline and revised valuation
 * (for retroactive movement edits or policy method changes).
 */
export function diffValuations(
  baseline: ValuationInput,
  revised: ValuationInput
): ValuationDiffResult {
  return defaultUseCase.diff(baseline, revised);
}

/**
 * Lists metadata for all registered data-driven valuation policies.
 */
export function listValuationPolicies(): readonly PolicyDescriptor[] {
  return listPolicyDescriptors();
}

// Application layer exports
export { CalculateValuationUseCase, type BatchValuationItemResult } from './application/CalculateValuationUseCase.js';
export {
  ValuationMethodSchema,
  RoundingModeSchema,
  ReturnRestockStrategySchema,
  FefoMissingExpiryBehaviorSchema,
  SkuUnitConfigSchema,
  ValuationPolicyConfigSchema,
  CostLayerMetadataSchema,
  CostLayerSnapshotSchema,
  ReceiptMovementEventSchema,
  IssueMovementEventSchema,
  ReturnMovementEventSchema,
  AdjustmentMovementEventSchema,
  KitComponentSpecSchema,
  KitBuildMovementEventSchema,
  TransferMovementEventSchema,
  LandedCostBasisSchema,
  LandedCostTargetSchema,
  LandedCostMovementEventSchema,
  WriteDownMovementEventSchema,
  MovementEventSchema,
  PeriodInputSchema,
  PeriodCloseSchema,
  CalculateValuationRequestSchema,
  BatchValuationRequestSchema,
  DiffValuationRequestSchema,
  type CalculateValuationRequest,
  type BatchValuationRequest,
  type DiffValuationRequest
} from './application/schemas.js';

// Domain services & value objects
export { ValuationEngine } from './domain/services/ValuationEngine.js';
export { LayerAllocator } from './domain/services/LayerAllocator.js';
export { KitValuationService } from './domain/services/KitValuationService.js';
export {
  POLICY_REGISTRY,
  getPolicyStrategy,
  listPolicyDescriptors,
  type PolicyDescriptor,
  type PolicyStrategy,
  type AllocationContext,
  type AllocationResult
} from './domain/services/PolicyRegistry.js';

export { Money } from './domain/value-objects/Money.js';
export { Quantity } from './domain/value-objects/Quantity.js';
export { CostLayer } from './domain/value-objects/CostLayer.js';
export { ValuationPolicyConfig } from './domain/value-objects/ValuationPolicyConfig.js';
export { AuditEntry } from './domain/value-objects/AuditEntry.js';

// Domain errors
export {
  DomainError,
  InsufficientStockError,
  CurrencyMismatchError,
  InvalidUnitConversionError,
  InvalidTimestampError,
  DomainInvariantError
} from './domain/errors.js';

// Domain types
export type {
  RoundingMode,
  ValuationMethod,
  ReturnRestockStrategy,
  FefoMissingExpiryBehavior,
  MoneyProps,
  MoneySnapshot,
  QuantitySnapshot,
  CostLayerMetadata,
  CostLayerSnapshot,
  SkuUnitConfig,
  ValuationPolicyConfigProps,
  ValuationPolicyConfigSnapshot,
  AuditEntrySnapshot,
  BaseMovementEvent,
  WarehouseMovementEvent,
  ReceiptMovementEvent,
  IssueMovementEvent,
  ReturnMovementEvent,
  AdjustmentMovementEvent,
  KitComponentSpec,
  KitBuildMovementEvent,
  TransferMovementEvent,
  LandedCostBasis,
  LandedCostTarget,
  LandedCostMovementEvent,
  WriteDownMovementEvent,
  MovementEvent,
  LayerDepletionRecord,
  KitComponentValuation,
  TransferValuation,
  LandedCostCapitalization,
  LandedCostValuation,
  LayerWriteDown,
  WriteDownValuation,
  ValuationLineItem,
  SkuEndingBalance,
  ValuationTotals,
  ValuationInput,
  ValuationLedger,
  PeriodInput,
  PeriodTotals,
  PeriodRollForward,
  PeriodBalance,
  PeriodClose,
  SkuValuationDiff,
  EventValuationDiff,
  ValuationDiffResult
} from './domain/types.js';
