import { describe, expect, it } from 'vitest';
import { calculateValuation } from '../../src/index.js';
import type { MovementEvent, ValuationPolicyConfigProps } from '../../src/domain/types.js';

const WAC: ValuationPolicyConfigProps = {
  policyId: 'wac',
  method: 'WEIGHTED_AVERAGE',
  currency: 'USD',
  roundingMode: 'HALF_EVEN'
};

const base = { tenantId: 't1', sku: 'A', timezone: 'UTC' } as const;

function receipt(eventId: string, day: number, quantity: number | string, unitCostMinorUnits: number, extra: Record<string, unknown> = {}): MovementEvent {
  return { ...base, eventId, type: 'RECEIPT', occurredAt: `2026-01-0${day}T00:00:00.000Z`, quantity, unit: 'EA', unitCostMinorUnits, ...extra } as MovementEvent;
}
function issue(eventId: string, day: number, quantity: number | string): MovementEvent {
  return { ...base, eventId, type: 'ISSUE', occurredAt: `2026-01-0${day}T12:00:00.000Z`, quantity, unit: 'EA' };
}

describe('WEIGHTED_AVERAGE keeps receipt layers', () => {
  const events = [
    receipt('r1', 1, 3, 100, { lotNumber: 'L1', expiresAt: '2026-06-01T00:00:00.000Z' }),
    receipt('r2', 2, 3, 101, { lotNumber: 'L2', expiresAt: '2026-07-01T00:00:00.000Z' }),
    issue('i1', 3, 1)
  ];

  it('charges COGS at the moving average and keeps each layer with its lot and expiry', () => {
    const ledger = calculateValuation({ policy: WAC, openingLayers: [], events });
    // pool: 6 units, 603 value -> 1 unit = 100.5 -> 100 (HALF_EVEN)
    expect(ledger.totals.totalCogsMinorUnits).toBe(100);
    const balance = ledger.endingBalances[0]!;
    expect(balance.quantityOnHand).toBe('5');
    expect(balance.totalValueMinorUnits).toBe(503);
    expect(balance.layers.map((l) => [l.layerId, l.remainingQuantity, l.metadata.lotNumber, l.metadata.expiresAt])).toEqual([
      ['RCPT-r1', '2', 'L1', '2026-06-01T00:00:00.000Z'],
      ['RCPT-r2', '3', 'L2', '2026-07-01T00:00:00.000Z']
    ]);
    // every remaining unit carries the average cost: 2/5 and 3/5 of 503
    expect(balance.layers.map((l) => l.remainingValueMinorUnits)).toEqual([201, 302]);
  });

  it('reports which layers and lots an issue drew from, oldest first', () => {
    const ledger = calculateValuation({ policy: WAC, openingLayers: [], events: [...events, issue('i2', 4, 3)] });
    const deps = ledger.lineItems.find((l) => l.eventId === 'i2')!.depletions;
    expect(deps.map((d) => [d.layerId, d.quantityDepleted, d.lotNumber])).toEqual([
      ['RCPT-r1', '2', 'L1'],
      ['RCPT-r2', '1', 'L2']
    ]);
    expect(deps.reduce((s, d) => s + d.totalCostMinorUnits, 0)).toBe(
      ledger.lineItems.find((l) => l.eventId === 'i2')!.cogsMinorUnits
    );
  });

  it('matches the pooled moving-average result over a longer sequence', () => {
    const ledger = calculateValuation({
      policy: WAC,
      openingLayers: [],
      events: [
        receipt('r1', 1, 10, 100),
        issue('i1', 1, 4),
        receipt('r2', 2, 10, 133),
        issue('i2', 2, '7.5'),
        receipt('r3', 3, 2, 177),
        issue('i3', 3, 3),
        issue('i4', 4, '7.5')
      ]
    });
    // 6@100=600, +1330 -> 1930/16; issue 7.5 -> round(7.5/16*1930)=905 (904.6875); 1025 left on 8.5
    // +354 -> 1379/10.5; issue 3 -> round(3/10.5*1379)=394 (394.0); 985 left on 7.5; issue all -> 985
    expect(ledger.lineItems.map((l) => l.cogsMinorUnits)).toEqual([0, 400, 0, 905, 0, 394, 985]);
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(0);
    expect(ledger.endingBalances[0]!.layers).toEqual([]);
  });

  it('can return units to an original receipt layer after issues', () => {
    const ledger = calculateValuation({
      policy: WAC,
      openingLayers: [],
      events: [
        receipt('r1', 1, 10, 100),
        issue('i1', 2, 3),
        { ...base, eventId: 'ret', type: 'RETURN', occurredAt: '2026-01-03T00:00:00.000Z', quantity: 1, unit: 'EA', targetLayerId: 'RCPT-r1' }
      ]
    });
    const balance = ledger.endingBalances[0]!;
    expect(balance.quantityOnHand).toBe('8');
    expect(balance.layers.map((l) => l.layerId)).toEqual(['RCPT-r1']);
    expect(ledger.totals.totalReturnsMinorUnits).toBe(100);
  });

  it('can return units to a fully depleted receipt layer', () => {
    const ledger = calculateValuation({
      policy: WAC,
      openingLayers: [],
      events: [
        receipt('r1', 1, 2, 100),
        issue('i1', 2, 2),
        { ...base, eventId: 'ret', type: 'RETURN', occurredAt: '2026-01-03T00:00:00.000Z', quantity: 1, unit: 'EA', targetLayerId: 'RCPT-r1' }
      ]
    });
    expect(ledger.endingBalances[0]!.layers.map((l) => [l.layerId, l.remainingQuantity])).toEqual([['RCPT-r1', '1']]);
  });
});

describe('duplicate identifiers', () => {
  it('rejects two events with the same eventId', () => {
    expect(() =>
      calculateValuation({ policy: { ...WAC, method: 'FIFO' }, openingLayers: [], events: [receipt('x', 1, 1, 100), receipt('x', 2, 1, 100)] })
    ).toThrowError(expect.objectContaining({ code: 'DUPLICATE_EVENT_ID' }));
  });

  it('rejects a new layer whose explicit layerId is already used for that SKU', () => {
    expect(() =>
      calculateValuation({
        policy: { ...WAC, method: 'FIFO' },
        openingLayers: [],
        events: [receipt('a', 1, 1, 100, { layerId: 'LOT-1' }), receipt('b', 2, 1, 100, { layerId: 'LOT-1' })]
      })
    ).toThrowError(expect.objectContaining({ code: 'DUPLICATE_LAYER_ID' }));
  });

  it('rejects a new layer that reuses the id of a depleted layer', () => {
    expect(() =>
      calculateValuation({
        policy: { ...WAC, method: 'FIFO' },
        openingLayers: [],
        events: [receipt('a', 1, 1, 100, { layerId: 'LOT-1' }), issue('i', 2, 1), receipt('b', 3, 1, 100, { layerId: 'LOT-1' })]
      })
    ).toThrowError(expect.objectContaining({ code: 'DUPLICATE_LAYER_ID' }));
  });

  it('rejects duplicate opening layer ids for the same SKU', () => {
    const layer = {
      layerId: 'OPEN', tenantId: 't1', sku: 'A', receivedAt: '2025-12-31T00:00:00.000Z', timezone: 'UTC',
      originalQuantity: '1', remainingQuantity: '1', baseUnit: 'EA', unitCostMinorUnits: 100,
      remainingValueMinorUnits: 100, currency: 'USD', metadata: {}
    };
    expect(() =>
      calculateValuation({ policy: { ...WAC, method: 'FIFO' }, openingLayers: [layer, layer], events: [] })
    ).toThrowError(expect.objectContaining({ code: 'DUPLICATE_LAYER_ID' }));
  });

  it('allows the same layerId on different SKUs', () => {
    const ledger = calculateValuation({
      policy: { ...WAC, method: 'FIFO' },
      openingLayers: [],
      events: [receipt('a', 1, 1, 100, { layerId: 'LOT-1' }), { ...(receipt('b', 1, 1, 100, { layerId: 'LOT-1' }) as object), sku: 'B' } as MovementEvent]
    });
    expect(ledger.endingBalances).toHaveLength(2);
  });
});
