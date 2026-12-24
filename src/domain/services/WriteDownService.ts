import { DomainInvariantError } from '../errors.js';
import type { AuditEntrySnapshot, ValuationLineItem, WriteDownMovementEvent } from '../types.js';
import { warehouseField } from '../utils/warehouse.js';
import { assertValidUnitCost } from '../value-objects/UnitCost.js';
import type { ValuationPolicyConfig } from '../value-objects/ValuationPolicyConfig.js';
import type { StockBucket } from './StockBucket.js';

export interface WriteDownContext {
  readonly policy: ValuationPolicyConfig;
  readonly occurredAtUtc: string;
  readonly timezone: string;
  /** The stock of the event's SKU in its warehouse, or undefined if there never was any. */
  readonly bucket: StockBucket | undefined;
  readonly recordAudit: (entry: Omit<AuditEntrySnapshot, 'sequence'>) => void;
}

/** Lowers stock on hand to its net realizable value when it is carried above it. */
export class WriteDownService {
  public apply(event: WriteDownMovementEvent, context: WriteDownContext): ValuationLineItem {
    const { policy, bucket, occurredAtUtc, timezone } = context;
    const unitValue = assertValidUnitCost(
      event.netRealizableUnitValueMinorUnits,
      `WRITE_DOWN "${event.eventId}" netRealizableUnitValueMinorUnits`
    );
    if (!bucket) {
      throw new DomainInvariantError(
        'WRITE_DOWN_STOCK_NOT_FOUND',
        `WRITE_DOWN "${event.eventId}" names tenant "${event.tenantId}" SKU "${event.sku}" ${event.warehouseId === undefined ? 'without a warehouse' : `in warehouse "${event.warehouseId}"`}, which has held no stock at that time`,
        { eventId: event.eventId, tenantId: event.tenantId, sku: event.sku, warehouseId: event.warehouseId ?? null }
      );
    }

    const layerId = event.layerId?.trim();
    if (layerId !== undefined && !bucket.book.has(layerId)) {
      throw new DomainInvariantError(
        'WRITE_DOWN_LAYER_NOT_ON_HAND',
        `WRITE_DOWN "${event.eventId}" names layer "${layerId}" of SKU "${event.sku}", which is not on hand there at that time`,
        { eventId: event.eventId, sku: event.sku, layerId }
      );
    }

    const { quantity, carryingValueMinorUnits, writeDownMinorUnits, layers } = bucket.book.writeDown(unitValue, layerId);

    context.recordAudit({
      timestampUtc: occurredAtUtc,
      timezone,
      eventId: event.eventId,
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(bucket.warehouseId),
      action: writeDownMinorUnits > 0 ? 'WRITE_DOWN_RECORDED' : 'WRITE_DOWN_NOT_NEEDED',
      layerId: layerId ?? null,
      message:
        writeDownMinorUnits > 0
          ? `Wrote ${quantity.toFixed()} ${bucket.baseUnit} down by ${writeDownMinorUnits} from ${carryingValueMinorUnits} ${policy.currency} (net realizable value ${unitValue} per ${bucket.baseUnit})`
          : `No write-down needed: ${quantity.toFixed()} ${bucket.baseUnit} carried at ${carryingValueMinorUnits} ${policy.currency} (net realizable value ${unitValue} per ${bucket.baseUnit})`,
      details: { reason: event.reason ?? null, layers }
    });

    return {
      eventId: event.eventId,
      eventType: 'WRITE_DOWN',
      tenantId: event.tenantId,
      sku: event.sku,
      ...warehouseField(bucket.warehouseId),
      occurredAtUtc,
      timezone,
      quantityBase: quantity.toFixed(),
      baseUnit: bucket.baseUnit,
      cogsMinorUnits: 0,
      receiptValueMinorUnits: 0,
      depletions: [],
      createdLayerId: null,
      writeDown: {
        reason: event.reason ?? null,
        netRealizableUnitValueMinorUnits: unitValue,
        carryingValueMinorUnits,
        writeDownMinorUnits,
        layers
      }
    };
  }
}
