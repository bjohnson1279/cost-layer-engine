import type { AuditEntrySnapshot } from '../types.js';
import { assertValidIanaTimezone, assertValidUtcTimestamp } from '../utils/timestamp.js';

export class AuditEntry {
  private readonly snapshot: AuditEntrySnapshot;

  private constructor(snapshot: AuditEntrySnapshot) {
    this.snapshot = Object.freeze({
      ...snapshot,
      details: snapshot.details ? Object.freeze({ ...snapshot.details }) : undefined
    });
    Object.freeze(this);
  }

  public static create(props: AuditEntrySnapshot): AuditEntry {
    const timestampUtc = assertValidUtcTimestamp(props.timestampUtc, 'timestampUtc');
    const timezone = assertValidIanaTimezone(props.timezone, 'timezone');
    return new AuditEntry({
      sequence: props.sequence,
      timestampUtc,
      timezone,
      eventId: props.eventId,
      tenantId: props.tenantId,
      sku: props.sku,
      ...(props.warehouseId === undefined ? {} : { warehouseId: props.warehouseId }),
      action: props.action,
      layerId: props.layerId,
      message: props.message,
      details: props.details
    });
  }

  public toSnapshot(): AuditEntrySnapshot {
    return this.snapshot;
  }
}
