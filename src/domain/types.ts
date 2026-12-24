export type RoundingMode = 'HALF_EVEN' | 'HALF_UP';

export type ValuationMethod = 'FIFO' | 'LIFO' | 'FEFO' | 'WEIGHTED_AVERAGE';

export type ReturnRestockStrategy = 'RETURN_TO_LAYER' | 'NEW_LAYER';

export type FefoMissingExpiryBehavior = 'LAST' | 'FIRST' | 'REJECT';

export interface MoneyProps {
  readonly minorUnits: number;
  readonly currency: string;
  readonly scale?: number;
}

export interface MoneySnapshot {
  readonly minorUnits: number;
  readonly currency: string;
  readonly scale: number;
}

export interface QuantitySnapshot {
  readonly value: string;
  readonly unit: string;
  readonly baseUnit: string;
  readonly baseValue: string;
  readonly toBaseFactor: string;
}

export interface CostLayerMetadata {
  readonly lotNumber?: string | null;
  readonly serialNumber?: string | null;
  readonly receiptReference?: string | null;
  readonly expiresAt?: string | null;
}

export interface CostLayerSnapshot {
  readonly layerId: string;
  readonly tenantId: string;
  readonly sku: string;
  /** Warehouse holding the stock. Omitted for stock not assigned to a warehouse. */
  readonly warehouseId?: string;
  readonly receivedAt: string;
  readonly timezone: string;
  readonly originalQuantity: string;
  readonly remainingQuantity: string;
  readonly baseUnit: string;
  readonly unitCostMinorUnits: number;
  readonly remainingValueMinorUnits: number;
  readonly currency: string;
  readonly metadata: CostLayerMetadata;
}

export interface SkuUnitConfig {
  readonly baseUnit: string;
  readonly conversions: Readonly<Record<string, number | string>>;
}

export interface ValuationPolicyConfigProps {
  readonly policyId: string;
  readonly method: ValuationMethod;
  readonly currency: string;
  readonly roundingMode: RoundingMode;
  readonly returnRestockStrategy?: ReturnRestockStrategy;
  readonly allowNegativeInventory?: boolean;
  readonly fefoMissingExpiryBehavior?: FefoMissingExpiryBehavior;
  readonly defaultBaseUnit?: string;
  readonly uomConversions?: Readonly<Record<string, SkuUnitConfig>>;
}

export interface ValuationPolicyConfigSnapshot {
  readonly policyId: string;
  readonly method: ValuationMethod;
  readonly currency: string;
  readonly roundingMode: RoundingMode;
  readonly returnRestockStrategy: ReturnRestockStrategy;
  readonly allowNegativeInventory: boolean;
  readonly fefoMissingExpiryBehavior: FefoMissingExpiryBehavior;
  readonly defaultBaseUnit: string;
  readonly uomConversions: Readonly<Record<string, SkuUnitConfig>>;
}

export interface AuditEntrySnapshot {
  readonly sequence: number;
  readonly timestampUtc: string;
  readonly timezone: string;
  readonly eventId: string | null;
  readonly tenantId: string | null;
  readonly sku: string | null;
  readonly warehouseId?: string;
  readonly action: string;
  readonly layerId: string | null;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface BaseMovementEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly sku: string;
  readonly occurredAt: string;
  readonly timezone: string;
  readonly referenceId?: string;
}

/** A movement that happens in one warehouse (or in unassigned stock when omitted). */
export interface WarehouseMovementEvent extends BaseMovementEvent {
  readonly warehouseId?: string;
}

export interface ReceiptMovementEvent extends WarehouseMovementEvent {
  readonly type: 'RECEIPT';
  readonly quantity: number | string;
  readonly unit: string;
  readonly unitCostMinorUnits: number;
  readonly totalCostMinorUnits?: number;
  readonly layerId?: string;
  readonly lotNumber?: string | null;
  readonly serialNumber?: string | null;
  readonly expiresAt?: string | null;
}

export interface IssueMovementEvent extends WarehouseMovementEvent {
  readonly type: 'ISSUE';
  readonly quantity: number | string;
  readonly unit: string;
}

export interface ReturnMovementEvent extends WarehouseMovementEvent {
  readonly type: 'RETURN';
  readonly quantity: number | string;
  readonly unit: string;
  readonly targetLayerId?: string;
  readonly unitCostMinorUnits?: number;
  readonly layerId?: string;
  readonly lotNumber?: string | null;
  readonly serialNumber?: string | null;
  readonly expiresAt?: string | null;
}

export interface AdjustmentMovementEvent extends WarehouseMovementEvent {
  readonly type: 'ADJUSTMENT';
  readonly quantityDelta: number | string;
  readonly unit: string;
  readonly unitCostMinorUnits?: number;
  readonly reason?: string;
  readonly layerId?: string;
  readonly lotNumber?: string | null;
  readonly expiresAt?: string | null;
}

export interface KitComponentSpec {
  readonly sku: string;
  readonly quantity: number | string;
  readonly unit: string;
}

export interface KitBuildMovementEvent extends WarehouseMovementEvent {
  readonly type: 'KIT_BUILD';
  readonly quantity: number | string;
  readonly unit: string;
  readonly components: readonly KitComponentSpec[];
  readonly assemblyOverheadMinorUnits?: number;
  readonly layerId?: string;
  readonly lotNumber?: string | null;
  readonly expiresAt?: string | null;
}

/**
 * Moves stock between warehouses at cost. The layers keep their id, received date, lot,
 * expiry and unit cost, so transferred stock keeps its place in FIFO/LIFO/FEFO order.
 */
export interface TransferMovementEvent extends BaseMovementEvent {
  readonly type: 'TRANSFER';
  /** Omit to move stock that is not assigned to a warehouse yet. */
  readonly fromWarehouseId?: string;
  readonly toWarehouseId: string;
  readonly quantity: number | string;
  readonly unit: string;
}

export type MovementEvent =
  | ReceiptMovementEvent
  | IssueMovementEvent
  | ReturnMovementEvent
  | AdjustmentMovementEvent
  | KitBuildMovementEvent
  | TransferMovementEvent;

export interface LayerDepletionRecord {
  readonly layerId: string;
  readonly quantityDepleted: string;
  readonly baseUnit: string;
  readonly unitCostMinorUnits: number;
  readonly totalCostMinorUnits: number;
  readonly remainingQuantityAfter: string;
  readonly partialSplit: boolean;
  readonly lotNumber?: string | null;
  readonly expiresAt?: string | null;
}

export interface KitComponentValuation {
  readonly componentSku: string;
  readonly quantityConsumed: string;
  readonly baseUnit: string;
  readonly totalCostMinorUnits: number;
  readonly depletions: readonly LayerDepletionRecord[];
}

export interface TransferValuation {
  readonly fromWarehouseId: string | null;
  readonly toWarehouseId: string;
  /** Cost moved between the warehouses. Not a receipt and not COGS. */
  readonly transferredValueMinorUnits: number;
}

export interface ValuationLineItem {
  readonly eventId: string;
  readonly eventType: MovementEvent['type'];
  readonly tenantId: string;
  readonly sku: string;
  /** For a TRANSFER this is the destination; its `depletions` come from `transfer.fromWarehouseId`. */
  readonly warehouseId?: string;
  readonly occurredAtUtc: string;
  readonly timezone: string;
  readonly quantityBase: string;
  readonly baseUnit: string;
  readonly cogsMinorUnits: number;
  readonly receiptValueMinorUnits: number;
  readonly depletions: readonly LayerDepletionRecord[];
  readonly createdLayerId: string | null;
  readonly kitComponents?: readonly KitComponentValuation[];
  readonly transfer?: TransferValuation;
}

/** One balance per (tenant, SKU, warehouse). */
export interface SkuEndingBalance {
  readonly tenantId: string;
  readonly sku: string;
  /** Warehouse holding the stock. Omitted for stock not assigned to a warehouse. */
  readonly warehouseId?: string;
  readonly baseUnit: string;
  readonly quantityOnHand: string;
  readonly totalValueMinorUnits: number;
  readonly weightedAverageUnitCostMinorUnits: number;
  readonly currency: string;
  readonly layers: readonly CostLayerSnapshot[];
}

export interface ValuationTotals {
  readonly totalReceiptsMinorUnits: number;
  readonly totalCogsMinorUnits: number;
  readonly totalReturnsMinorUnits: number;
  readonly totalAdjustmentsMinorUnits: number;
  readonly totalEndingValueMinorUnits: number;
  readonly currency: string;
}

export interface ValuationInput {
  readonly correlationId?: string;
  readonly policy: ValuationPolicyConfigProps;
  readonly openingLayers: readonly CostLayerSnapshot[];
  readonly events: readonly MovementEvent[];
}

export interface ValuationLedger {
  readonly statementId: string;
  readonly correlationId: string;
  readonly policy: ValuationPolicyConfigSnapshot;
  readonly currency: string;
  readonly lineItems: readonly ValuationLineItem[];
  readonly endingBalances: readonly SkuEndingBalance[];
  readonly totals: ValuationTotals;
  readonly auditTrail: readonly AuditEntrySnapshot[];
}

export interface SkuValuationDiff {
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
  readonly baselineCogsMinorUnits: number;
  readonly revisedCogsMinorUnits: number;
  readonly cogsDeltaMinorUnits: number;
  readonly baselineEndingQuantity: string;
  readonly revisedEndingQuantity: string;
  readonly endingQuantityDelta: string;
  readonly baselineEndingValueMinorUnits: number;
  readonly revisedEndingValueMinorUnits: number;
  readonly endingValueDeltaMinorUnits: number;
}

export interface EventValuationDiff {
  readonly eventId: string;
  readonly status: 'ADDED' | 'REMOVED' | 'MODIFIED' | 'UNCHANGED';
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
  readonly baselineCogsMinorUnits: number;
  readonly revisedCogsMinorUnits: number;
  readonly cogsDeltaMinorUnits: number;
}

export interface ValuationDiffResult {
  readonly diffId: string;
  readonly baselineStatementId: string;
  readonly revisedStatementId: string;
  readonly policyChanged: boolean;
  readonly baselineMethod: ValuationMethod;
  readonly revisedMethod: ValuationMethod;
  readonly currency: string;
  readonly cogsDeltaMinorUnits: number;
  readonly endingValueDeltaMinorUnits: number;
  readonly skuDiffs: readonly SkuValuationDiff[];
  readonly eventDiffs: readonly EventValuationDiff[];
  readonly auditTrail: readonly AuditEntrySnapshot[];
}
