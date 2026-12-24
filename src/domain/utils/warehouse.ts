import { DomainInvariantError } from '../errors.js';

/** Trims a warehouse id; omitted means "not assigned to a warehouse" (null). Blank ids are rejected. */
export function normalizeWarehouseId(
  warehouseId: string | null | undefined,
  fieldName = 'warehouseId'
): string | null {
  if (warehouseId === undefined || warehouseId === null) return null;
  const trimmed = typeof warehouseId === 'string' ? warehouseId.trim() : '';
  if (!trimmed) {
    throw new DomainInvariantError(
      'INVALID_WAREHOUSE_ID',
      `${fieldName} must be a non-empty string when given`,
      { fieldName }
    );
  }
  return trimmed;
}

/** Output fragment that leaves `warehouseId` out entirely for unassigned stock. */
export function warehouseField(warehouseId: string | null): { readonly warehouseId?: string } {
  return warehouseId === null ? {} : { warehouseId };
}

/** Orders warehouse ids, with unassigned stock first. */
export function compareWarehouseIds(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a.localeCompare(b);
}
