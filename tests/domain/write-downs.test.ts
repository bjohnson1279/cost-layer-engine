import { describe, expect, it } from 'vitest';
import { calculateValuation, diffValuations } from '../../src/index.js';
import type {
  CostLayerSnapshot,
  MovementEvent,
  SkuEndingBalance,
  ValuationLedger,
  ValuationLineItem,
  ValuationMethod,
  ValuationPolicyConfigProps
} from '../../src/domain/types.js';

const METHODS: readonly ValuationMethod[] = ['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE'];
const DISCRETE = METHODS.filter((m) => m !== 'WEIGHTED_AVERAGE');

function policy(method: ValuationMethod = 'FIFO', extra: Partial<ValuationPolicyConfigProps> = {}): ValuationPolicyConfigProps {
  return { policyId: `p-${method}`, method, currency: 'USD', roundingMode: 'HALF_EVEN', ...extra };
}
const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();
function ev(type: MovementEvent['type'], eventId: string, day: number, fields: Record<string, unknown>): MovementEvent {
  return { type, eventId, tenantId: 't1', sku: 'A', occurredAt: at(day), timezone: 'UTC', ...fields } as unknown as MovementEvent;
}
const receipt = (id: string, day: number, quantity: number, unitCostMinorUnits: number, extra = {}): MovementEvent =>
  ev('RECEIPT', id, day, { quantity, unit: 'EA', unitCostMinorUnits, ...extra });
const issue = (id: string, day: number, quantity: number, extra = {}): MovementEvent => ev('ISSUE', id, day, { quantity, unit: 'EA', ...extra });
const giveBack = (id: string, day: number, layerId: string, extra = {}): MovementEvent =>
  ev('RETURN', id, day, { quantity: 1, unit: 'EA', targetLayerId: layerId, ...extra });
const transfer = (id: string, day: number, fromWarehouseId: string, toWarehouseId: string, quantity: number): MovementEvent =>
  ev('TRANSFER', id, day, { fromWarehouseId, toWarehouseId, quantity, unit: 'EA' });
const landed = (id: string, day: number, amountMinorUnits: number, target: string): MovementEvent =>
  ({ type: 'LANDED_COST', eventId: id, tenantId: 't1', occurredAt: at(day), timezone: 'UTC', amountMinorUnits, targets: [{ eventId: target }] });
const writeDown = (id: string, day: number, netRealizableUnitValueMinorUnits: number, extra = {}): MovementEvent =>
  ev('WRITE_DOWN', id, day, { netRealizableUnitValueMinorUnits, ...extra });
const EAST = { warehouseId: 'EAST' };
const WEST = { warehouseId: 'WEST' };

/** Runs the engine and checks that no value appears or disappears. */
function run(p: ValuationPolicyConfigProps, events: MovementEvent[], openingLayers: readonly CostLayerSnapshot[] = []): ValuationLedger {
  const ledger = calculateValuation({ policy: p, openingLayers, events });
  const t = ledger.totals;
  const opening = openingLayers.reduce((s, l) => s + l.remainingValueMinorUnits, 0);
  expect(opening + t.totalReceiptsMinorUnits + t.totalReturnsMinorUnits + t.totalAdjustmentsMinorUnits).toBe(
    t.totalCogsMinorUnits + (t.totalWriteDownsMinorUnits ?? 0) + t.totalEndingValueMinorUnits
  );
  return ledger;
}
function balance(ledger: ValuationLedger, warehouseId?: string): SkuEndingBalance {
  return ledger.endingBalances.find((b) => b.sku === 'A' && b.warehouseId === warehouseId)!;
}
const line = (ledger: ValuationLedger, id: string): ValuationLineItem => ledger.lineItems.find((l) => l.eventId === id)!;
const loss = (ledger: ValuationLedger, id = 'w1'): number => line(ledger, id).writeDown!.writeDownMinorUnits;
function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe('WRITE_DOWN of a SKU', () => {
  it.each(METHODS)('%s: lowers stock on hand to net realizable value, outside COGS', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 10, 100), issue('i1', 2, 4), writeDown('w1', 3, 70, { reason: 'Obsolete' }), issue('i2', 4, 1)]);
    expect(line(ledger, 'w1')).toEqual({
      eventId: 'w1', eventType: 'WRITE_DOWN', tenantId: 't1', sku: 'A', occurredAtUtc: at(3), timezone: 'UTC',
      quantityBase: '6', baseUnit: 'EA', cogsMinorUnits: 0, receiptValueMinorUnits: 0, depletions: [], createdLayerId: null,
      writeDown: {
        reason: 'Obsolete', netRealizableUnitValueMinorUnits: 70, carryingValueMinorUnits: 600, writeDownMinorUnits: 180,
        layers: [{ layerId: 'RCPT-r1', quantity: '6', writeDownMinorUnits: 180 }]
      }
    });
    expect(line(ledger, 'i2').cogsMinorUnits).toBe(70);
    expect(ledger.totals).toMatchObject({ totalCogsMinorUnits: 470, totalWriteDownsMinorUnits: 180, totalEndingValueMinorUnits: 350 });
    expect(balance(ledger).layers[0]).toMatchObject({ unitCostMinorUnits: 100, writeDownUnitCostMinorUnits: 30, remainingValueMinorUnits: 350 });
    expect(ledger.auditTrail.find((a) => a.eventId === 'w1')).toMatchObject({ action: 'WRITE_DOWN_RECORDED' });
  });

  it.each(DISCRETE)('%s: tests each layer on its own, so a cheap layer does not hide a dear one', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 5, 120), receipt('r2', 2, 5, 80), writeDown('w1', 3, 100)]);
    expect(line(ledger, 'w1').writeDown).toMatchObject({ carryingValueMinorUnits: 1000, writeDownMinorUnits: 100, layers: [{ layerId: 'RCPT-r1' }] });
    expect(balance(ledger).totalValueMinorUnits).toBe(900);
  });

  it('WEIGHTED_AVERAGE: tests the average cost', () => {
    const stock = [receipt('r1', 1, 5, 120), receipt('r2', 2, 5, 80)];
    expect(loss(run(policy('WEIGHTED_AVERAGE'), [...stock, writeDown('w1', 3, 100)]))).toBe(0);
    const ledger = run(policy('WEIGHTED_AVERAGE'), [...stock, writeDown('w1', 3, 90), issue('i1', 4, 5), giveBack('ret', 5, 'RCPT-r1')]);
    expect(loss(ledger)).toBe(100);
    expect(line(ledger, 'i1').cogsMinorUnits).toBe(450);
    expect(line(ledger, 'ret').receiptValueMinorUnits).toBe(90);
  });

  it.each(METHODS)('%s: never writes up, and repeating a write-down changes nothing', (method) => {
    const stock = [receipt('r1', 1, 7, 33.333333), writeDown('w1', 2, 20.55)];
    const ledger = run(policy(method), [...stock, writeDown('w2', 3, 20.55), writeDown('w3', 4, 500)]);
    expect([loss(ledger, 'w1'), loss(ledger, 'w2'), loss(ledger, 'w3')]).toEqual([89, 0, 0]);
    expect(line(ledger, 'w2').writeDown!.layers).toEqual([]);
    expect(ledger.endingBalances).toEqual(run(policy(method), stock).endingBalances);
    expect(ledger.auditTrail.find((a) => a.eventId === 'w2')).toMatchObject({ action: 'WRITE_DOWN_NOT_NEEDED' });
  });

  it.each(METHODS)('%s: can take stock to zero', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 3, 100), writeDown('w1', 2, 0), issue('i1', 3, 1)]);
    expect(ledger.totals).toMatchObject({ totalCogsMinorUnits: 0, totalWriteDownsMinorUnits: 300, totalEndingValueMinorUnits: 0 });
  });

  it('records nothing when the stock is sold out or negative', () => {
    expect(loss(run(policy(), [receipt('r1', 1, 1, 100), issue('i1', 2, 1), writeDown('w1', 3, 10)]))).toBe(0);
    const negative = run(policy('FIFO', { allowNegativeInventory: true }), [receipt('r1', 1, 1, 100), issue('i1', 2, 3), writeDown('w1', 3, 10)]);
    expect(line(negative, 'w1')).toMatchObject({ quantityBase: '0', writeDown: { writeDownMinorUnits: 0 } });
    expect(negative.totals.totalEndingValueMinorUnits).toBe(-200);
  });

  it('leaves write-down fields out of results that have none', () => {
    const ledger = run(policy(), [receipt('r1', 1, 3, 100)]);
    expect(ledger.totals).not.toHaveProperty('totalWriteDownsMinorUnits');
    expect(balance(ledger).layers[0]).not.toHaveProperty('writeDownUnitCostMinorUnits');
  });
});

describe('WRITE_DOWN of one layer', () => {
  it.each(DISCRETE)('%s: leaves the other layers alone', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 5, 100), receipt('r2', 2, 5, 100), writeDown('w1', 3, 20, { layerId: 'RCPT-r2' })]);
    expect(line(ledger, 'w1')).toMatchObject({ quantityBase: '5', writeDown: { carryingValueMinorUnits: 500, writeDownMinorUnits: 400 } });
    expect(balance(ledger).layers.map((l) => [l.layerId, l.remainingValueMinorUnits]).sort()).toEqual([['RCPT-r1', 500], ['RCPT-r2', 100]]);
  });

  it('WEIGHTED_AVERAGE: takes the loss out of the pool once', () => {
    const lot = { layerId: 'RCPT-r2' };
    const ledger = run(policy('WEIGHTED_AVERAGE'), [receipt('r1', 1, 5, 100), receipt('r2', 2, 5, 100), writeDown('w1', 3, 20, lot), writeDown('w2', 4, 20, lot)]);
    expect([loss(ledger, 'w1'), loss(ledger, 'w2')]).toEqual([400, 0]);
    expect(balance(ledger)).toMatchObject({ totalValueMinorUnits: 600, weightedAverageUnitCostMinorUnits: 60 });
  });

  it('WEIGHTED_AVERAGE: never takes out more than the units carry at the average', () => {
    const ledger = run(policy('WEIGHTED_AVERAGE'), [receipt('r1', 1, 10, 10), receipt('r2', 2, 10, 100), issue('i1', 3, 10), writeDown('w1', 4, 0, { layerId: 'RCPT-r2' })]);
    expect(loss(ledger)).toBe(550);
    expect(balance(ledger).totalValueMinorUnits).toBe(0);
  });
});

describe('WRITE_DOWN with other movements', () => {
  it.each(METHODS)('%s: covers only the named warehouse, and the lower cost travels with a transfer', (method) => {
    const ledger = run(policy(method), [
      receipt('r1', 1, 10, 100, EAST), transfer('x1', 2, 'EAST', 'WEST', 4), writeDown('w1', 3, 60, EAST), transfer('x2', 4, 'EAST', 'NORTH', 2), issue('i1', 5, 1, { warehouseId: 'NORTH' })
    ]);
    expect(loss(ledger)).toBe(240);
    expect(balance(ledger, 'WEST').totalValueMinorUnits).toBe(400);
    expect(balance(ledger, 'NORTH').layers[0]).toMatchObject({ writeDownUnitCostMinorUnits: 40, remainingValueMinorUnits: 60 });
    expect(line(ledger, 'i1').cogsMinorUnits).toBe(60);
  });

  it('averages the write-down when parts of a layer meet again', () => {
    const ledger = run(policy(), [receipt('r1', 1, 10, 100, EAST), transfer('x1', 2, 'EAST', 'WEST', 4), writeDown('w1', 3, 50, WEST), transfer('x2', 4, 'WEST', 'EAST', 4)]);
    expect(balance(ledger, 'EAST').layers).toMatchObject([{ remainingValueMinorUnits: 800, writeDownUnitCostMinorUnits: 20 }]);
  });

  it('brings a return back to a written-down layer at its written-down cost, even after it sold out', () => {
    for (const sold of [2, 4]) {
      const ledger = run(policy(), [receipt('r1', 1, 4, 100), writeDown('w1', 2, 60), issue('i1', 3, sold), giveBack('ret', 4, 'RCPT-r1')]);
      expect(line(ledger, 'ret').receiptValueMinorUnits).toBe(60);
    }
  });

  it.each(METHODS)('%s: includes landed cost in the cost it tests, and later freight adds on top', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 10, 100), landed('f1', 2, 200, 'r1'), writeDown('w1', 3, 90), landed('f2', 4, 50, 'r1')]);
    expect(loss(ledger)).toBe(300);
    expect(balance(ledger)).toMatchObject({
      totalValueMinorUnits: 950,
      layers: [{ unitCostMinorUnits: 100, landedUnitCostMinorUnits: 25, writeDownUnitCostMinorUnits: 30 }]
    });
  });

  it('takes a freight credit that leaves less cost than was written down', () => {
    const ledger = run(policy(), [receipt('r1', 1, 10, 100), landed('f1', 2, 500, 'r1'), writeDown('w1', 3, 40), landed('f2', 4, -400, 'r1'), issue('i1', 5, 1), giveBack('ret', 6, 'RCPT-r1')]);
    expect(balance(ledger).layers[0]).toMatchObject({ landedUnitCostMinorUnits: 10, writeDownUnitCostMinorUnits: 110, remainingValueMinorUnits: 0 });
  });

  it('puts written-down components into a kit at their lower cost', () => {
    const ledger = run(policy(), [receipt('r1', 1, 10, 100), writeDown('w1', 2, 60), ev('KIT_BUILD', 'k1', 3, { sku: 'KIT', quantity: 1, unit: 'EA', components: [{ sku: 'A', quantity: 2, unit: 'EA' }] })]);
    expect(line(ledger, 'k1').receiptValueMinorUnits).toBe(120);
  });

  it.each(METHODS)('%s: carries over into the next period', (method) => {
    const first = [receipt('r1', 1, 10, 100, EAST), writeDown('w1', 2, 60, EAST)];
    const second = [issue('i1', 3, 2, EAST), giveBack('ret', 4, 'RCPT-r1', EAST), giveBack('ret2', 5, 'RCPT-r1', WEST), writeDown('w2', 6, 60, EAST)];
    const opening = balance(run(policy(method), first), 'EAST').layers;
    const next = run(policy(method), second, opening);
    expect(loss(next, 'w2')).toBe(0);
    expect(next.endingBalances).toEqual(run(policy(method), [...first, ...second]).endingBalances);
  });
});

describe('rejected write-downs', () => {
  const stock = [receipt('r1', 1, 1, 100, EAST), receipt('r2', 1, 1, 100, WEST)];
  it.each<[string, MovementEvent, string]>([
    ['a negative value', writeDown('w', 2, -1, EAST), 'INVALID_UNIT_COST'],
    ['a SKU that was never stocked', writeDown('w', 2, 10, { ...EAST, sku: 'NOPE' }), 'WRITE_DOWN_STOCK_NOT_FOUND'],
    ['a warehouse that never held the SKU', writeDown('w', 2, 10), 'WRITE_DOWN_STOCK_NOT_FOUND'],
    ['a date before the stock arrived', writeDown('w', 0, 10, EAST), 'WRITE_DOWN_STOCK_NOT_FOUND'],
    ['a layer held in another warehouse', writeDown('w', 2, 10, { ...EAST, layerId: 'RCPT-r2' }), 'WRITE_DOWN_LAYER_NOT_ON_HAND']
  ])('rejects %s', (_name, event, code) => {
    expect(errorCode(() => run(policy(), [...stock, event]))).toBe(code);
  });

  it('rejects an opening layer written down by more than it cost', () => {
    const [layer] = balance(run(policy(), [receipt('r1', 1, 1, 100)])).layers;
    expect(errorCode(() => run(policy(), [], [{ ...layer!, writeDownUnitCostMinorUnits: 101 }]))).toBe('INVALID_UNIT_COST');
    expect(errorCode(() => run(policy(), [], [{ ...layer!, writeDownUnitCostMinorUnits: -1 }]))).toBe('INVALID_UNIT_COST');
  });
});

describe('diff', () => {
  const input = (value?: number) => ({
    policy: policy(),
    openingLayers: [],
    events: [receipt('r1', 1, 10, 100), ...(value === undefined ? [] : [writeDown('w1', 2, value)])]
  });

  it('reports the change in write-downs in total, per SKU and per event', () => {
    const diff = diffValuations(input(90), input(70));
    expect(diff).toMatchObject({ cogsDeltaMinorUnits: 0, writeDownDeltaMinorUnits: 200, endingValueDeltaMinorUnits: -200 });
    expect(diff.skuDiffs[0]).toMatchObject({ writeDownDeltaMinorUnits: 200, cogsDeltaMinorUnits: 0 });
    expect(diff.eventDiffs.map((d) => [d.eventId, d.status])).toEqual([['r1', 'UNCHANGED'], ['w1', 'MODIFIED']]);
    expect(diffValuations(input(), input(70)).writeDownDeltaMinorUnits).toBe(300);
  });

  it('leaves the field out when neither side has write-downs', () => {
    const diff = diffValuations(input(), input());
    expect(diff).not.toHaveProperty('writeDownDeltaMinorUnits');
    expect(diff.skuDiffs[0]).not.toHaveProperty('writeDownDeltaMinorUnits');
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
    for (let seed = 1; seed <= 60; seed++) {
      const next = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
      const warehouses = ['EAST', 'WEST'];
      const onHand = new Map(warehouses.map((w) => [w, 5]));
      const add = (w: string, q: number): void => void onHand.set(w, onHand.get(w)! + q);
      const events: MovementEvent[] = warehouses.map((w, i) => receipt(`open-${i}`, 1, 5, 97 + i, { warehouseId: w }));
      const targets = ['open-0', 'open-1'];
      const last = { warehouse: '', value: 0 };
      for (let i = 0; i < 60; i++) {
        const id = `e${i}`;
        const w = pick(warehouses);
        const q = 1 + Math.floor(next() * 6);
        const kind = next();
        if (kind < 0.2) {
          events.push(receipt(id, i + 2, q, 50 + Math.floor(next() * 150), { warehouseId: w }));
          targets.push(id);
          add(w, q);
        } else if (kind < 0.45) {
          if (!allowNegativeInventory && onHand.get(w)! < q) continue;
          events.push(issue(id, i + 2, q, { warehouseId: w }));
          add(w, -q);
        } else if (kind < 0.55) {
          events.push(giveBack(id, i + 2, 'RCPT-open-0', { warehouseId: w }));
          add(w, 1);
        } else if (kind < 0.7) {
          if (onHand.get(w)! < q) continue;
          const to = warehouses.find((x) => x !== w)!;
          events.push(transfer(id, i + 2, w, to, q));
          targets.push(id);
          add(w, -q);
          add(to, q);
        } else if (kind < 0.85) {
          events.push(landed(id, i + 2, 1 + Math.floor(next() * 300), pick(targets)));
        } else {
          events.push(writeDown(id, i + 2, Math.floor(next() * 15000) / 100, { warehouseId: w }));
        }
      }
      last.warehouse = pick(warehouses);
      last.value = Math.floor(next() * 9000) / 100;
      events.push(writeDown('last', 100, last.value, { warehouseId: last.warehouse }));

      const ledger = run(policy(method, { allowNegativeInventory }), events);
      for (const l of ledger.lineItems.filter((x) => x.writeDown)) {
        const w = l.writeDown!;
        expect(w.writeDownMinorUnits, `seed ${seed} ${l.eventId}`).toBeGreaterThanOrEqual(0);
        expect(w.layers.reduce((s, x) => s + x.writeDownMinorUnits, 0)).toBe(w.writeDownMinorUnits);
      }
      for (const b of ledger.endingBalances) {
        expect(Number(b.quantityOnHand)).toBe(onHand.get(b.warehouseId!));
        if (Number(b.quantityOnHand) < 0) continue;
        expect(b.layers.reduce((s, l) => s + l.remainingValueMinorUnits, 0)).toBe(b.totalValueMinorUnits);
        if (b.warehouseId === last.warehouse) {
          expect(b.totalValueMinorUnits, `seed ${seed}`).toBeLessThanOrEqual(last.value * Number(b.quantityOnHand) + b.layers.length);
        }
        if (method === 'WEIGHTED_AVERAGE') continue;
        for (const l of b.layers) {
          const unit = l.unitCostMinorUnits + (l.landedUnitCostMinorUnits ?? 0) - (l.writeDownUnitCostMinorUnits ?? 0);
          expect(Math.abs(Number(l.remainingQuantity) * unit - l.remainingValueMinorUnits), `seed ${seed} ${l.layerId}`).toBeLessThan(15);
        }
      }
    }
  });
});
