import { describe, expect, it } from 'vitest';
import { calculateValuation, CalculateValuationRequestSchema, diffValuations } from '../../src/index.js';
import type {
  CostLayerSnapshot,
  MovementEvent,
  PeriodClose,
  PeriodInput,
  ValuationInput,
  ValuationLedger,
  ValuationMethod,
  ValuationPolicyConfigProps
} from '../../src/domain/types.js';

const METHODS: readonly ValuationMethod[] = ['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE'];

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
const giveBack = (id: string, day: number, extra = {}): MovementEvent => ev('RETURN', id, day, { quantity: 1, unit: 'EA', ...extra });
const adjust = (id: string, day: number, quantityDelta: number, extra = {}): MovementEvent =>
  ev('ADJUSTMENT', id, day, { quantityDelta, unit: 'EA', ...extra });
const transfer = (id: string, day: number, fromWarehouseId: string, toWarehouseId: string, quantity: number): MovementEvent =>
  ev('TRANSFER', id, day, { fromWarehouseId, toWarehouseId, quantity, unit: 'EA' });
const landed = (id: string, day: number, amountMinorUnits: number, target: object): MovementEvent =>
  ({ type: 'LANDED_COST', eventId: id, tenantId: 't1', occurredAt: at(day), timezone: 'UTC', amountMinorUnits, targets: [target] }) as MovementEvent;
const writeDown = (id: string, day: number, netRealizableUnitValueMinorUnits: number, extra = {}): MovementEvent =>
  ev('WRITE_DOWN', id, day, { netRealizableUnitValueMinorUnits, ...extra });
const EAST = { warehouseId: 'EAST' };
const WEST = { warehouseId: 'WEST' };

const JAN: PeriodInput = { periodId: '2026-01', closesAt: at(32) };
const FEB: PeriodInput = { periodId: '2026-02', closesAt: at(60) };

/** Runs the engine the way a client does: through JSON and the request schema. */
function run(input: Partial<ValuationInput> & Pick<ValuationInput, 'events'>): ValuationLedger {
  const request = JSON.parse(JSON.stringify({ policy: policy(), openingLayers: [], ...input }));
  return calculateValuation(CalculateValuationRequestSchema.parse(request));
}
function close(input: Partial<ValuationInput> & Pick<ValuationInput, 'events'>): PeriodClose {
  return run({ period: JAN, ...input }).periodClose!;
}
function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}
/** Checks that every row and the totals of a roll-forward balance, and that the rows add up to the totals. */
function expectBalanced({ rollForward, totals }: PeriodClose): void {
  for (const r of [...rollForward, { ...totals, transfersInMinorUnits: 0, transfersOutMinorUnits: 0, kitComponentsInMinorUnits: 0, kitComponentsOutMinorUnits: 0 }]) {
    expect(
      r.openingValueMinorUnits + r.receiptsMinorUnits + r.returnsMinorUnits + r.adjustmentsMinorUnits +
        r.transfersInMinorUnits - r.transfersOutMinorUnits + r.kitComponentsInMinorUnits - r.kitComponentsOutMinorUnits -
        r.cogsMinorUnits - r.writeDownsMinorUnits
    ).toBe(r.endingValueMinorUnits);
  }
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
    expect(rollForward.reduce((s, r) => s + r[key], 0), key).toBe(totals[key]);
  }
}

describe('closing a period', () => {
  it('returns a close with a roll-forward from opening to ending value', () => {
    const jan = run({ period: JAN, events: [receipt('r1', 1, 10, 100), issue('i1', 2, 4)] });
    expect(jan.periodClose).toMatchObject({
      version: 1, periodId: '2026-01', opensAt: null, closesAt: at(32), previousCloseId: null, method: 'FIFO', currency: 'USD',
      totals: { openingValueMinorUnits: 0, receiptsMinorUnits: 1000, cogsMinorUnits: 400, endingValueMinorUnits: 600 }
    });
    const feb = close({ period: FEB, previousClose: jan.periodClose!, events: [issue('i2', 33, 1)] });
    expect(feb).toMatchObject({ opensAt: at(32), previousCloseId: jan.periodClose!.closeId });
    expect(feb.rollForward).toEqual([{
      tenantId: 't1', sku: 'A', baseUnit: 'EA', openingQuantity: '6', openingValueMinorUnits: 600, receiptsMinorUnits: 0, returnsMinorUnits: 0,
      adjustmentsMinorUnits: 0, transfersInMinorUnits: 0, transfersOutMinorUnits: 0, kitComponentsInMinorUnits: 0, kitComponentsOutMinorUnits: 0,
      cogsMinorUnits: 100, writeDownsMinorUnits: 0, endingQuantity: '5', endingValueMinorUnits: 500
    }]);
  });

  it('puts each movement in the row of the SKU and warehouse it affected', () => {
    const jan = close({
      openingLayers: [],
      events: [
        receipt('r1', 1, 10, 100, EAST),
        transfer('x1', 2, 'EAST', 'WEST', 4),
        issue('i1', 3, 1, WEST),
        landed('f1', 4, 100, { eventId: 'r1' }), // 60 on hand in EAST, 30 in WEST, 10 already sold
        ev('KIT_BUILD', 'k1', 5, { sku: 'KIT', quantity: 1, unit: 'EA', components: [{ sku: 'A', quantity: 2, unit: 'EA' }], assemblyOverheadMinorUnits: 7, ...EAST }),
        writeDown('w1', 6, 90, WEST),
        adjust('a1', 7, -1, EAST)
      ]
    });
    expectBalanced(jan);
    const row = (sku: string, warehouseId: string) => jan.rollForward.find((r) => r.sku === sku && r.warehouseId === warehouseId);
    expect(row('A', 'EAST')).toMatchObject({
      receiptsMinorUnits: 1070, cogsMinorUnits: 10, transfersOutMinorUnits: 400, kitComponentsOutMinorUnits: 220, adjustmentsMinorUnits: -110, endingValueMinorUnits: 330
    });
    expect(row('A', 'WEST')).toMatchObject({
      receiptsMinorUnits: 30, transfersInMinorUnits: 400, cogsMinorUnits: 100, writeDownsMinorUnits: 60, endingValueMinorUnits: 270
    });
    expect(row('KIT', 'EAST')).toMatchObject({ receiptsMinorUnits: 7, kitComponentsInMinorUnits: 220, endingValueMinorUnits: 227 });
  });

  it('counts opening layers in the first close', () => {
    const [layer] = run({ events: [receipt('r1', 1, 10, 100)] }).endingBalances[0]!.layers;
    const jan = close({ openingLayers: [layer as CostLayerSnapshot], events: [issue('i1', 2, 1)] });
    expect(jan.rollForward[0]).toMatchObject({ openingQuantity: '10', openingValueMinorUnits: 1000, endingValueMinorUnits: 900 });
    expectBalanced(jan);
  });

  it('gives the same close id for the same period, whatever the correlation id, and a new one when a movement changes', () => {
    const events = [receipt('r1', 1, 10, 100)];
    const { closeId } = close({ events });
    expect(close({ events, correlationId: 'again' }).closeId).toBe(closeId);
    expect(close({ events: [receipt('r1', 1, 10, 101)] }).closeId).not.toBe(closeId);
  });

  it('adds nothing to a run without a period', () => {
    expect(run({ events: [receipt('r1', 1, 10, 100)] })).not.toHaveProperty('periodClose');
  });

  it('records the open and the close in the audit trail', () => {
    const jan = run({ period: JAN, events: [receipt('r1', 1, 10, 100)] });
    expect(jan.auditTrail.at(-1)).toMatchObject({ action: 'PERIOD_CLOSED', timestampUtc: at(32) });
    const feb = run({ previousClose: jan.periodClose!, events: [] });
    expect(feb.auditTrail.map((a) => a.action)).toEqual(['PERIOD_OPENED', 'OPENING_LAYER_LOADED']);
  });
});

describe('period boundaries', () => {
  const jan = close({ events: [receipt('r1', 1, 10, 100)] });

  it('rejects a movement dated in a closed period, and accepts one at the instant it closed', () => {
    expect(errorCode(() => run({ previousClose: jan, events: [issue('i1', 31, 1)] }))).toBe('PERIOD_CLOSED');
    expect(run({ previousClose: jan, events: [issue('i1', 32, 1)] }).totals.totalCogsMinorUnits).toBe(100);
  });

  it('rejects a movement at or after the end of the period being closed', () => {
    expect(errorCode(() => close({ events: [receipt('r1', 32, 1, 100)] }))).toBe('EVENT_AFTER_PERIOD_END');
  });

  it('rejects a period that does not end after the previous close', () => {
    expect(errorCode(() => close({ previousClose: jan, events: [] }))).toBe('INVALID_PERIOD_END');
  });

  it('rejects opening layers next to a previous close, which already has them', () => {
    const openingLayers = jan.balances[0]!.layers;
    expect(errorCode(() => run({ previousClose: jan, openingLayers, events: [] }))).toBe('OPENING_LAYERS_WITH_PREVIOUS_CLOSE');
  });

  it('rejects a close that was edited', () => {
    const edited = { ...jan, balances: jan.balances.map((b) => ({ ...b, lastInflowUnitCostMinorUnits: 1 })) };
    expect(errorCode(() => run({ previousClose: edited, events: [] }))).toBe('PERIOD_CLOSE_ALTERED');
  });

  it('rejects a change of method or currency', () => {
    expect(errorCode(() => run({ policy: policy('LIFO'), previousClose: jan, events: [] }))).toBe('PERIOD_METHOD_MISMATCH');
    expect(errorCode(() => run({ policy: policy('FIFO', { currency: 'EUR' }), previousClose: jan, events: [] }))).toBe('CURRENCY_MISMATCH');
  });

  it('can compare two versions of an open period', () => {
    const diff = diffValuations(
      { policy: policy(), openingLayers: [], previousClose: jan, events: [issue('i1', 33, 1)] },
      { policy: policy(), openingLayers: [], previousClose: jan, events: [issue('i1', 33, 3)] }
    );
    expect(diff.cogsDeltaMinorUnits).toBe(200);
  });
});

describe('what carries into the next period', () => {
  it('a sold-out layer can still take a return and a late freight bill', () => {
    const jan = close({ events: [receipt('r1', 1, 2, 100), issue('i1', 2, 2)] });
    expect(jan.balances[0]).toMatchObject({ layers: [], soldOutLayers: [{ layerId: 'RCPT-r1' }] });
    const feb = run({ previousClose: jan, events: [landed('f1', 33, 20, { sku: 'A', layerId: 'RCPT-r1' }), giveBack('ret', 34, { targetLayerId: 'RCPT-r1' })] });
    expect(feb.totals).toMatchObject({ totalCogsMinorUnits: 20, totalReturnsMinorUnits: 110 });
  });

  it('a negative balance is settled by the next receipt', () => {
    const p = policy('FIFO', { allowNegativeInventory: true });
    const jan = close({ policy: p, events: [receipt('r1', 1, 2, 100), issue('i1', 2, 5)] });
    expect(jan.balances[0]!.negativeBalance).toEqual({ quantity: '3', valueMinorUnits: 300 });
    const feb = run({ policy: p, period: FEB, previousClose: jan, events: [receipt('r2', 33, 5, 110)] });
    expect(feb.totals).toMatchObject({ totalCogsMinorUnits: 30, totalEndingValueMinorUnits: 220 });
    expect(feb.periodClose!.rollForward[0]).toMatchObject({ openingQuantity: '-3', openingValueMinorUnits: -300 });
    expectBalanced(feb.periodClose!);
  });

  it('a return without a layer uses the last cost issued before the close', () => {
    const jan = close({ events: [receipt('r1', 1, 2, 100), issue('i1', 2, 1), receipt('r2', 3, 2, 170)] });
    expect(run({ previousClose: jan, events: [giveBack('ret', 33)] }).totals.totalReturnsMinorUnits).toBe(100);
  });

  it('an adjustment without a cost uses the last cost received before the close', () => {
    const p = policy('LIFO');
    const jan = close({ policy: p, events: [receipt('r1', 1, 1, 100), receipt('r2', 2, 1, 170)] });
    expect(run({ policy: p, previousClose: jan, events: [adjust('a1', 33, 1)] }).totals.totalAdjustmentsMinorUnits).toBe(170);
  });

  it('layer ids stay taken', () => {
    const jan = close({ events: [receipt('r1', 1, 1, 100), issue('i1', 2, 1)] });
    expect(errorCode(() => run({ previousClose: jan, events: [receipt('r1', 33, 1, 100)] }))).toBe('DUPLICATE_LAYER_ID');
  });

  it('sold-out layers received before a cutoff can be left out, unless another warehouse still holds them', () => {
    const events = [
      receipt('old', 1, 2, 100, EAST), issue('i1', 2, 2, EAST),
      receipt('split', 3, 2, 100, EAST), transfer('x1', 4, 'EAST', 'WEST', 2),
      receipt('new', 20, 2, 100, EAST), issue('i2', 21, 2, EAST)
    ];
    const kept = (extra = {}): string[] =>
      close({ events, period: { ...JAN, ...extra } }).balances.flatMap((b) => b.soldOutLayers.map((l) => l.layerId)).sort();
    expect(kept()).toEqual(['RCPT-new', 'RCPT-old', 'RCPT-split']);
    expect(kept({ keepSoldOutLayersSince: at(10) })).toEqual(['RCPT-new', 'RCPT-split']);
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

describe('closing periods changes no cost', () => {
  it.each(METHODS.flatMap((m) => [false, true].map((neg) => [m, neg] as const)))('%s, negative inventory %s', (method, allowNegativeInventory) => {
    const p = policy(method, { allowNegativeInventory, returnRestockStrategy: 'RETURN_TO_LAYER' });
    for (let seed = 1; seed <= 60; seed++) {
      const next = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
      const warehouses = ['EAST', 'WEST'];
      const periods = [21, 41, 61].map((day, i): PeriodInput => ({ periodId: `P${i + 1}`, closesAt: at(day) }));
      const periodOf = (occurredAt: string): number => periods.findIndex((x) => occurredAt < x.closesAt);

      // Each warehouse starts with an issue, so that a return without a layer has a cost to use.
      const events: MovementEvent[] = warehouses.flatMap((warehouseId, i) => [
        receipt(`open-${i}`, 1, 7, 97 + i, { warehouseId }),
        issue(`first-${i}`, 1, 1, { warehouseId })
      ]);
      const onHand = new Map(warehouses.map((w) => [w, 6]));
      const received = ['open-0', 'open-1'];
      const transfers: { id: string; period: number }[] = [];
      for (let day = 2; day <= 60; day++) {
        const id = `e${day}`;
        const w = { warehouseId: pick(warehouses) };
        const q = 1 + Math.floor(next() * 6);
        const kind = next();
        const layerId = `RCPT-${pick(received)}`;
        const freight = transfers.filter((t) => t.period === periodOf(at(day)));
        const event =
          kind < 0.18 ? receipt(id, day, q, (5000 + Math.floor(next() * 15000)) / 100, { ...w, expiresAt: at(100 + Math.floor(next() * 50)) })
          : kind < 0.42 ? issue(id, day, q, w)
          : kind < 0.5 ? giveBack(id, day, { ...w, targetLayerId: layerId })
          : kind < 0.55 ? giveBack(id, day, w)
          : kind < 0.6 ? adjust(id, day, next() < 0.5 ? q : -q, w)
          : kind < 0.75 ? transfer(id, day, w.warehouseId, warehouses.find((x) => x !== w.warehouseId)!, q)
          : kind < 0.82 ? landed(id, day, 1 + Math.floor(next() * 300), { sku: 'A', layerId })
          : kind < 0.88 && freight.length > 0 ? landed(id, day, 1 + Math.floor(next() * 300), { eventId: pick(freight).id })
          : kind < 0.94 ? writeDown(id, day, Math.floor(next() * 15000) / 100, w)
          : ev('KIT_BUILD', id, day, { sku: 'KIT', quantity: 1, unit: 'EA', components: [{ sku: 'A', quantity: q, unit: 'EA' }], ...w });
        const change =
          event.type === 'RECEIPT' ? q
          : event.type === 'RETURN' ? 1
          : event.type === 'ADJUSTMENT' ? Number(event.quantityDelta)
          : event.type === 'LANDED_COST' || event.type === 'WRITE_DOWN' ? 0
          : -q;
        const short = onHand.get(w.warehouseId)! + change < 0;
        if (short && change < 0 && (!allowNegativeInventory || event.type === 'TRANSFER')) continue;
        events.push(event);
        onHand.set(w.warehouseId, onHand.get(w.warehouseId)! + change);
        if (event.type === 'RECEIPT') received.push(id);
        if (event.type === 'TRANSFER') {
          transfers.push({ id, period: periodOf(at(day)) });
          onHand.set(event.toWarehouseId, onHand.get(event.toWarehouseId)! + q);
        }
      }

      const whole = run({ policy: p, events });
      const lines: unknown[] = [];
      let previousClose: PeriodClose | undefined;
      let last!: ValuationLedger;
      for (const [i, period] of periods.entries()) {
        const inPeriod = events.filter((e) => periodOf(e.occurredAt) === i);
        last = run({ policy: p, period, previousClose, events: inPeriod });
        lines.push(...last.lineItems);
        expectBalanced(last.periodClose!);
        expect(last.periodClose!.totals.openingValueMinorUnits).toBe(previousClose?.totals.endingValueMinorUnits ?? 0);
        previousClose = last.periodClose;
      }
      expect(lines, `seed ${seed}`).toEqual(whole.lineItems);
      expect(last.endingBalances, `seed ${seed}`).toEqual(whole.endingBalances);
    }
  });
});
