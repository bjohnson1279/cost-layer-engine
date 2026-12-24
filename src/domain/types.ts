export type RoundingMode = 'HALF_EVEN' | 'HALF_UP';

export type ValuationMethod = 'FIFO' | 'LIFO' | 'FEFO' | 'WEIGHTED_AVERAGE';

export type ReturnRestockStrategy = 'RETURN_TO_LAYER' | 'NEW_LAYER';

/** How a landed cost charge is split across its targets. */
export type LandedCostBasis = 'VALUE' | 'QUANTITY' | 'WEIGHT';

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
  /** Purchase cost per unit, without landed cost. */
  readonly unitCostMinorUnits: number;
  /** Freight, duty and other charges per unit, on top of `unitCostMinorUnits`. Omitted when zero. */
  readonly landedUnitCostMinorUnits?: number;
  /** Cost per unit already written off by WRITE_DOWN movements. Omitted when zero. */
  readonly writeDownUnitCostMinorUnits?: number;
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

/** Stock that a landed cost charge applies to. `weight` is required when allocating by WEIGHT. */
export type LandedCostTarget =
  /** Everything an earlier RECEIPT brought in, or an earlier TRANSFER moved. */
  | { readonly eventId: string; readonly weight?: number | string }
  /** A whole layer, e.g. an opening layer whose receipt is not in `events`. */
  | { readonly sku: string; readonly layerId: string; readonly weight?: number | string };

/**
 * Adds a charge such as freight or duty to stock already received or transferred. It may span
 * SKUs, so it has no `sku` of its own. Units still on hand take their share into inventory;
 * the share of units already gone is expensed to COGS.
 */
export interface LandedCostMovementEvent extends Omit<BaseMovementEvent, 'sku'> {
  readonly type: 'LANDED_COST';
  /** Total charge. Negative for a credit or a downward correction. */
  readonly amountMinorUnits: number;
  /** Free-text label, e.g. "FREIGHT" or "DUTY". */
  readonly chargeType?: string;
  /** Defaults to VALUE (purchase cost). */
  readonly allocateBy?: LandedCostBasis;
  readonly targets: readonly LandedCostTarget[];
}

/**
 * Lowers stock on hand in one warehouse to its net realizable value (selling price less the
 * cost to complete and sell). Stock already carried at or below that value is left alone, so
 * a write-down never raises a cost and can be repeated safely.
 */
export interface WriteDownMovementEvent extends WarehouseMovementEvent {
  readonly type: 'WRITE_DOWN';
  /** Net realizable value of one base unit. May be fractional, like a unit cost. */
  readonly netRealizableUnitValueMinorUnits: number;
  /** Limits the write-down to one layer, e.g. a damaged lot. */
  readonly layerId?: string;
  readonly reason?: string;
}

export type MovementEvent =
  | ReceiptMovementEvent
  | IssueMovementEvent
  | ReturnMovementEvent
  | AdjustmentMovementEvent
  | KitBuildMovementEvent
  | TransferMovementEvent
  | LandedCostMovementEvent
  | WriteDownMovementEvent;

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

export interface LandedCostCapitalization {
  /** Null for stock not assigned to a warehouse. */
  readonly warehouseId: string | null;
  readonly quantity: string;
  readonly valueMinorUnits: number;
}

export interface LandedCostValuation {
  readonly chargeType: string | null;
  /** The targeted RECEIPT or TRANSFER, or null when the layer was targeted by id. */
  readonly targetEventId: string | null;
  readonly layerId: string;
  /** Value added to covered units still on hand, by the warehouse that holds them now. */
  readonly capitalized: readonly LandedCostCapitalization[];
  /** Covered units no longer on hand, and their share of the charge (also in `cogsMinorUnits`). */
  readonly expensedQuantity: string;
  readonly expensedMinorUnits: number;
}

export interface LayerWriteDown {
  readonly layerId: string;
  readonly quantity: string;
  readonly writeDownMinorUnits: number;
}

export interface WriteDownValuation {
  readonly reason: string | null;
  readonly netRealizableUnitValueMinorUnits: number;
  /** Value of the stock tested, before the write-down. */
  readonly carryingValueMinorUnits: number;
  /** Value removed from inventory. Not COGS; zero when no write-down was needed. */
  readonly writeDownMinorUnits: number;
  /** The layers that lost value. Under WEIGHTED_AVERAGE a pool loss is spread by quantity. */
  readonly layers: readonly LayerWriteDown[];
}

/** One per event, except LANDED_COST, which has one per layer it covers (all with its eventId). */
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
  readonly landedCost?: LandedCostValuation;
  readonly writeDown?: WriteDownValuation;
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
  /** Losses from WRITE_DOWN movements, not included in COGS. Omitted when there are none. */
  readonly totalWriteDownsMinorUnits?: number;
  readonly totalEndingValueMinorUnits: number;
  readonly currency: string;
}

export interface ValuationInput {
  readonly correlationId?: string;
  readonly policy: ValuationPolicyConfigProps;
  readonly openingLayers: readonly CostLayerSnapshot[];
  readonly events: readonly MovementEvent[];
  /** The close of the period before this one, used instead of `openingLayers`. */
  readonly previousClose?: PeriodClose;
  /** Set to close the period; the ledger then carries a `periodClose`. */
  readonly period?: PeriodInput;
}

export interface PeriodInput {
  readonly periodId: string;
  /** First instant after the period (UTC). A movement at this instant belongs to the next period. */
  readonly closesAt: string;
  /**
   * Leaves sold-out layers received before this instant out of the close, to keep it small.
   * They can then no longer be the target of a return or a landed cost. Kept in full by default.
   */
  readonly keepSoldOutLayersSince?: string;
}

/** Value flows of a period. Opening + receipts + returns + adjustments = COGS + write-downs + ending. */
export interface PeriodTotals {
  readonly openingValueMinorUnits: number;
  readonly receiptsMinorUnits: number;
  readonly returnsMinorUnits: number;
  readonly adjustmentsMinorUnits: number;
  readonly cogsMinorUnits: number;
  readonly writeDownsMinorUnits: number;
  readonly endingValueMinorUnits: number;
}

/** The flows of one (tenant, SKU, warehouse), including value moved to or from other rows. */
export interface PeriodRollForward extends PeriodTotals {
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
  readonly baseUnit: string;
  readonly openingQuantity: string;
  readonly transfersInMinorUnits: number;
  readonly transfersOutMinorUnits: number;
  /** Component cost that came into this SKU when it was built as a kit. */
  readonly kitComponentsInMinorUnits: number;
  /** Cost that left this SKU as a component of kits. */
  readonly kitComponentsOutMinorUnits: number;
  readonly endingQuantity: string;
}

/** Everything the next period needs to know about one (tenant, SKU, warehouse). */
export interface PeriodBalance {
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
  readonly baseUnit: string;
  readonly layers: readonly CostLayerSnapshot[];
  /** Layers with nothing left, kept so that later returns and landed cost can target them. */
  readonly soldOutLayers: readonly CostLayerSnapshot[];
  readonly negativeBalance: { readonly quantity: string; readonly valueMinorUnits: number } | null;
  /** Prices returns without a target layer. */
  readonly lastIssuedUnitCostMinorUnits: number | null;
  readonly lastInflowUnitCostMinorUnits: number | null;
}

/** The result of closing a period. Pass it back unchanged as `previousClose` to open the next one. */
export interface PeriodClose {
  readonly version: 1;
  /** SHA-256 of the rest of the close. It detects changes; it is not a signature. */
  readonly closeId: string;
  readonly periodId: string;
  /** End of the previous period, or null for the first close. */
  readonly opensAt: string | null;
  readonly closesAt: string;
  readonly previousCloseId: string | null;
  readonly method: ValuationMethod;
  readonly currency: string;
  readonly rollForward: readonly PeriodRollForward[];
  readonly totals: PeriodTotals;
  readonly balances: readonly PeriodBalance[];
  /** Original receipts of layers split across warehouses, where `balances` alone cannot tell. */
  readonly layerOrigins: readonly CostLayerSnapshot[];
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
  /** Present when the input has a `period`. */
  readonly periodClose?: PeriodClose;
}

export interface SkuValuationDiff {
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
  readonly baselineCogsMinorUnits: number;
  readonly revisedCogsMinorUnits: number;
  readonly cogsDeltaMinorUnits: number;
  /** Omitted when neither side has a write-down for this SKU. */
  readonly writeDownDeltaMinorUnits?: number;
  readonly baselineEndingQuantity: string;
  readonly revisedEndingQuantity: string;
  readonly endingQuantityDelta: string;
  readonly baselineEndingValueMinorUnits: number;
  readonly revisedEndingValueMinorUnits: number;
  readonly endingValueDeltaMinorUnits: number;
}

/** One per event, except LANDED_COST, which has one per layer it covers. */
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
  /** Omitted when neither side has write-downs. */
  readonly writeDownDeltaMinorUnits?: number;
  readonly endingValueDeltaMinorUnits: number;
  readonly skuDiffs: readonly SkuValuationDiff[];
  readonly eventDiffs: readonly EventValuationDiff[];
  readonly auditTrail: readonly AuditEntrySnapshot[];
}
