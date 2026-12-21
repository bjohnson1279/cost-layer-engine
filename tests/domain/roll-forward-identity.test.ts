import { describe, expect, it } from 'vitest';
import { calculateValuation, diffValuations } from '../../src/index.js';
import type {
  CostLayerSnapshot,
  MovementEvent,
  ValuationInput,
  ValuationLedger,
  ValuationMethod,
  ValuationPolicyConfigProps
} from '../../src/domain/types.js';

const METHODS: readonly ValuationMethod[] = ['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE'];

function policy(method: ValuationMethod, extra: Partial<ValuationPolicyConfigProps> = {}): ValuationPolicyConfigProps {
  return { policyId: `p-${method}`, method, currency: 'USD', roundingMode: 'HALF_EVEN', ...extra };
}

let seq = 0;
function at(day: number, hour = 0): string {
  return new Date(Date.UTC(2026, 0, day, hour)).toISOString();
}
function receipt(sku: string, day: number, quantity: number, unitCostMinorUnits: number, extra: Record<string, unknown> = {}): MovementEvent {
  return { eventId: `r-${++seq}`, type: 'RECEIPT', tenantId: 't1', sku, occurredAt: at(day), timezone: 'UTC', quantity, unit: 'EA', unitCostMinorUnits, ...extra } as MovementEvent;
}
function issue(sku: string, day: number, quantity: number | string): MovementEvent {
  return { eventId: `i-${++seq}`, type: 'ISSUE', tenantId: 't1', sku, occurredAt: at(day), timezone: 'UTC', quantity, unit: 'EA' };
}
function adjust(sku: string, day: number, quantityDelta: number, unitCostMinorUnits?: number): MovementEvent {
  return { eventId: `a-${++seq}`, type: 'ADJUSTMENT', tenantId: 't1', sku, occurredAt: at(day), timezone: 'UTC', quantityDelta, unit: 'EA', ...(unitCostMinorUnits !== undefined ? { unitCostMinorUnits } : {}) };
}
function ret(sku: string, day: number, quantity: number, extra: Record<string, unknown> = {}): MovementEvent {
  return { eventId: `ret-${++seq}`, type: 'RETURN', tenantId: 't1', sku, occurredAt: at(day), timezone: 'UTC', quantity, unit: 'EA', ...extra } as MovementEvent;
}
function kit(sku: string, day: number, quantity: number, components: { sku: string; quantity: number }[], assemblyOverheadMinorUnits = 0): MovementEvent {
  return {
    eventId: `k-${++seq}`, type: 'KIT_BUILD', tenantId: 't1', sku, occurredAt: at(day), timezone: 'UTC', quantity, unit: 'EA',
    components: components.map((c) => ({ ...c, unit: 'EA' })), assemblyOverheadMinorUnits
  };
}

const opening: CostLayerSnapshot[] = [
  {
    layerId: 'OPEN-A', tenantId: 't1', sku: 'A', receivedAt: '2025-12-31T00:00:00.000Z', timezone: 'UTC',
    originalQuantity: '4', remainingQuantity: '4', baseUnit: 'EA', unitCostMinorUnits: 90,
    remainingValueMinorUnits: 360, currency: 'USD', metadata: { expiresAt: '2026-06-01T00:00:00.000Z' }
  }
];

/**
 * Opening + Receipts + Returns + Net Adjustments = COGS + Ending Inventory,
 * as documented in ACCOUNTING_NOTES.md section 2.
 */
function expectRollForward(input: ValuationInput, ledger: ValuationLedger): void {
  const openingValue = input.openingLayers.reduce((s, l) => s + l.remainingValueMinorUnits, 0);
  const t = ledger.totals;
  expect(openingValue + t.totalReceiptsMinorUnits + t.totalReturnsMinorUnits + t.totalAdjustmentsMinorUnits).toBe(
    t.totalCogsMinorUnits + t.totalEndingValueMinorUnits
  );
  const sumOfBalances = ledger.endingBalances.reduce((s, b) => s + b.totalValueMinorUnits, 0);
  expect(sumOfBalances).toBe(t.totalEndingValueMinorUnits);
}

interface Scenario {
  readonly name: string;
  readonly openingLayers?: CostLayerSnapshot[];
  readonly policyExtra?: Partial<ValuationPolicyConfigProps>;
  /** Defaults to all methods. */
  readonly methods?: readonly ValuationMethod[];
  readonly events: () => MovementEvent[];
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'receipts and issues with odd-cent rounding',
    events: () => [receipt('A', 1, 3, 101), receipt('A', 2, 7, 133), issue('A', 3, 4), issue('A', 4, '2.5')]
  },
  {
    name: 'opening layers plus issues',
    openingLayers: opening,
    events: () => [receipt('A', 1, 6, 150), issue('A', 2, 7)]
  },
  {
    name: 'negative adjustment (shrink)',
    events: () => [receipt('A', 1, 10, 100), receipt('A', 2, 5, 120), issue('A', 3, 3), adjust('A', 4, -2)]
  },
  {
    name: 'positive adjustment (found stock)',
    events: () => [receipt('A', 1, 10, 100), issue('A', 2, 4), adjust('A', 3, 3, 95)]
  },
  {
    name: 'returns restored to the original layer',
    // Weighted average merges receipt layers into a pool, so there is no original layer to return to.
    methods: ['FIFO', 'LIFO', 'FEFO'],
    events: () => [receipt('A', 1, 10, 100), issue('A', 2, 10), ret('A', 3, 2, { targetLayerId: `RCPT-r-${seq - 1}` })]
  },
  {
    name: 'returns as a new layer',
    policyExtra: { returnRestockStrategy: 'NEW_LAYER' },
    events: () => [receipt('A', 1, 10, 100), issue('A', 2, 6), ret('A', 3, 2), ret('A', 4, 1, { unitCostMinorUnits: 77 })]
  },
  {
    name: 'kit build with assembly overhead, then kit issued',
    events: () => [
      receipt('C1', 1, 10, 100),
      receipt('C2', 1, 6, 333),
      kit('KIT', 2, 2, [{ sku: 'C1', quantity: 4 }, { sku: 'C2', quantity: 3 }], 250),
      issue('KIT', 3, 1),
      issue('C1', 4, 2)
    ]
  },
  {
    name: 'everything combined across several SKUs',
    openingLayers: opening,
    policyExtra: { returnRestockStrategy: 'NEW_LAYER' },
    events: () => [
      receipt('A', 1, 5, 120),
      receipt('B', 1, 8, 45),
      issue('A', 2, 6),
      adjust('B', 2, -1),
      adjust('A', 3, 2, 110),
      ret('A', 3, 1),
      kit('KIT', 4, 1, [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 3 }], 99),
      issue('KIT', 5, 1),
      adjust('B', 6, -4)
    ]
  },
  {
    name: 'negative inventory: oversell then settle with a receipt at a different cost',
    policyExtra: { allowNegativeInventory: true },
    events: () => [receipt('A', 1, 2, 100), issue('A', 2, 5), issue('A', 3, 1), receipt('A', 4, 10, 130), issue('A', 5, 2)]
  },
  {
    name: 'negative inventory: partial settlement across two receipts',
    policyExtra: { allowNegativeInventory: true },
    events: () => [receipt('A', 1, 1, 101), issue('A', 2, 7), receipt('A', 3, 2, 117), receipt('A', 4, 9, 89)]
  },
  {
    name: 'negative inventory: settled by positive adjustment, return and kit build',
    policyExtra: { allowNegativeInventory: true, returnRestockStrategy: 'NEW_LAYER' },
    events: () => [
      receipt('A', 1, 1, 100),
      issue('A', 2, 4),
      adjust('A', 3, 1, 105),
      ret('A', 4, 1, { unitCostMinorUnits: 97 }),
      receipt('C1', 4, 3, 50),
      receipt('KIT', 4, 1, 400),
      issue('KIT', 5, 3),
      kit('KIT', 6, 3, [{ sku: 'C1', quantity: 6 }], 30),
      receipt('A', 7, 5, 111),
      receipt('C1', 8, 10, 55)
    ]
  },
  {
    name: 'negative inventory: shrink past zero',
    policyExtra: { allowNegativeInventory: true },
    events: () => [receipt('A', 1, 3, 100), adjust('A', 2, -5), receipt('A', 3, 4, 125)]
  }
];

describe('roll-forward identity: Opening + Receipts + Returns + Net Adjustments = COGS + Ending', () => {
  for (const scenario of SCENARIOS) {
    for (const method of scenario.methods ?? METHODS) {
      it(`${scenario.name} [${method}]`, () => {
        const input: ValuationInput = {
          policy: policy(method, scenario.policyExtra),
          openingLayers: scenario.openingLayers ?? [],
          events: scenario.events()
        };
        expectRollForward(input, calculateValuation(input));
      });
    }
  }
});

describe('negative adjustments', () => {
  it('reports shrink as a negative net adjustment, not as COGS', () => {
    const ledger = calculateValuation({
      policy: policy('FIFO'),
      openingLayers: [],
      events: [receipt('A', 1, 10, 100), issue('A', 2, 3), adjust('A', 3, -2)]
    });
    expect(ledger.totals.totalCogsMinorUnits).toBe(300);
    expect(ledger.totals.totalAdjustmentsMinorUnits).toBe(-200);
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(500);
  });

  it('keeps per-SKU diff COGS consistent with total COGS when shrink is present', () => {
    const baseline: ValuationInput = {
      policy: policy('FIFO'),
      openingLayers: [],
      events: [receipt('A', 1, 10, 100), receipt('A', 2, 10, 200), issue('A', 3, 5), adjust('A', 4, -2)]
    };
    const diff = diffValuations(baseline, { ...baseline, policy: policy('LIFO') });
    const skuCogsDelta = diff.skuDiffs.reduce((s, d) => s + d.cogsDeltaMinorUnits, 0);
    expect(skuCogsDelta).toBe(diff.cogsDeltaMinorUnits);
    expect(diff.cogsDeltaMinorUnits).toBe(500);
  });
});

describe('kit builds', () => {
  it('counts only assembly overhead as new value entering inventory', () => {
    const ledger = calculateValuation({
      policy: policy('FIFO'),
      openingLayers: [],
      events: [receipt('C1', 1, 10, 100), kit('KIT', 2, 1, [{ sku: 'C1', quantity: 4 }], 50)]
    });
    expect(ledger.totals.totalReceiptsMinorUnits).toBe(1050);
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(1050);
    const kitLine = ledger.lineItems.find((l) => l.eventType === 'KIT_BUILD');
    expect(kitLine?.receiptValueMinorUnits).toBe(450);
  });
});

describe('allowNegativeInventory', () => {
  it('still rejects overselling when the flag is off (default)', () => {
    expect(() =>
      calculateValuation({ policy: policy('FIFO'), openingLayers: [], events: [receipt('A', 1, 2, 100), issue('A', 2, 3)] })
    ).toThrowError(/Insufficient stock/);
  });

  it('issues past zero at the last known cost and carries a negative balance', () => {
    const ledger = calculateValuation({
      policy: policy('FIFO', { allowNegativeInventory: true }),
      openingLayers: [],
      events: [receipt('A', 1, 2, 100), issue('A', 2, 5)]
    });
    const line = ledger.lineItems[1]!;
    expect(line.cogsMinorUnits).toBe(500);
    expect(line.depletions.map((d) => d.layerId)).toEqual(['RCPT-' + ledger.lineItems[0]!.eventId, 'NEGATIVE:t1:A']);
    expect(line.depletions[1]?.quantityDepleted).toBe('3');
    expect(line.depletions[1]?.remainingQuantityAfter).toBe('-3');
    const balance = ledger.endingBalances[0]!;
    expect(balance.quantityOnHand).toBe('-3');
    expect(balance.totalValueMinorUnits).toBe(-300);
    expect(balance.layers).toEqual([]);
  });

  it('settles the negative balance from the next inflow and books the cost difference to COGS', () => {
    const ledger = calculateValuation({
      policy: policy('FIFO', { allowNegativeInventory: true }),
      openingLayers: [],
      events: [receipt('A', 1, 2, 100), issue('A', 2, 5), receipt('A', 3, 10, 130)]
    });
    const settle = ledger.lineItems[2]!;
    // 3 units owed at 100 provisional = 300; settled with 3 @ 130 = 390 -> 90 variance
    expect(settle.receiptValueMinorUnits).toBe(1300);
    expect(settle.cogsMinorUnits).toBe(90);
    expect(ledger.totals.totalCogsMinorUnits).toBe(590);
    const balance = ledger.endingBalances[0]!;
    expect(balance.quantityOnHand).toBe('7');
    expect(balance.totalValueMinorUnits).toBe(910);
    expect(ledger.auditTrail.some((a) => a.action === 'NEGATIVE_BALANCE_SETTLED')).toBe(true);
  });

  it('allows kit components to go negative', () => {
    const ledger = calculateValuation({
      policy: policy('WEIGHTED_AVERAGE', { allowNegativeInventory: true }),
      openingLayers: [],
      events: [receipt('C1', 1, 1, 100), kit('KIT', 2, 1, [{ sku: 'C1', quantity: 3 }])]
    });
    const c1 = ledger.endingBalances.find((b) => b.sku === 'C1')!;
    expect(c1.quantityOnHand).toBe('-2');
    expect(c1.totalValueMinorUnits).toBe(-200);
    expect(ledger.endingBalances.find((b) => b.sku === 'KIT')?.totalValueMinorUnits).toBe(300);
  });

  it('rejects going negative when there is no cost history for the SKU', () => {
    expect(() =>
      calculateValuation({ policy: policy('FIFO', { allowNegativeInventory: true }), openingLayers: [], events: [issue('A', 1, 1)] })
    ).toThrowError(/no cost basis/i);
  });
});
