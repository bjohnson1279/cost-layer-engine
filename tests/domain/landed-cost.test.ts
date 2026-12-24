import { describe, expect, it } from 'vitest';
import { calculateValuation, diffValuations } from '../../src/index.js';
import type {
  CostLayerSnapshot,
  LandedCostTarget,
  MovementEvent,
  SkuEndingBalance,
  ValuationLedger,
  ValuationLineItem,
  ValuationMethod,
  ValuationPolicyConfigProps
} from '../../src/domain/types.js';

const METHODS: readonly ValuationMethod[] = ['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE'];

function policy(method: ValuationMethod = 'FIFO', extra: Partial<ValuationPolicyConfigProps> = {}): ValuationPolicyConfigProps {
  return { policyId: `p-${method}`, method, currency: 'USD', roundingMode: 'HALF_EVEN', ...extra };
}
const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();
function ev(type: MovementEvent['type'], eventId: string, day: number, fields: Record<string, unknown>): MovementEvent {
  return { type, eventId, tenantId: 't1', sku: 'A', occurredAt: at(day), timezone: 'UTC', unit: 'EA', ...fields } as unknown as MovementEvent;
}
const receipt = (id: string, day: number, quantity: number, unitCostMinorUnits: number, extra = {}): MovementEvent =>
  ev('RECEIPT', id, day, { quantity, unitCostMinorUnits, ...extra });
const issue = (id: string, day: number, quantity: number, extra = {}): MovementEvent => ev('ISSUE', id, day, { quantity, ...extra });
const transfer = (id: string, day: number, fromWarehouseId: string, toWarehouseId: string, quantity: number): MovementEvent =>
  ev('TRANSFER', id, day, { fromWarehouseId, toWarehouseId, quantity });
const landed = (id: string, day: number, amountMinorUnits: number, targets: (string | LandedCostTarget)[], extra = {}): MovementEvent => ({
  type: 'LANDED_COST',
  eventId: id,
  tenantId: 't1',
  occurredAt: at(day),
  timezone: 'UTC',
  amountMinorUnits,
  targets: targets.map((t) => (typeof t === 'string' ? { eventId: t } : t)),
  ...extra
});
const EAST = { warehouseId: 'EAST' };
const WEST = { warehouseId: 'WEST' };

function run(p: ValuationPolicyConfigProps, events: MovementEvent[], openingLayers: CostLayerSnapshot[] = []): ValuationLedger {
  const ledger = calculateValuation({ policy: p, openingLayers, events });
  const t = ledger.totals;
  const opening = openingLayers.reduce((s, l) => s + l.remainingValueMinorUnits, 0);
  expect(opening + t.totalReceiptsMinorUnits + t.totalReturnsMinorUnits + t.totalAdjustmentsMinorUnits).toBe(
    t.totalCogsMinorUnits + t.totalEndingValueMinorUnits
  );
  return ledger;
}
function balance(ledger: ValuationLedger, warehouseId?: string, sku = 'A'): SkuEndingBalance {
  return ledger.endingBalances.find((b) => b.sku === sku && b.warehouseId === warehouseId)!;
}
const lines = (ledger: ValuationLedger, id: string): ValuationLineItem[] => ledger.lineItems.filter((l) => l.eventId === id);
function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe('LANDED_COST on receipts', () => {
  it.each(METHODS)('%s: adds the charge to stock on hand and to the cost of later issues', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 10, 100), landed('f1', 2, 250, ['r1'], { chargeType: 'FREIGHT' }), issue('i1', 3, 4)]);
    expect(lines(ledger, 'i1')[0]).toMatchObject({ cogsMinorUnits: 500, depletions: [{ unitCostMinorUnits: 125 }] });
    expect(balance(ledger)).toMatchObject({ totalValueMinorUnits: 750, weightedAverageUnitCostMinorUnits: 125 });
    expect(balance(ledger).layers[0]).toMatchObject({ unitCostMinorUnits: 100, landedUnitCostMinorUnits: 25 });
    expect(ledger.totals.totalReceiptsMinorUnits).toBe(1250);
  });

  it.each(METHODS)('%s: expenses the share of units already sold', (method) => {
    const ledger = run(policy(method), [receipt('r1', 1, 10, 100), issue('i1', 2, 4), landed('f1', 3, 250, ['r1'], { chargeType: 'FREIGHT' })]);
    expect(lines(ledger, 'f1')).toEqual([
      {
        eventId: 'f1', eventType: 'LANDED_COST', tenantId: 't1', sku: 'A', occurredAtUtc: at(3), timezone: 'UTC',
        quantityBase: '10', baseUnit: 'EA', cogsMinorUnits: 100, receiptValueMinorUnits: 250, depletions: [], createdLayerId: null,
        landedCost: {
          chargeType: 'FREIGHT', targetEventId: 'r1', layerId: 'RCPT-r1',
          capitalized: [{ warehouseId: null, quantity: '6', valueMinorUnits: 150 }],
          expensedQuantity: '4', expensedMinorUnits: 100
        }
      }
    ]);
    expect(ledger.totals).toMatchObject({ totalCogsMinorUnits: 500, totalEndingValueMinorUnits: 750 });
    expect(ledger.auditTrail.find((a) => a.action === 'LANDED_COST_ALLOCATED')).toMatchObject({ eventId: 'f1', layerId: 'RCPT-r1' });
  });

  it('follows received stock into every warehouse it was moved to', () => {
    const ledger = run(policy(), [
      receipt('r1', 1, 10, 100, EAST), transfer('x1', 2, 'EAST', 'WEST', 3), issue('i1', 3, 2, EAST), landed('f1', 4, 100, ['r1'])
    ]);
    expect(lines(ledger, 'f1')[0]).toMatchObject({
      warehouseId: 'EAST',
      cogsMinorUnits: 20,
      landedCost: { capitalized: [{ warehouseId: 'EAST', quantity: '5', valueMinorUnits: 50 }, { warehouseId: 'WEST', quantity: '3', valueMinorUnits: 30 }] }
    });
    expect(balance(ledger, 'WEST').totalValueMinorUnits).toBe(330);
  });

  it('brings a return back at landed cost, whether the layer is open, sold out or never held there', () => {
    const base = [receipt('r1', 1, 4, 100, EAST), landed('f1', 2, 40, ['r1'])];
    const ret = (extra: object): MovementEvent => ev('RETURN', 'ret', 9, { quantity: 1, targetLayerId: 'RCPT-r1', ...extra });
    for (const sold of [2, 4]) {
      expect(lines(run(policy(), [...base, issue('i1', 3, sold, EAST), ret(EAST)]), 'ret')[0]!.receiptValueMinorUnits).toBe(110);
      expect(lines(run(policy(), [...base, issue('i1', 3, sold, EAST), ret(WEST)]), 'ret')[0]!.receiptValueMinorUnits).toBe(110);
    }
    const lateCharge = [receipt('r1', 1, 4, 100, EAST), issue('i1', 2, 4, EAST), landed('f1', 3, 40, ['r1']), ret(EAST)];
    const ledger = run(policy(), lateCharge);
    expect(lines(ledger, 'f1')[0]!.cogsMinorUnits).toBe(40);
    expect(lines(ledger, 'ret')[0]!.receiptValueMinorUnits).toBe(110);
  });

  it('expenses units that settled a negative balance', () => {
    const ledger = run(policy('FIFO', { allowNegativeInventory: true }), [
      receipt('r1', 1, 1, 100), issue('i1', 2, 4), receipt('r2', 3, 10, 100), landed('f1', 4, 100, ['r2'])
    ]);
    expect(lines(ledger, 'f1')[0]).toMatchObject({ cogsMinorUnits: 30, landedCost: { expensedQuantity: '3' } });
  });

  it('nets to zero when a credit reverses a charge', () => {
    const before = run(policy(), [receipt('r1', 1, 3, 100)]);
    const after = run(policy(), [receipt('r1', 1, 3, 100), landed('f1', 2, 50, ['r1']), landed('f2', 3, -50, ['r1'])]);
    expect(after.endingBalances).toEqual(before.endingBalances);
    expect(after.totals).toEqual(before.totals);
  });
});

describe('LANDED_COST on transfers', () => {
  const moved = [receipt('r1', 1, 10, 100, EAST), transfer('x1', 2, 'EAST', 'WEST', 4)];

  it.each(METHODS)('%s: adds freight only to the stock that moved', (method) => {
    const ledger = run(policy(method), [...moved, landed('f1', 2, 80, ['x1'])]);
    expect(balance(ledger, 'EAST').totalValueMinorUnits).toBe(600);
    expect(balance(ledger, 'WEST').totalValueMinorUnits).toBe(480);
    expect(balance(ledger, 'EAST').layers[0]).not.toHaveProperty('landedUnitCostMinorUnits');
    expect(balance(ledger, 'WEST').layers[0]).toMatchObject({ unitCostMinorUnits: 100, landedUnitCostMinorUnits: 20 });
  });

  it('expenses units sold at the destination before the charge, but not units sold at the source', () => {
    const ledger = run(policy(), [...moved, issue('i1', 3, 6, EAST), issue('i2', 3, 1, WEST), landed('f1', 4, 80, ['x1'])]);
    expect(lines(ledger, 'f1')[0]).toMatchObject({ warehouseId: 'WEST', quantityBase: '4', cogsMinorUnits: 20 });
    expect(balance(ledger, 'WEST').totalValueMinorUnits).toBe(360);
  });

  it('follows stock that moved on, e.g. through an in-transit warehouse', () => {
    const ledger = run(policy(), [
      receipt('r1', 1, 10, 100, EAST), transfer('ship', 2, 'EAST', 'IN-TRANSIT', 4), transfer('arrive', 3, 'IN-TRANSIT', 'WEST', 4), landed('f1', 4, 80, ['ship'])
    ]);
    expect(lines(ledger, 'f1')[0]).toMatchObject({ cogsMinorUnits: 0, landedCost: { capitalized: [{ warehouseId: 'WEST', quantity: '4', valueMinorUnits: 80 }] } });
    expect(balance(ledger, 'WEST').totalValueMinorUnits).toBe(480);
  });

  it('shares draws between two shipments of the same layer', () => {
    // WEST gets 4 + 4 and sells 2, so 3 of each shipment are left.
    const ledger = run(policy(), [
      ...moved, transfer('x2', 3, 'EAST', 'WEST', 4), issue('i1', 4, 2, WEST), landed('f1', 5, 80, ['x1']), landed('f2', 5, 40, ['x2'])
    ]);
    expect(lines(ledger, 'f1')[0]!.cogsMinorUnits).toBe(20);
    expect(lines(ledger, 'f2')[0]!.cogsMinorUnits).toBe(10);
    expect(balance(ledger, 'WEST').totalValueMinorUnits).toBe(690);
  });

  it('carries landed cost along on a transfer, and averages it when parts meet again', () => {
    const ledger = run(policy(), [...moved, landed('f1', 3, 80, ['x1']), transfer('x2', 4, 'WEST', 'EAST', 4)]);
    expect(lines(ledger, 'x2')[0]!.transfer!.transferredValueMinorUnits).toBe(480);
    expect(balance(ledger, 'EAST').layers).toHaveLength(1);
    expect(balance(ledger, 'EAST').layers[0]).toMatchObject({ remainingQuantity: '10', remainingValueMinorUnits: 1080, landedUnitCostMinorUnits: 8 });
  });

  it('splits the charge by quantity over the layers a transfer moved', () => {
    const ledger = run(policy(), [receipt('r1', 1, 1, 100, EAST), receipt('r2', 2, 9, 500, EAST), transfer('x1', 3, 'EAST', 'WEST', 4), landed('f1', 4, 80, ['x1'])]);
    expect(lines(ledger, 'f1').map((l) => [l.landedCost!.layerId, l.receiptValueMinorUnits])).toEqual([['RCPT-r1', 20], ['RCPT-r2', 60]]);
  });

  it('expenses units used to settle a negative balance on arrival', () => {
    const ledger = run(policy('FIFO', { allowNegativeInventory: true }), [
      receipt('w', 1, 1, 100, WEST), issue('i1', 1, 2, WEST), ...moved, landed('f1', 3, 80, ['x1'])
    ]);
    expect(lines(ledger, 'f1')[0]!.cogsMinorUnits).toBe(20);
  });
});

describe('splitting a charge across SKUs', () => {
  const shipment = [receipt('r1', 1, 10, 100), receipt('r2', 1, 30, 300, { sku: 'B' })];
  const split = (extra: object, targets: (string | LandedCostTarget)[] = ['r1', 'r2']): number[] =>
    lines(run(policy(), [...shipment, landed('f1', 2, 1001, targets, extra)]), 'f1').map((l) => l.receiptValueMinorUnits);

  it('splits by purchase value by default, by quantity, or by weight, to the cent', () => {
    expect(split({})).toEqual([100, 901]);
    expect(split({ allocateBy: 'QUANTITY' })).toEqual([250, 751]);
    expect(split({ allocateBy: 'WEIGHT' }, [{ eventId: 'r1', weight: '7.5' }, { eventId: 'r2', weight: 2.5 }])).toEqual([751, 250]);
  });

  it('does not need a basis for a single target, such as a free sample', () => {
    const ledger = run(policy(), [receipt('r1', 1, 2, 0), landed('f1', 2, 30, ['r1'])]);
    expect(balance(ledger).totalValueMinorUnits).toBe(30);
  });
});

describe('opening layers', () => {
  it.each(METHODS)('%s: takes a charge for last period, and landed cost survives into the next', (method) => {
    const first = run(policy(method), [
      receipt('r1', 1, 10, 100, EAST), transfer('x1', 2, 'EAST', 'WEST', 3), landed('f1', 3, 30, ['x1']), issue('i1', 4, 2, EAST)
    ]);
    const opening = first.endingBalances.flatMap((b) => [...b.layers]);
    const next = run(policy(method), [landed('f2', 5, 100, [{ sku: 'A', layerId: 'RCPT-r1' }])], opening);
    expect(lines(next, 'f2')[0]).toMatchObject({ cogsMinorUnits: 20, landedCost: { targetEventId: null } });
    expect(balance(next, 'EAST').totalValueMinorUnits).toBe(550);
    expect(balance(next, 'WEST')).toMatchObject({ totalValueMinorUnits: 360, layers: [{ landedUnitCostMinorUnits: 20 }] });
  });
});

describe('rejected charges', () => {
  const stock = [receipt('r1', 1, 10, 100), receipt('r2', 1, 10, 0, { sku: 'B', unit: 'KG' }), receipt('r3', 1, 1, 0, { sku: 'C' }), issue('i1', 2, 1)];
  const p = policy('FIFO', { uomConversions: { B: { baseUnit: 'KG', conversions: {} } } });
  it.each<[string, MovementEvent, string]>([
    ['a zero amount', landed('f', 3, 0, ['r1']), 'INVALID_LANDED_COST_AMOUNT'],
    ['no targets', landed('f', 3, 10, []), 'EMPTY_LANDED_COST_TARGETS'],
    ['an unknown event', landed('f', 3, 10, ['nope']), 'LANDED_COST_TARGET_NOT_FOUND'],
    ['an event that is not a receipt or transfer', landed('f', 3, 10, ['i1']), 'LANDED_COST_TARGET_NOT_FOUND'],
    ['a charge dated before its receipt', landed('f', 0, 10, ['r1']), 'LANDED_COST_TARGET_NOT_FOUND'],
    ['another tenant', { ...landed('f', 3, 10, ['r1']), tenantId: 't2' } as MovementEvent, 'LANDED_COST_TARGET_NOT_FOUND'],
    ['an unknown layer', landed('f', 3, 10, [{ sku: 'A', layerId: 'nope' }]), 'LANDED_COST_TARGET_NOT_FOUND'],
    ['one layer named twice', landed('f', 3, 10, ['r1', { sku: 'A', layerId: 'RCPT-r1' }]), 'DUPLICATE_LANDED_COST_TARGET'],
    ['a missing weight', landed('f', 3, 10, ['r1'], { allocateBy: 'WEIGHT' }), 'INVALID_LANDED_COST_WEIGHT'],
    ['a weight that would be ignored', landed('f', 3, 10, [{ eventId: 'r1', weight: 2 }]), 'INVALID_LANDED_COST_WEIGHT'],
    ['quantities in different units', landed('f', 3, 10, ['r1', 'r2'], { allocateBy: 'QUANTITY' }), 'LANDED_COST_MIXED_UNITS'],
    ['a value split over free stock', landed('f', 3, 10, ['r2', 'r3']), 'LANDED_COST_NO_BASIS'],
    ['a credit above the value on hand', landed('f', 3, -1001, ['r1']), 'LANDED_COST_CREDIT_EXCEEDS_VALUE']
  ])('rejects %s', (_name, event, code) => {
    expect(errorCode(() => run(p, [...stock, event]))).toBe(code);
  });
});

describe('diff', () => {
  it('keeps every line of a multi-SKU charge and matches per-SKU COGS to the total', () => {
    const input = (amount: number) => ({
      policy: policy(),
      openingLayers: [],
      events: [receipt('r1', 1, 10, 100), receipt('r2', 1, 10, 100, { sku: 'B' }), issue('i1', 2, 5), landed('f1', 3, amount, ['r1', 'r2'])]
    });
    const diff = diffValuations(input(200), input(400));
    expect(diff.eventDiffs.filter((d) => d.eventId === 'f1').map((d) => [d.sku, d.status, d.cogsDeltaMinorUnits])).toEqual([['A', 'MODIFIED', 50], ['B', 'MODIFIED', 0]]);
    expect(diff.skuDiffs.reduce((s, d) => s + d.cogsDeltaMinorUnits, 0)).toBe(diff.cogsDeltaMinorUnits);
    expect(diff.cogsDeltaMinorUnits).toBe(50);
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
      const warehouses = ['EAST', 'WEST', 'NORTH'];
      const onHand = new Map(warehouses.map((w) => [w, 0]));
      const add = (w: string, q: number): void => void onHand.set(w, onHand.get(w)! + q);
      const events: MovementEvent[] = [];
      const targets: string[] = [];
      let charged = 0;
      warehouses.forEach((w, i) => {
        events.push(receipt(`open-${i}`, 1, 5, 97 + i, { warehouseId: w }));
        targets.push(`open-${i}`);
        add(w, 5);
      });
      for (let i = 0; i < 70; i++) {
        const id = `e${i}`;
        const w = pick(warehouses);
        const to = pick(warehouses.filter((x) => x !== w));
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
          events.push(ev('RETURN', id, i + 2, { warehouseId: w, quantity: 1, targetLayerId: 'RCPT-open-0' }));
          add(w, 1);
        } else if (kind < 0.75) {
          if (onHand.get(w)! < q) continue;
          events.push(transfer(id, i + 2, w, to, q));
          targets.push(id);
          add(w, -q);
          add(to, q);
        } else {
          const amount = 1 + Math.floor(next() * 400);
          charged += amount;
          events.push(landed(id, i + 2, amount, [...new Set([pick(targets), pick(targets)])], { allocateBy: pick(['VALUE', 'QUANTITY']) }));
        }
      }
      const ledger = run(policy(method, { allowNegativeInventory }), events);
      const chargeLines = ledger.lineItems.filter((l) => l.landedCost);
      expect(chargeLines.reduce((s, l) => s + l.receiptValueMinorUnits, 0), `seed ${seed}`).toBe(charged);
      for (const l of chargeLines) {
        const { capitalized, expensedQuantity, expensedMinorUnits } = l.landedCost!;
        expect(capitalized.reduce((s, c) => s + c.valueMinorUnits, expensedMinorUnits)).toBe(l.receiptValueMinorUnits);
        expect(capitalized.reduce((s, c) => s + Number(c.quantity), Number(expensedQuantity))).toBeCloseTo(Number(l.quantityBase), 4);
      }
      for (const b of ledger.endingBalances) {
        expect(Number(b.quantityOnHand), `seed ${seed} ${b.warehouseId}`).toBe(onHand.get(b.warehouseId!));
        if (Number(b.quantityOnHand) >= 0) {
          expect(b.layers.reduce((s, l) => s + l.remainingValueMinorUnits, 0)).toBe(b.totalValueMinorUnits);
        }
        // For discrete layers the unit cost explains the layer's value, up to rounding per movement.
        if (method !== 'WEIGHTED_AVERAGE') {
          for (const l of b.layers) {
            const expected = Number(l.remainingQuantity) * (l.unitCostMinorUnits + (l.landedUnitCostMinorUnits ?? 0));
            expect(Math.abs(expected - l.remainingValueMinorUnits), `seed ${seed} ${l.layerId}`).toBeLessThan(15);
          }
        }
      }
    }
  });
});
