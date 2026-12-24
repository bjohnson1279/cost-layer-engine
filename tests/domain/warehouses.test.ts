import { describe, expect, it } from 'vitest';
import { calculateValuation, diffValuations } from '../../src/index.js';
import type {
  CostLayerSnapshot,
  MovementEvent,
  SkuEndingBalance,
  ValuationLedger,
  ValuationMethod,
  ValuationPolicyConfigProps
} from '../../src/domain/types.js';

const METHODS: readonly ValuationMethod[] = ['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE'];

function policy(method: ValuationMethod = 'FIFO', extra: Partial<ValuationPolicyConfigProps> = {}): ValuationPolicyConfigProps {
  return { policyId: `p-${method}`, method, currency: 'USD', roundingMode: 'HALF_EVEN', ...extra };
}
function ev(type: MovementEvent['type'], eventId: string, day: number, fields: Record<string, unknown>): MovementEvent {
  const occurredAt = new Date(Date.UTC(2026, 0, day)).toISOString();
  return { type, eventId, tenantId: 't1', sku: 'A', occurredAt, timezone: 'UTC', unit: 'EA', ...fields } as unknown as MovementEvent;
}
const receipt = (id: string, day: number, warehouseId: string | undefined, quantity: number, unitCostMinorUnits: number, extra = {}): MovementEvent =>
  ev('RECEIPT', id, day, { warehouseId, quantity, unitCostMinorUnits, ...extra });
const issue = (id: string, day: number, warehouseId: string | undefined, quantity: number | string, extra = {}): MovementEvent =>
  ev('ISSUE', id, day, { warehouseId, quantity, ...extra });
const transfer = (id: string, day: number, fromWarehouseId: string | undefined, toWarehouseId: string, quantity: number | string): MovementEvent =>
  ev('TRANSFER', id, day, { fromWarehouseId, toWarehouseId, quantity });

function run(p: ValuationPolicyConfigProps, events: MovementEvent[], openingLayers: CostLayerSnapshot[] = []): ValuationLedger {
  return calculateValuation({ policy: p, openingLayers, events });
}
function balance(ledger: ValuationLedger, warehouseId?: string, sku = 'A'): SkuEndingBalance {
  const found = ledger.endingBalances.find((b) => b.sku === sku && b.warehouseId === warehouseId);
  if (!found) throw new Error(`no balance for ${sku} in ${String(warehouseId)}`);
  return found;
}
const layersOf = (b: SkuEndingBalance): unknown[] =>
  b.layers.map((l) => [l.layerId, l.remainingQuantity, l.remainingValueMinorUnits]);
const line = (ledger: ValuationLedger, id: string) => ledger.lineItems.find((l) => l.eventId === id)!;
function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe('warehouses keep separate stock and cost', () => {
  const events = [receipt('r1', 1, 'EAST', 10, 100), receipt('r2', 2, 'WEST', 10, 200)];

  it('draws an issue only from its own warehouse', () => {
    const ledger = run(policy(), [...events, issue('i1', 3, 'WEST', 4)]);
    expect(line(ledger, 'i1')).toMatchObject({ warehouseId: 'WEST', cogsMinorUnits: 800 });
    expect(balance(ledger, 'EAST')).toMatchObject({ quantityOnHand: '10', totalValueMinorUnits: 1000 });
    expect(balance(ledger, 'WEST')).toMatchObject({ quantityOnHand: '6', totalValueMinorUnits: 1200 });
    expect(balance(ledger, 'WEST').layers[0]!.warehouseId).toBe('WEST');
    expect(ledger.auditTrail.filter((a) => a.eventId === 'i1').map((a) => a.warehouseId)).toEqual(['WEST']);
  });

  it('keeps a moving average per warehouse', () => {
    const ledger = run(policy('WEIGHTED_AVERAGE'), [...events, receipt('r3', 3, 'EAST', 10, 120), issue('i1', 4, 'EAST', 5)]);
    expect(line(ledger, 'i1').cogsMinorUnits).toBe(550);
    expect(balance(ledger, 'WEST').weightedAverageUnitCostMinorUnits).toBe(200);
  });

  it('does not borrow stock from another warehouse, and names the one that is short', () => {
    expect(() => run(policy(), [...events, issue('i1', 3, 'EAST', 11)])).toThrow(/in warehouse "EAST": requested 11 EA, available 10 EA/);
    expect(errorCode(() => run(policy(), [...events, issue('i1', 3, undefined, 1)]))).toBe('INSUFFICIENT_STOCK');
  });

  it('leaves warehouseId out of results for stock without a warehouse', () => {
    const ledger = run(policy(), [receipt('r1', 1, undefined, 3, 10), issue('i1', 2, undefined, 1)]);
    expect(JSON.stringify(ledger)).not.toContain('warehouse');
  });

  it('builds kits from the components in the same warehouse', () => {
    const build = [
      receipt('c1', 1, 'EAST', 4, 50, { sku: 'C' }),
      receipt('c2', 1, 'WEST', 4, 70, { sku: 'C' }),
      ev('KIT_BUILD', 'k1', 2, { sku: 'KIT', warehouseId: 'WEST', quantity: 1, components: [{ sku: 'C', quantity: 2, unit: 'EA' }], assemblyOverheadMinorUnits: 5 })
    ];
    const ledger = run(policy(), build);
    expect(balance(ledger, 'WEST', 'KIT').totalValueMinorUnits).toBe(145);
    expect(balance(ledger, 'EAST', 'C').quantityOnHand).toBe('4');
    expect(balance(ledger, 'WEST', 'C').quantityOnHand).toBe('2');
  });

  it('carries a negative balance per warehouse', () => {
    const ledger = run(policy('FIFO', { allowNegativeInventory: true }), [...events, issue('i1', 3, 'EAST', 12)]);
    expect(balance(ledger, 'EAST')).toMatchObject({ quantityOnHand: '-2', totalValueMinorUnits: -200 });
    expect(line(ledger, 'i1').depletions[1]!.layerId).toBe('NEGATIVE:t1:A:EAST');
    expect(balance(ledger, 'WEST').quantityOnHand).toBe('10');
  });

  it('rejects a blank warehouse id and a layer id reused by another warehouse', () => {
    expect(errorCode(() => run(policy(), [receipt('r1', 1, '  ', 1, 1)]))).toBe('INVALID_WAREHOUSE_ID');
    expect(
      errorCode(() => run(policy(), [receipt('r1', 1, 'EAST', 1, 1, { layerId: 'L' }), receipt('r2', 1, 'WEST', 1, 2, { layerId: 'L' })]))
    ).toBe('DUPLICATE_LAYER_ID');
  });
});

describe('TRANSFER', () => {
  it('moves layers at cost, keeping id, date, lot and expiry, without receipts or COGS', () => {
    const expiresAt = '2026-09-01T00:00:00.000Z';
    const ledger = run(policy(), [
      receipt('r1', 1, 'EAST', 3, 100, { lotNumber: 'LOT-1', expiresAt }),
      receipt('r2', 2, 'EAST', 5, 130),
      transfer('x1', 3, 'EAST', 'WEST', 4)
    ]);
    expect(layersOf(balance(ledger, 'EAST'))).toEqual([['RCPT-r2', '4', 520]]);
    expect(layersOf(balance(ledger, 'WEST'))).toEqual([['RCPT-r1', '3', 300], ['RCPT-r2', '1', 130]]);
    expect(balance(ledger, 'WEST').layers[0]).toMatchObject({
      warehouseId: 'WEST',
      receivedAt: '2026-01-01T00:00:00.000Z',
      unitCostMinorUnits: 100,
      metadata: { lotNumber: 'LOT-1', expiresAt }
    });
    expect(line(ledger, 'x1')).toMatchObject({
      warehouseId: 'WEST',
      quantityBase: '4',
      cogsMinorUnits: 0,
      receiptValueMinorUnits: 0,
      transfer: { fromWarehouseId: 'EAST', toWarehouseId: 'WEST', transferredValueMinorUnits: 430 }
    });
    expect(ledger.totals).toMatchObject({ totalReceiptsMinorUnits: 950, totalCogsMinorUnits: 0, totalEndingValueMinorUnits: 950 });
    expect(ledger.auditTrail.filter((a) => a.action === 'LAYER_TRANSFERRED').map((a) => a.layerId)).toEqual(['RCPT-r1', 'RCPT-r2']);
  });

  it('issues transferred stock by its original receipt date, not its arrival date', () => {
    const ledger = run(policy(), [
      receipt('old', 1, 'EAST', 5, 100),
      receipt('new', 2, 'WEST', 5, 200),
      transfer('x1', 3, 'EAST', 'WEST', 5),
      issue('i1', 4, 'WEST', 5)
    ]);
    expect(line(ledger, 'i1').cogsMinorUnits).toBe(500);
  });

  it('merges a layer back together when stock returns to where it came from', () => {
    const ledger = run(policy(), [
      receipt('r1', 1, 'EAST', 10, 100),
      transfer('x1', 2, 'EAST', 'WEST', 10),
      transfer('x2', 3, 'WEST', 'EAST', 4),
      transfer('x3', 4, 'WEST', 'EAST', 3)
    ]);
    expect(layersOf(balance(ledger, 'EAST'))).toEqual([['RCPT-r1', '7', 700]]);
    expect(layersOf(balance(ledger, 'WEST'))).toEqual([['RCPT-r1', '3', 300]]);
  });

  it('moves stock at the source average and re-averages the destination', () => {
    const ledger = run(policy('WEIGHTED_AVERAGE'), [
      receipt('r1', 1, 'EAST', 10, 100),
      receipt('r2', 1, 'EAST', 10, 200),
      receipt('r3', 1, 'WEST', 5, 300),
      transfer('x1', 2, 'EAST', 'WEST', 5)
    ]);
    expect(line(ledger, 'x1').transfer!.transferredValueMinorUnits).toBe(750);
    expect(balance(ledger, 'EAST')).toMatchObject({ quantityOnHand: '15', totalValueMinorUnits: 2250 });
    expect(balance(ledger, 'WEST')).toMatchObject({ quantityOnHand: '10', totalValueMinorUnits: 2250, weightedAverageUnitCostMinorUnits: 225 });
  });

  it('assigns stock that has no warehouse yet', () => {
    const ledger = run(policy(), [receipt('r1', 1, undefined, 10, 100), transfer('x1', 2, undefined, 'EAST', 6)]);
    expect(balance(ledger).quantityOnHand).toBe('4');
    expect(balance(ledger, 'EAST').quantityOnHand).toBe('6');
    expect(line(ledger, 'x1').transfer!.fromWarehouseId).toBeNull();
  });

  it('settles a negative balance at the destination and books the variance', () => {
    const ledger = run(policy('FIFO', { allowNegativeInventory: true }), [
      receipt('w', 1, 'WEST', 1, 100),
      issue('i1', 2, 'WEST', 4),
      receipt('e', 3, 'EAST', 10, 130),
      transfer('x1', 4, 'EAST', 'WEST', 5)
    ]);
    // 3 units oversold at 100 are settled at 130
    expect(line(ledger, 'x1').cogsMinorUnits).toBe(90);
    expect(balance(ledger, 'WEST')).toMatchObject({ quantityOnHand: '2', totalValueMinorUnits: 260 });
    expect(ledger.totals.totalCogsMinorUnits).toBe(490);
  });

  it('settles at the transferred average under weighted average', () => {
    const ledger = run(policy('WEIGHTED_AVERAGE', { allowNegativeInventory: true }), [
      receipt('w', 1, 'WEST', 1, 100),
      issue('i1', 2, 'WEST', 3),
      receipt('e1', 3, 'EAST', 5, 100),
      receipt('e2', 3, 'EAST', 5, 200),
      transfer('x1', 4, 'EAST', 'WEST', 2),
      issue('i2', 5, 'WEST', 1)
    ]);
    // 2 units oversold at 100, settled at the East average of 150
    expect(line(ledger, 'x1').cogsMinorUnits).toBe(100);
  });

  it.each([
    ['more than the source holds', transfer('x', 2, 'EAST', 'WEST', 6), 'INSUFFICIENT_STOCK'],
    ['the same warehouse twice', transfer('x', 2, 'EAST', ' EAST ', 1), 'SAME_WAREHOUSE_TRANSFER'],
    ['a zero quantity', transfer('x', 2, 'EAST', 'WEST', 0), 'ZERO_TRANSFER_QUANTITY'],
    ['no destination', ev('TRANSFER', 'x', 2, { fromWarehouseId: 'EAST', quantity: 1 }), 'INVALID_WAREHOUSE_ID']
  ])('rejects %s', (_name, event, code) => {
    // Overdrawing a transfer is refused even when issues may go negative.
    const p = policy('FIFO', { allowNegativeInventory: true });
    expect(errorCode(() => run(p, [receipt('r1', 1, 'EAST', 5, 100), event]))).toBe(code);
  });
});

describe('returns across warehouses', () => {
  const sold = [receipt('r1', 1, 'EAST', 5, 100, { lotNumber: 'L1' }), issue('i1', 2, 'EAST', 5)];

  it('restores a layer in a warehouse that never held it', () => {
    const ledger = run(policy(), [...sold, ev('RETURN', 'ret', 3, { warehouseId: 'WEST', quantity: 2, targetLayerId: 'RCPT-r1' })]);
    expect(layersOf(balance(ledger, 'WEST'))).toEqual([['RCPT-r1', '2', 200]]);
    expect(balance(ledger, 'WEST').layers[0]!.metadata.lotNumber).toBe('L1');
    expect(balance(ledger, 'EAST').quantityOnHand).toBe('0');
  });

  it('still rejects an unknown layer', () => {
    expect(
      errorCode(() => run(policy(), [...sold, ev('RETURN', 'ret', 3, { warehouseId: 'WEST', quantity: 2, targetLayerId: 'NOPE' })]))
    ).toBe('RETURN_TARGET_LAYER_NOT_FOUND');
  });
});

describe('opening layers', () => {
  const events = [receipt('r1', 1, 'EAST', 7, 133), transfer('x1', 2, 'EAST', 'WEST', 3)];

  it.each(METHODS)('%s: ending layers of a split receipt can open the next run', (method) => {
    const first = run(policy(method), events);
    const next = run(policy(method), [transfer('x2', 5, 'WEST', 'EAST', 1)], first.endingBalances.flatMap((b) => [...b.layers]));
    expect(balance(next, 'EAST').quantityOnHand).toBe('5');
    expect(balance(next, 'WEST').quantityOnHand).toBe('2');
    expect(next.totals.totalEndingValueMinorUnits).toBe(931);
  });

  it('rejects one id used for different receipts, and a repeat within a warehouse', () => {
    const layers = run(policy(), events).endingBalances.flatMap((b) => [...b.layers]);
    expect(errorCode(() => run(policy(), [], [layers[0]!, { ...layers[1]!, unitCostMinorUnits: 50 }]))).toBe('LAYER_ORIGIN_CONFLICT');
    expect(errorCode(() => run(policy(), [], [layers[0]!, layers[0]!]))).toBe('DUPLICATE_LAYER_ID');
  });
});

describe('diff by warehouse', () => {
  it('reports one row per warehouse and flags a re-routed transfer', () => {
    const input = (to: string) => ({ policy: policy(), openingLayers: [], events: [receipt('r1', 1, 'EAST', 5, 100), transfer('x1', 2, 'EAST', to, 2)] });
    const diff = diffValuations(input('WEST'), input('NORTH'));
    expect(diff.skuDiffs.map((d) => [d.warehouseId, d.endingValueDeltaMinorUnits])).toEqual([['EAST', 0], ['NORTH', 200], ['WEST', -200]]);
    expect(diff.eventDiffs.map((d) => [d.eventId, d.status])).toEqual([['r1', 'UNCHANGED'], ['x1', 'MODIFIED']]);
  });
});

/** Small deterministic PRNG, so a failure can be reproduced from its seed. */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('conservation over random movements', () => {
  it.each(METHODS.flatMap((m) => [false, true].map((neg) => [m, neg] as const)))('%s, negative inventory %s', (method, allowNegativeInventory) => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = rng(seed);
      const warehouses = ['EAST', 'WEST', 'NORTH'];
      const onHand = new Map(warehouses.map((w) => [w, 0]));
      const events: MovementEvent[] = [];
      const add = (w: string, q: number): void => void onHand.set(w, onHand.get(w)! + q);
      warehouses.forEach((w, i) => {
        events.push(receipt(`open-${i}`, 1, w, 5, 97 + i));
        add(w, 5);
      });
      for (let i = 0; i < 60; i++) {
        const w = warehouses[Math.floor(next() * 3)]!;
        const to = warehouses[(warehouses.indexOf(w) + 1 + Math.floor(next() * 2)) % 3]!;
        const q = 1 + Math.floor(next() * 6);
        const kind = next();
        if (kind < 0.3) {
          events.push(receipt(`e${i}`, i + 2, w, q, 50 + Math.floor(next() * 150)));
          add(w, q);
        } else if (kind < 0.55) {
          if (!allowNegativeInventory && onHand.get(w)! < q) continue;
          events.push(issue(`e${i}`, i + 2, w, q));
          add(w, -q);
        } else if (kind < 0.65) {
          events.push(ev('RETURN', `e${i}`, i + 2, { warehouseId: w, quantity: 1, targetLayerId: 'RCPT-open-0' }));
          add(w, 1);
        } else {
          if (onHand.get(w)! < q) continue;
          events.push(transfer(`e${i}`, i + 2, w, to, q));
          add(w, -q);
          add(to, q);
        }
      }
      const { totals: t, endingBalances } = run(policy(method, { allowNegativeInventory }), events);
      expect(t.totalReceiptsMinorUnits + t.totalReturnsMinorUnits + t.totalAdjustmentsMinorUnits, `seed ${seed}`).toBe(
        t.totalCogsMinorUnits + t.totalEndingValueMinorUnits
      );
      for (const b of endingBalances) {
        expect(Number(b.quantityOnHand), `seed ${seed} ${b.warehouseId}`).toBe(onHand.get(b.warehouseId!));
        if (Number(b.quantityOnHand) >= 0) {
          expect(b.layers.reduce((s, l) => s + l.remainingValueMinorUnits, 0)).toBe(b.totalValueMinorUnits);
          expect(b.layers.reduce((s, l) => s + Number(l.remainingQuantity), 0)).toBe(Number(b.quantityOnHand));
        }
      }
    }
  });
});
