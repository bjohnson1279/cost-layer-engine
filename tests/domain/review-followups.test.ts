import { describe, expect, it } from 'vitest';
import { calculateValuation } from '../../src/index.js';
import { CalculateValuationRequestSchema } from '../../src/application/schemas.js';
import type { MovementEvent, ValuationMethod, ValuationPolicyConfigProps } from '../../src/domain/types.js';

const METHODS: readonly ValuationMethod[] = ['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE'];
const policy = (method: ValuationMethod = 'FIFO', extra: Partial<ValuationPolicyConfigProps> = {}): ValuationPolicyConfigProps => ({
  policyId: 'p', method, currency: 'USD', roundingMode: 'HALF_EVEN', ...extra
});
const base = { tenantId: 't1', sku: 'A', timezone: 'UTC' } as const;

function receipt(eventId: string, day: number, quantity: number | string, unitCostMinorUnits: number, extra: Record<string, unknown> = {}): MovementEvent {
  return { ...base, eventId, type: 'RECEIPT', occurredAt: `2026-01-0${day}T00:00:00.000Z`, quantity, unit: 'EA', unitCostMinorUnits, ...extra } as MovementEvent;
}
function issue(eventId: string, day: number, quantity: number | string): MovementEvent {
  return { ...base, eventId, type: 'ISSUE', occurredAt: `2026-01-0${day}T12:00:00.000Z`, quantity, unit: 'EA' };
}
function adjust(eventId: string, day: number, quantityDelta: number, unitCostMinorUnits?: number): MovementEvent {
  return {
    ...base, eventId, type: 'ADJUSTMENT', occurredAt: `2026-01-0${day}T18:00:00.000Z`, quantityDelta, unit: 'EA',
    ...(unitCostMinorUnits !== undefined ? { unitCostMinorUnits } : {})
  };
}

describe('receipt total reconciliation', () => {
  it('rejects a total that does not match unit cost x quantity', () => {
    expect(() =>
      calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 10, 100, { totalCostMinorUnits: 5 })] })
    ).toThrowError(expect.objectContaining({ code: 'RECEIPT_COST_MISMATCH' }));
  });

  it('accepts a total whose per-unit cost rounds to the given unit cost', () => {
    // 3 units for $1.00: 33.33 per unit, quoted as 33
    const ledger = calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 3, 33, { totalCostMinorUnits: 100 })] });
    expect(ledger.totals.totalReceiptsMinorUnits).toBe(100);
  });

  it('uses the precision of the unit cost as the tolerance', () => {
    // 3 units for $1.00 quoted as 33.3333 is fine; quoted as 33.4 is not
    expect(
      calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 3, 33.3333, { totalCostMinorUnits: 100 })] })
        .totals.totalReceiptsMinorUnits
    ).toBe(100);
    expect(() =>
      calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 3, 33.4, { totalCostMinorUnits: 100 })] })
    ).toThrowError(expect.objectContaining({ code: 'RECEIPT_COST_MISMATCH' }));
  });
});

describe('positive adjustments without a cost', () => {
  it('is rejected when the SKU has no cost history', () => {
    expect(() =>
      calculateValuation({ policy: policy(), openingLayers: [], events: [adjust('a', 1, 5)] })
    ).toThrowError(expect.objectContaining({ code: 'MISSING_ADJUSTMENT_UNIT_COST' }));
  });

  it('falls back to the last received cost when nothing has been issued yet', () => {
    const ledger = calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 2, 120), adjust('a', 1, 3)] });
    expect(ledger.lineItems[1]!.receiptValueMinorUnits).toBe(360);
  });

  it('still allows an explicit zero cost', () => {
    const ledger = calculateValuation({ policy: policy(), openingLayers: [], events: [adjust('a', 1, 5, 0)] });
    expect(ledger.endingBalances[0]!.quantityOnHand).toBe('5');
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(0);
  });
});

describe('sub-cent unit costs', () => {
  for (const method of METHODS) {
    it(`values 1,000 screws at 0.3 cents each and conserves every cent [${method}]`, () => {
      const ledger = calculateValuation({
        policy: policy(method),
        openingLayers: [],
        events: [receipt('r1', 1, 1000, 0.3), receipt('r2', 2, 500, 0.35), issue('i1', 2, 7), issue('i2', 3, 1493)]
      });
      expect(ledger.lineItems[0]!.receiptValueMinorUnits).toBe(300);
      expect(ledger.lineItems[1]!.receiptValueMinorUnits).toBe(175);
      expect(ledger.totals.totalCogsMinorUnits).toBe(475);
      expect(ledger.totals.totalEndingValueMinorUnits).toBe(0);
    });
  }

  it('keeps the fractional unit cost on layers and depletions', () => {
    const ledger = calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 1000, 0.3), issue('i', 2, 10)] });
    expect(ledger.lineItems[1]!.depletions[0]!.unitCostMinorUnits).toBe(0.3);
    expect(ledger.lineItems[1]!.cogsMinorUnits).toBe(3);
    expect(ledger.endingBalances[0]!.layers[0]!.unitCostMinorUnits).toBe(0.3);
    expect(ledger.endingBalances[0]!.weightedAverageUnitCostMinorUnits).toBe(0.3);
  });

  it('reports a fractional weighted-average unit cost', () => {
    const ledger = calculateValuation({
      policy: policy('WEIGHTED_AVERAGE'),
      openingLayers: [],
      events: [receipt('r1', 1, 3, 100), receipt('r2', 2, 3, 101), issue('i', 3, 1)]
    });
    expect(ledger.lineItems[2]!.depletions[0]!.unitCostMinorUnits).toBe(100.5);
  });

  it('rejects unit costs with more than 6 decimal places', () => {
    expect(() =>
      calculateValuation({ policy: policy(), openingLayers: [], events: [receipt('r', 1, 1, 0.1234567)] })
    ).toThrowError(expect.objectContaining({ code: 'INVALID_UNIT_COST' }));
  });

  it('accepts fractional unit costs in the HTTP/MCP request schema', () => {
    const parsed = CalculateValuationRequestSchema.safeParse({
      policy: policy(),
      openingLayers: [],
      events: [receipt('r', 1, 1000, 0.3)]
    });
    expect(parsed.success).toBe(true);
    const tooPrecise = CalculateValuationRequestSchema.safeParse({
      policy: policy(),
      openingLayers: [],
      events: [receipt('r', 1, 1000, 0.1234567)]
    });
    expect(tooPrecise.success).toBe(false);
  });
});

describe('issues against many open layers', () => {
  for (const method of METHODS) {
    it(`processes 40,000 events with ~20,000 open layers quickly [${method}]`, () => {
      const events: MovementEvent[] = [];
      const start = Date.UTC(2026, 0, 1);
      for (let i = 0; i < 20000; i++) {
        const t = start + i * 60000;
        events.push({
          ...base, eventId: `r${i}`, type: 'RECEIPT', occurredAt: new Date(t).toISOString(), quantity: 1, unit: 'EA',
          unitCostMinorUnits: 100 + (i % 7), expiresAt: new Date(t + 86400000 * (30 + (i % 11))).toISOString()
        });
        events.push({ ...base, eventId: `i${i}`, type: 'ISSUE', occurredAt: new Date(t + 1000).toISOString(), quantity: '0.5', unit: 'EA' });
      }
      const t0 = performance.now();
      const ledger = calculateValuation({ policy: policy(method), openingLayers: [], events });
      const elapsed = performance.now() - t0;
      expect(ledger.endingBalances[0]!.quantityOnHand).toBe('10000');
      // Before the fix FIFO took ~46s here and weighted average far longer.
      expect(elapsed).toBeLessThan(10000);
    }, 60000);
  }
});
