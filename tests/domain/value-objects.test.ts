import { describe, expect, it } from 'vitest';
import { Money } from '../../src/domain/value-objects/Money.js';
import { Quantity } from '../../src/domain/value-objects/Quantity.js';
import { CostLayer } from '../../src/domain/value-objects/CostLayer.js';
import { ValuationPolicyConfig } from '../../src/domain/value-objects/ValuationPolicyConfig.js';
import { AuditEntry } from '../../src/domain/value-objects/AuditEntry.js';
import {
  CurrencyMismatchError,
  DomainInvariantError,
  InvalidTimestampError,
  InvalidUnitConversionError
} from '../../src/domain/errors.js';

describe('Domain Value Objects', () => {
  describe('Money', () => {
    it('stores integer minor units and enforces currency matching', () => {
      const a = Money.fromMinorUnits(1250, 'usd');
      const b = Money.fromMinorUnits(750, 'USD');

      expect(a.currency).toBe('USD');
      expect(a.add(b).minorUnits).toBe(2000);
      expect(a.subtract(b).minorUnits).toBe(500);

      const eur = Money.fromMinorUnits(100, 'EUR');
      expect(() => a.add(eur)).toThrow(CurrencyMismatchError);
    });

    it('rejects non-integer minor units', () => {
      expect(() => Money.fromMinorUnits(12.34, 'USD')).toThrow(DomainInvariantError);
      expect(() => Money.fromMinorUnits(Number.NaN, 'USD')).toThrow(DomainInvariantError);
    });

    it('distinguishes HALF_EVEN and HALF_UP rounding on exact midpoints', () => {
      const unit = Money.fromMinorUnits(5, 'USD');
      // 5 * 0.5 = 2.5 -> HALF_EVEN rounds to 2 (even), HALF_UP rounds to 3
      expect(unit.multiply('0.5', 'HALF_EVEN').minorUnits).toBe(2);
      expect(unit.multiply('0.5', 'HALF_UP').minorUnits).toBe(3);

      const unit2 = Money.fromMinorUnits(7, 'USD');
      // 7 * 0.5 = 3.5 -> both round to 4
      expect(unit2.multiply('0.5', 'HALF_EVEN').minorUnits).toBe(4);
      expect(unit2.multiply('0.5', 'HALF_UP').minorUnits).toBe(4);
    });
  });

  describe('Quantity', () => {
    it('normalizes quantities into base UoM with exact decimal arithmetic', () => {
      const boxes = Quantity.create('2.5', 'BOX', 'EA', '12');
      expect(boxes.baseValueString).toBe('30');
      expect(boxes.baseUnit).toBe('EA');

      const singles = Quantity.create(5, 'EA', 'EA', 1);
      const total = boxes.add(singles);
      expect(total.baseValueString).toBe('35');
      expect(total.subtract(Quantity.create(10, 'EA', 'EA', 1)).baseValueString).toBe('25');
    });

    it('rejects negative quantities or mismatched base units', () => {
      expect(() => Quantity.create(-1, 'EA', 'EA', 1)).toThrow(DomainInvariantError);
      const ea = Quantity.create(1, 'EA', 'EA', 1);
      const kg = Quantity.create(1, 'KG', 'G', 1000);
      expect(() => ea.add(kg)).toThrow(DomainInvariantError);
    });
  });

  describe('CostLayer', () => {
    it('validates UTC timestamps and explicit IANA timezones', () => {
      expect(() =>
        CostLayer.create({
          layerId: 'L-1',
          tenantId: 'tenant-1',
          sku: 'SKU-1',
          receivedAt: '2026-01-15T10:00:00+02:00',
          timezone: 'America/Denver',
          originalQuantity: '10',
          remainingQuantity: '10',
          baseUnit: 'EA',
          unitCostMinorUnits: 1000,
          remainingValueMinorUnits: 10000,
          currency: 'USD',
          metadata: {}
        })
      ).toThrow(InvalidTimestampError);

      expect(() =>
        CostLayer.create({
          layerId: 'L-2',
          tenantId: 'tenant-1',
          sku: 'SKU-1',
          receivedAt: '2026-01-15T10:00:00.000Z',
          timezone: 'Mars/Olympus',
          originalQuantity: '10',
          remainingQuantity: '10',
          baseUnit: 'EA',
          unitCostMinorUnits: 1000,
          remainingValueMinorUnits: 10000,
          currency: 'USD',
          metadata: {}
        })
      ).toThrow(InvalidTimestampError);
    });

    it('supports partial-layer splits and penny-exact full depletion', () => {
      // 3 units with total value 1000 minor units ($10.00) -> $3.3333... per unit
      const layer = CostLayer.create({
        layerId: 'L-3',
        tenantId: 'tenant-1',
        sku: 'SKU-1',
        receivedAt: '2026-01-15T10:00:00.000Z',
        timezone: 'UTC',
        originalQuantity: '3',
        remainingQuantity: '3',
        baseUnit: 'EA',
        unitCostMinorUnits: 333,
        remainingValueMinorUnits: 1000,
        currency: 'USD',
        metadata: { lotNumber: 'LOT-A' }
      });

      const first = layer.deplete(Quantity.create(1, 'EA', 'EA', 1), 'HALF_EVEN');
      expect(first.depletion.partialSplit).toBe(true);
      expect(first.depletion.totalCostMinorUnits).toBe(333);
      expect(first.remainingLayer.remainingQuantityString).toBe('2');
      expect(first.remainingLayer.remainingValueMinorUnits).toBe(667);

      // Depleting remaining 2 consumes exact remaining value (667) -> total 1000, zero penny drift
      const second = first.remainingLayer.deplete(Quantity.create(2, 'EA', 'EA', 1), 'HALF_EVEN');
      expect(second.depletion.partialSplit).toBe(false);
      expect(second.depletion.totalCostMinorUnits).toBe(667);
      expect(second.remainingLayer.isDepleted()).toBe(true);
      expect(second.remainingLayer.remainingValueMinorUnits).toBe(0);
    });
  });

  describe('ValuationPolicyConfig & AuditEntry', () => {
    it('resolves UoM conversions and throws InvalidUnitConversionError for unknown units', () => {
      const policy = ValuationPolicyConfig.create({
        policyId: 'pol-fifo',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN',
        uomConversions: {
          'SKU-1': {
            baseUnit: 'EA',
            conversions: { EA: 1, BOX: 12, CASE: 24 }
          }
        }
      });

      const qty = policy.normalizeQuantity('SKU-1', 2, 'CASE');
      expect(qty.baseValueString).toBe('48');
      expect(() => policy.normalizeQuantity('SKU-1', 1, 'PALLET')).toThrow(
        InvalidUnitConversionError
      );
    });

    it('creates immutable AuditEntry snapshots', () => {
      const entry = AuditEntry.create({
        sequence: 1,
        timestampUtc: '2026-01-15T10:00:00.000Z',
        timezone: 'America/New_York',
        eventId: 'evt-1',
        tenantId: 't-1',
        sku: 'SKU-1',
        action: 'LAYER_RECEIPT',
        layerId: 'L-1',
        message: 'Ingested receipt layer L-1'
      });

      expect(entry.toSnapshot().sequence).toBe(1);
      expect(entry.toSnapshot().timezone).toBe('America/New_York');
    });
  });
});
