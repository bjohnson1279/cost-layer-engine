import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { MAX_UNIT_COST_DECIMAL_PLACES } from '../domain/value-objects/UnitCost.js';

const utcTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/, 'Must be ISO-8601 UTC timestamp ending with Z');

const decimalInputSchema = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(?:\.\d+)?$/, 'Must be a valid finite decimal number')
]);

const hasUnitCostPrecision = (v: number): boolean =>
  new Decimal(v).decimalPlaces() <= MAX_UNIT_COST_DECIMAL_PLACES;
const unitCostPrecisionError = {
  message: `Must have at most ${MAX_UNIT_COST_DECIMAL_PLACES} decimal places`
};

// Unit costs may be fractional minor units (e.g. 0.3 cents), up to 6 decimal places.
const unitCostSchema = z
  .number()
  .finite()
  .nonnegative()
  .refine(hasUnitCostPrecision, unitCostPrecisionError);

const currencySchema = z
  .string()
  .trim()
  .length(3, 'Currency must be a 3-letter ISO-4217 code')
  .transform((val) => val.toUpperCase());

export const ValuationMethodSchema = z.enum(['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE']);

export const RoundingModeSchema = z.enum(['HALF_EVEN', 'HALF_UP']);

export const ReturnRestockStrategySchema = z.enum(['RETURN_TO_LAYER', 'NEW_LAYER']);

export const LandedCostBasisSchema = z.enum(['VALUE', 'QUANTITY', 'WEIGHT']);

export const FefoMissingExpiryBehaviorSchema = z.enum(['LAST', 'FIRST', 'REJECT']);

export const SkuUnitConfigSchema = z.object({
  baseUnit: z.string().trim().min(1),
  conversions: z.record(z.string().min(1), decimalInputSchema)
});

export const ValuationPolicyConfigSchema = z.object({
  policyId: z.string().trim().min(1),
  method: ValuationMethodSchema,
  currency: currencySchema,
  roundingMode: RoundingModeSchema,
  returnRestockStrategy: ReturnRestockStrategySchema.optional(),
  allowNegativeInventory: z.boolean().optional(),
  fefoMissingExpiryBehavior: FefoMissingExpiryBehaviorSchema.optional(),
  defaultBaseUnit: z.string().trim().min(1).optional(),
  uomConversions: z.record(z.string().min(1), SkuUnitConfigSchema).optional()
});

export const CostLayerMetadataSchema = z.object({
  lotNumber: z.string().nullable().optional(),
  serialNumber: z.string().nullable().optional(),
  receiptReference: z.string().nullable().optional(),
  expiresAt: utcTimestampSchema.nullable().optional()
});

const warehouseIdSchema = z.string().trim().min(1);

export const CostLayerSnapshotSchema = z.object({
  layerId: z.string().trim().min(1),
  tenantId: z.string().trim().min(1),
  sku: z.string().trim().min(1),
  warehouseId: warehouseIdSchema.optional(),
  receivedAt: utcTimestampSchema,
  timezone: z.string().trim().min(1),
  originalQuantity: z.string().min(1),
  remainingQuantity: z.string().min(1),
  baseUnit: z.string().trim().min(1),
  unitCostMinorUnits: unitCostSchema,
  landedUnitCostMinorUnits: z.number().finite().refine(hasUnitCostPrecision, unitCostPrecisionError).optional(),
  writeDownUnitCostMinorUnits: unitCostSchema.optional(),
  remainingValueMinorUnits: z.number().int().nonnegative(),
  currency: currencySchema,
  metadata: CostLayerMetadataSchema.default({})
});

const BaseMovementEventSchema = z.object({
  eventId: z.string().trim().min(1),
  tenantId: z.string().trim().min(1),
  sku: z.string().trim().min(1),
  occurredAt: utcTimestampSchema,
  timezone: z.string().trim().min(1),
  referenceId: z.string().optional()
});

const WarehouseMovementEventSchema = BaseMovementEventSchema.extend({
  warehouseId: warehouseIdSchema.optional()
});

export const ReceiptMovementEventSchema = WarehouseMovementEventSchema.extend({
  type: z.literal('RECEIPT'),
  quantity: decimalInputSchema,
  unit: z.string().trim().min(1),
  unitCostMinorUnits: unitCostSchema,
  totalCostMinorUnits: z.number().int().nonnegative().optional(),
  layerId: z.string().trim().min(1).optional(),
  lotNumber: z.string().nullable().optional(),
  serialNumber: z.string().nullable().optional(),
  expiresAt: utcTimestampSchema.nullable().optional()
});

export const IssueMovementEventSchema = WarehouseMovementEventSchema.extend({
  type: z.literal('ISSUE'),
  quantity: decimalInputSchema,
  unit: z.string().trim().min(1)
});

export const ReturnMovementEventSchema = WarehouseMovementEventSchema.extend({
  type: z.literal('RETURN'),
  quantity: decimalInputSchema,
  unit: z.string().trim().min(1),
  targetLayerId: z.string().trim().min(1).optional(),
  unitCostMinorUnits: unitCostSchema.optional(),
  layerId: z.string().trim().min(1).optional(),
  lotNumber: z.string().nullable().optional(),
  serialNumber: z.string().nullable().optional(),
  expiresAt: utcTimestampSchema.nullable().optional()
});

export const AdjustmentMovementEventSchema = WarehouseMovementEventSchema.extend({
  type: z.literal('ADJUSTMENT'),
  quantityDelta: decimalInputSchema,
  unit: z.string().trim().min(1),
  unitCostMinorUnits: unitCostSchema.optional(),
  reason: z.string().optional(),
  layerId: z.string().trim().min(1).optional(),
  lotNumber: z.string().nullable().optional(),
  expiresAt: utcTimestampSchema.nullable().optional()
});

export const KitComponentSpecSchema = z.object({
  sku: z.string().trim().min(1),
  quantity: decimalInputSchema,
  unit: z.string().trim().min(1)
});

export const KitBuildMovementEventSchema = WarehouseMovementEventSchema.extend({
  type: z.literal('KIT_BUILD'),
  quantity: decimalInputSchema,
  unit: z.string().trim().min(1),
  components: z.array(KitComponentSpecSchema).min(1),
  assemblyOverheadMinorUnits: z.number().int().nonnegative().optional(),
  layerId: z.string().trim().min(1).optional(),
  lotNumber: z.string().nullable().optional(),
  expiresAt: utcTimestampSchema.nullable().optional()
});

// Strict, so a stray warehouseId (instead of from/toWarehouseId) is an error rather than ignored.
export const TransferMovementEventSchema = BaseMovementEventSchema.extend({
  type: z.literal('TRANSFER'),
  fromWarehouseId: warehouseIdSchema.optional(),
  toWarehouseId: warehouseIdSchema,
  quantity: decimalInputSchema,
  unit: z.string().trim().min(1)
}).strict();

// Strict, so a target that mixes eventId with sku/layerId is an error rather than half ignored.
export const LandedCostTargetSchema = z.union([
  z.object({ eventId: z.string().trim().min(1), weight: decimalInputSchema.optional() }).strict(),
  z
    .object({
      sku: z.string().trim().min(1),
      layerId: z.string().trim().min(1),
      weight: decimalInputSchema.optional()
    })
    .strict()
]);

// Strict, so a stray sku or warehouseId (instead of targets) is an error rather than ignored.
export const LandedCostMovementEventSchema = BaseMovementEventSchema.omit({ sku: true })
  .extend({
    type: z.literal('LANDED_COST'),
    amountMinorUnits: z
      .number()
      .int()
      .refine((v) => v !== 0, { message: 'Must not be zero' }),
    chargeType: z.string().trim().min(1).optional(),
    allocateBy: LandedCostBasisSchema.optional(),
    targets: z.array(LandedCostTargetSchema).min(1)
  })
  .strict();

// Strict, so a stray quantity (all stock on hand is tested) is an error rather than ignored.
export const WriteDownMovementEventSchema = WarehouseMovementEventSchema.extend({
  type: z.literal('WRITE_DOWN'),
  netRealizableUnitValueMinorUnits: unitCostSchema,
  layerId: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1).optional()
}).strict();

export const MovementEventSchema = z.discriminatedUnion('type', [
  ReceiptMovementEventSchema,
  IssueMovementEventSchema,
  ReturnMovementEventSchema,
  AdjustmentMovementEventSchema,
  KitBuildMovementEventSchema,
  TransferMovementEventSchema,
  LandedCostMovementEventSchema,
  WriteDownMovementEventSchema
]);

export const PeriodInputSchema = z
  .object({
    periodId: z.string().trim().min(1),
    closesAt: utcTimestampSchema,
    keepSoldOutLayersSince: utcTimestampSchema.optional()
  })
  .strict();

const PeriodTotalsSchema = z
  .object({
    openingValueMinorUnits: z.number().int(),
    receiptsMinorUnits: z.number().int(),
    returnsMinorUnits: z.number().int(),
    adjustmentsMinorUnits: z.number().int(),
    cogsMinorUnits: z.number().int(),
    writeDownsMinorUnits: z.number().int(),
    endingValueMinorUnits: z.number().int()
  })
  .strict();

// The engine checks the content against closeId, so this only has to establish the shape.
export const PeriodCloseSchema = z
  .object({
    version: z.literal(1),
    closeId: z.string().min(1),
    periodId: z.string().min(1),
    opensAt: utcTimestampSchema.nullable(),
    closesAt: utcTimestampSchema,
    previousCloseId: z.string().nullable(),
    method: ValuationMethodSchema,
    currency: currencySchema,
    rollForward: z.array(
      PeriodTotalsSchema.extend({
        tenantId: z.string().min(1),
        sku: z.string().min(1),
        warehouseId: warehouseIdSchema.optional(),
        baseUnit: z.string().min(1),
        openingQuantity: z.string().min(1),
        transfersInMinorUnits: z.number().int(),
        transfersOutMinorUnits: z.number().int(),
        kitComponentsInMinorUnits: z.number().int(),
        kitComponentsOutMinorUnits: z.number().int(),
        endingQuantity: z.string().min(1)
      }).strict()
    ),
    totals: PeriodTotalsSchema,
    balances: z.array(
      z
        .object({
          tenantId: z.string().min(1),
          sku: z.string().min(1),
          warehouseId: warehouseIdSchema.optional(),
          baseUnit: z.string().min(1),
          layers: z.array(CostLayerSnapshotSchema),
          soldOutLayers: z.array(CostLayerSnapshotSchema),
          negativeBalance: z.object({ quantity: z.string().min(1), valueMinorUnits: z.number().int() }).strict().nullable(),
          lastIssuedUnitCostMinorUnits: z.number().finite().nullable(),
          lastInflowUnitCostMinorUnits: z.number().finite().nullable()
        })
        .strict()
    ),
    layerOrigins: z.array(CostLayerSnapshotSchema)
  })
  .strict();

export const CalculateValuationRequestSchema = z.object({
  correlationId: z.string().trim().min(1).optional(),
  policy: ValuationPolicyConfigSchema,
  openingLayers: z.array(CostLayerSnapshotSchema).default([]),
  events: z.array(MovementEventSchema),
  previousClose: PeriodCloseSchema.optional(),
  period: PeriodInputSchema.optional()
});

export const BatchValuationRequestSchema = z.object({
  requests: z.array(CalculateValuationRequestSchema).min(1).max(100)
});

export const DiffValuationRequestSchema = z.object({
  baseline: CalculateValuationRequestSchema,
  revised: CalculateValuationRequestSchema
});

export type CalculateValuationRequest = z.infer<typeof CalculateValuationRequestSchema>;
export type BatchValuationRequest = z.infer<typeof BatchValuationRequestSchema>;
export type DiffValuationRequest = z.infer<typeof DiffValuationRequestSchema>;
