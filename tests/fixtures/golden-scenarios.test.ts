import { describe, expect, it } from 'vitest';
import {
  calculateValuation,
  diffValuations,
  listValuationPolicies,
  DomainInvariantError,
  type ReceiptMovementEvent,
  type ValuationInput
} from '../../src/index.js';

describe('Golden Fixtures & Boundary Scenarios', () => {
  it('handles 3-layer partial depletion, opening snapshot, adjustments, and penny-exact conservation', () => {
    const input: ValuationInput = {
      correlationId: 'golden-3layer-001',
      policy: {
        policyId: 'pol-golden-fifo',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [
        {
          layerId: 'OPEN-1',
          tenantId: 'acme',
          sku: 'COFFEE-BEANS',
          receivedAt: '2025-12-20T00:00:00.000Z',
          timezone: 'America/Denver',
          originalQuantity: '4',
          remainingQuantity: '4',
          baseUnit: 'EA',
          unitCostMinorUnits: 1200,
          remainingValueMinorUnits: 4800,
          currency: 'USD',
          metadata: { lotNumber: 'LOT-DEC' }
        }
      ],
      events: [
        {
          eventId: 'rcpt-1',
          type: 'RECEIPT',
          tenantId: 'acme',
          sku: 'COFFEE-BEANS',
          occurredAt: '2026-01-02T09:00:00.000Z',
          timezone: 'America/Denver',
          quantity: 6,
          unit: 'EA',
          unitCostMinorUnits: 1500,
          layerId: 'L-JAN-1'
        },
        {
          eventId: 'rcpt-2',
          type: 'RECEIPT',
          tenantId: 'acme',
          sku: 'COFFEE-BEANS',
          occurredAt: '2026-01-05T09:00:00.000Z',
          timezone: 'America/Denver',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 1800,
          layerId: 'L-JAN-2'
        },
        {
          eventId: 'issue-span-3',
          type: 'ISSUE',
          tenantId: 'acme',
          sku: 'COFFEE-BEANS',
          occurredAt: '2026-01-08T14:30:00.000Z',
          timezone: 'America/Denver',
          quantity: 13,
          unit: 'EA'
        },
        {
          eventId: 'adj-shrink',
          type: 'ADJUSTMENT',
          tenantId: 'acme',
          sku: 'COFFEE-BEANS',
          occurredAt: '2026-01-09T18:00:00.000Z',
          timezone: 'America/Denver',
          quantityDelta: -2,
          unit: 'EA',
          reason: 'Cycle count shrinkage'
        }
      ]
    };

    const ledger = calculateValuation(input);

    // Opening: 4 @ 1200 = 4800
    // Receipts: 6 @ 1500 = 9000, 10 @ 1800 = 18000 (total receipts = 27000)
    // Issue 13: 4 @ 1200 (4800) + 6 @ 1500 (9000) + 3 @ 1800 (5400) = 19200
    // Adj -2: 2 @ 1800 = 3600
    // Ending: 5 @ 1800 = 9000
    // Accounting identity: Opening (4800) + Receipts (27000) + Net Adjustments (-3600)
    //   === COGS (19200) + Ending (9000)
    expect(ledger.totals.totalReceiptsMinorUnits).toBe(27000);
    expect(ledger.totals.totalCogsMinorUnits).toBe(19200);
    expect(ledger.totals.totalAdjustmentsMinorUnits).toBe(-3600);
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(9000);
    expect(
      4800 + ledger.totals.totalReceiptsMinorUnits + ledger.totals.totalAdjustmentsMinorUnits
    ).toBe(ledger.totals.totalCogsMinorUnits + ledger.totals.totalEndingValueMinorUnits);

    const spanIssue = ledger.lineItems.find((i) => i.eventId === 'issue-span-3');
    expect(spanIssue?.depletions).toHaveLength(3);
    expect(spanIssue?.depletions[0]?.partialSplit).toBe(false);
    expect(spanIssue?.depletions[1]?.partialSplit).toBe(false);
    expect(spanIssue?.depletions[2]?.partialSplit).toBe(true);
    expect(spanIssue?.depletions[2]?.remainingQuantityAfter).toBe('7');
  });

  it('computes retroactive movement edit diffs when a historical receipt cost is corrected', () => {
    const baseline: ValuationInput = {
      policy: {
        policyId: 'pol-fifo',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: [
        {
          eventId: 'r1',
          type: 'RECEIPT',
          tenantId: 't1',
          sku: 'PUMP',
          occurredAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 5000
        },
        {
          eventId: 'i1',
          type: 'ISSUE',
          tenantId: 't1',
          sku: 'PUMP',
          occurredAt: '2026-01-03T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 4,
          unit: 'EA'
        }
      ]
    };

    // Retroactive invoice correction: r1 unit cost was actually 5500 minor units
    const revised: ValuationInput = {
      ...baseline,
      events: [
        {
          ...(baseline.events[0] as ReceiptMovementEvent),
          type: 'RECEIPT',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 5500
        },
        baseline.events[1]!
      ]
    };

    const diff = diffValuations(baseline, revised);
    expect(diff.policyChanged).toBe(false);
    expect(diff.cogsDeltaMinorUnits).toBe(2000); // 4 * +500
    expect(diff.endingValueDeltaMinorUnits).toBe(3000); // 6 * +500
    expect(diff.eventDiffs.find((e) => e.eventId === 'i1')?.status).toBe('MODIFIED');
  });

  it('rejects missing expiresAt under FEFO when fefoMissingExpiryBehavior is REJECT', () => {
    expect(() =>
      calculateValuation({
        policy: {
          policyId: 'pol-fefo-strict',
          method: 'FEFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN',
          fefoMissingExpiryBehavior: 'REJECT'
        },
        openingLayers: [],
        events: [
          {
            eventId: 'r1',
            type: 'RECEIPT',
            tenantId: 't1',
            sku: 'SERUM',
            occurredAt: '2026-01-01T00:00:00.000Z',
            timezone: 'UTC',
            quantity: 5,
            unit: 'EA',
            unitCostMinorUnits: 1000,
            expiresAt: '2026-06-01T00:00:00.000Z'
          },
          {
            eventId: 'r2',
            type: 'RECEIPT',
            tenantId: 't1',
            sku: 'SERUM',
            occurredAt: '2026-01-02T00:00:00.000Z',
            timezone: 'UTC',
            quantity: 5,
            unit: 'EA',
            unitCostMinorUnits: 1000
          },
          {
            eventId: 'i1',
            type: 'ISSUE',
            tenantId: 't1',
            sku: 'SERUM',
            occurredAt: '2026-01-03T00:00:00.000Z',
            timezone: 'UTC',
            quantity: 2,
            unit: 'EA'
          }
        ]
      })
    ).toThrow(DomainInvariantError);
  });

  it('exposes all four data-driven policies via listValuationPolicies()', () => {
    const policies = listValuationPolicies();
    const methods = policies.map((p) => p.method);
    expect(methods).toEqual(['FIFO', 'LIFO', 'FEFO', 'WEIGHTED_AVERAGE']);
  });
});
