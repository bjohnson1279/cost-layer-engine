export class DomainError extends Error {
  public readonly code: string;
  public readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class InsufficientStockError extends DomainError {
  constructor(
    tenantId: string,
    sku: string,
    requestedBase: string,
    availableBase: string,
    baseUnit: string,
    warehouseId?: string
  ) {
    super(
      'INSUFFICIENT_STOCK',
      `Insufficient stock for tenant "${tenantId}" SKU "${sku}"${warehouseId === undefined ? '' : ` in warehouse "${warehouseId}"`}: requested ${requestedBase} ${baseUnit}, available ${availableBase} ${baseUnit}`,
      {
        tenantId,
        sku,
        ...(warehouseId === undefined ? {} : { warehouseId }),
        requestedBase,
        availableBase,
        baseUnit
      }
    );
  }
}

export class CurrencyMismatchError extends DomainError {
  constructor(expected: string, actual: string) {
    super(
      'CURRENCY_MISMATCH',
      `Currency mismatch: expected "${expected}", received "${actual}"`,
      { expected, actual }
    );
  }
}

export class InvalidUnitConversionError extends DomainError {
  constructor(sku: string, unit: string, baseUnit: string) {
    super(
      'INVALID_UNIT_CONVERSION',
      `No unit conversion configured for SKU "${sku}" from "${unit}" to base unit "${baseUnit}"`,
      { sku, unit, baseUnit }
    );
  }
}

export class InvalidTimestampError extends DomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('INVALID_TIMESTAMP', message, details);
  }
}

export class DomainInvariantError extends DomainError {
  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(code, message, details);
  }
}
