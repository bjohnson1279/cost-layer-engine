import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ValuationEngine } from '../../src/domain/services/ValuationEngine.js';
import { InsufficientStockError } from '../../src/domain/errors.js';
import type { MovementEvent, ValuationInput } from '../../src/domain/types.js';

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('ValuationEngine Domain Behavior', () => {
  const engine = new ValuationEngine();

  const risingCostEvents: MovementEvent[] = [
    {
      eventId: 'evt-r1',
      type: 'RECEIPT',
      tenantId: 'tenant-a',
      sku: 'WIDGET-1',
      occurredAt: '2026-01-01T10:00:00.000Z',
      timezone: 'America/Denver',
      quantity: 10,
      unit: 'EA',
      unitCostMinorUnits: 1000,
      layerId: 'layer-1',
      lotNumber: 'LOT-001'
    },
    {
      eventId: 'evt-r2',
      type: 'RECEIPT',
      tenantId: 'tenant-a',
      sku: 'WIDGET-1',
      occurredAt: '2026-01-05T10:00:00.000Z',
      timezone: 'America/Denver',
      quantity: 10,
      unit: 'EA',
      unitCostMinorUnits: 2000,
      layerId: 'layer-2',
      lotNumber: 'LOT-002'
    },
    {
      eventId: 'evt-i1',
      type: 'ISSUE',
      tenantId: 'tenant-a',
      sku: 'WIDGET-1',
      occurredAt: '2026-01-10T15:00:00.000Z',
      timezone: 'America/Denver',
      quantity: 15,
      unit: 'EA'
    }
  ];

  it('diverges COGS and ending inventory correctly between FIFO and LIFO', () => {
    const fifo = engine.calculate({
      policy: {
        policyId: 'fifo-usd',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: risingCostEvents
    });

    const lifo = engine.calculate({
      policy: {
        policyId: 'lifo-usd',
        method: 'LIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: risingCostEvents
    });

    // FIFO: 10 @ $10 + 5 @ $20 = $200 COGS, 5 @ $20 = $100 ending
    expect(fifo.totals.totalCogsMinorUnits).toBe(20000);
    expect(fifo.totals.totalEndingValueMinorUnits).toBe(10000);

    // LIFO: 10 @ $20 + 5 @ $10 = $250 COGS, 5 @ $10 = $50 ending
    expect(lifo.totals.totalCogsMinorUnits).toBe(25000);
    expect(lifo.totals.totalEndingValueMinorUnits).toBe(5000);

    // Verify partial split on second depletion
    const fifoIssue = fifo.lineItems.find((i) => i.eventId === 'evt-i1');
    expect(fifoIssue?.depletions).toHaveLength(2);
    expect(fifoIssue?.depletions[0]?.partialSplit).toBe(false);
    expect(fifoIssue?.depletions[1]?.partialSplit).toBe(true);
    expect(fifoIssue?.depletions[1]?.remainingQuantityAfter).toBe('5');
  });

  it('supports FEFO expiry-aware ordering regardless of receipt timestamp', () => {
    const ledger = engine.calculate({
      policy: {
        policyId: 'fefo-usd',
        method: 'FEFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN',
        fefoMissingExpiryBehavior: 'LAST'
      },
      openingLayers: [],
      events: [
        {
          eventId: 'r-1',
          type: 'RECEIPT',
          tenantId: 't1',
          sku: 'MILK',
          occurredAt: '2026-01-01T08:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 300,
          layerId: 'L-LATE-EXP',
          expiresAt: '2026-03-01T00:00:00.000Z'
        },
        {
          eventId: 'r-2',
          type: 'RECEIPT',
          tenantId: 't1',
          sku: 'MILK',
          occurredAt: '2026-01-02T08:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 400,
          layerId: 'L-SOON-EXP',
          expiresAt: '2026-02-01T00:00:00.000Z'
        },
        {
          eventId: 'i-1',
          type: 'ISSUE',
          tenantId: 't1',
          sku: 'MILK',
          occurredAt: '2026-01-05T08:00:00.000Z',
          timezone: 'UTC',
          quantity: 6,
          unit: 'EA'
        }
      ]
    });

    expect(ledger.totals.totalCogsMinorUnits).toBe(2400); // 6 @ 400 from L-SOON-EXP
    const issue = ledger.lineItems.find((i) => i.eventId === 'i-1');
    expect(issue?.depletions[0]?.layerId).toBe('L-SOON-EXP');
  });

  it('computes moving WEIGHTED_AVERAGE valuation accurately', () => {
    const ledger = engine.calculate({
      policy: {
        policyId: 'wac-usd',
        method: 'WEIGHTED_AVERAGE',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: risingCostEvents
    });

    // Pool: 10 @ 1000 + 10 @ 2000 = 20 units for 30000 minor units (1500/unit)
    // Issue 15 -> 22500 COGS, 5 remaining -> 7500 ending
    expect(ledger.totals.totalCogsMinorUnits).toBe(22500);
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(7500);
  });

  it('enforces strict multi-tenant SKU isolation', () => {
    const input: ValuationInput = {
      policy: {
        policyId: 'fifo-mt',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: [
        {
          eventId: 'r-a',
          type: 'RECEIPT',
          tenantId: 'tenant-A',
          sku: 'SHARED-SKU',
          occurredAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 5,
          unit: 'EA',
          unitCostMinorUnits: 1000
        },
        {
          eventId: 'r-b',
          type: 'RECEIPT',
          tenantId: 'tenant-B',
          sku: 'SHARED-SKU',
          occurredAt: '2026-01-01T01:00:00.000Z',
          timezone: 'UTC',
          quantity: 100,
          unit: 'EA',
          unitCostMinorUnits: 500
        },
        {
          eventId: 'i-a',
          type: 'ISSUE',
          tenantId: 'tenant-A',
          sku: 'SHARED-SKU',
          occurredAt: '2026-01-02T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 6,
          unit: 'EA'
        }
      ]
    };

    expect(() => engine.calculate(input)).toThrow(InsufficientStockError);
  });

  it('rolls up component COGS and overhead during KIT_BUILD and depletes finished kit', () => {
    const ledger = engine.calculate({
      policy: {
        policyId: 'fifo-kit',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: [
        {
          eventId: 'r-bolt',
          type: 'RECEIPT',
          tenantId: 't1',
          sku: 'BOLT',
          occurredAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 20,
          unit: 'EA',
          unitCostMinorUnits: 50
        },
        {
          eventId: 'r-plate',
          type: 'RECEIPT',
          tenantId: 't1',
          sku: 'PLATE',
          occurredAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 500
        },
        {
          eventId: 'kb-1',
          type: 'KIT_BUILD',
          tenantId: 't1',
          sku: 'ASSEMBLY-KIT',
          occurredAt: '2026-01-02T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 2,
          unit: 'EA',
          assemblyOverheadMinorUnits: 300,
          layerId: 'L-KIT-1',
          components: [
            { sku: 'BOLT', quantity: 8, unit: 'EA' }, // 8 * 50 = 400
            { sku: 'PLATE', quantity: 2, unit: 'EA' } // 2 * 500 = 1000
          ]
        },
        {
          eventId: 'i-kit',
          type: 'ISSUE',
          tenantId: 't1',
          sku: 'ASSEMBLY-KIT',
          occurredAt: '2026-01-03T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 1,
          unit: 'EA'
        }
      ]
    });

    // Kit total build value = 400 + 1000 + 300 = 1700 for 2 kits -> 850 per kit
    const kitBuildLine = ledger.lineItems.find((l) => l.eventId === 'kb-1');
    expect(kitBuildLine?.receiptValueMinorUnits).toBe(1700);
    expect(kitBuildLine?.kitComponents).toHaveLength(2);

    const kitIssueLine = ledger.lineItems.find((l) => l.eventId === 'i-kit');
    expect(kitIssueLine?.cogsMinorUnits).toBe(850);
  });

  it('supports RETURN_TO_LAYER vs NEW_LAYER restock strategies', () => {
    const baseEvents: MovementEvent[] = [
      {
        eventId: 'r1',
        type: 'RECEIPT',
        tenantId: 't1',
        sku: 'SKU-R',
        occurredAt: '2026-01-01T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 5,
        unit: 'EA',
        unitCostMinorUnits: 1000,
        layerId: 'L-OLD'
      },
      {
        eventId: 'r2',
        type: 'RECEIPT',
        tenantId: 't1',
        sku: 'SKU-R',
        occurredAt: '2026-01-02T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 5,
        unit: 'EA',
        unitCostMinorUnits: 2000,
        layerId: 'L-NEW'
      },
      {
        eventId: 'i1',
        type: 'ISSUE',
        tenantId: 't1',
        sku: 'SKU-R',
        occurredAt: '2026-01-03T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 5,
        unit: 'EA'
      },
      {
        eventId: 'ret1',
        type: 'RETURN',
        tenantId: 't1',
        sku: 'SKU-R',
        occurredAt: '2026-01-04T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 2,
        unit: 'EA',
        targetLayerId: 'L-OLD',
        unitCostMinorUnits: 1000
      },
      {
        eventId: 'i2',
        type: 'ISSUE',
        tenantId: 't1',
        sku: 'SKU-R',
        occurredAt: '2026-01-05T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 2,
        unit: 'EA'
      }
    ];

    // RETURN_TO_LAYER restores L-OLD (received Jan 1), so FIFO depletes L-OLD first on i2 (2 @ 1000 = 2000)
    const returnToLayer = engine.calculate({
      policy: {
        policyId: 'p-rtl',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN',
        returnRestockStrategy: 'RETURN_TO_LAYER'
      },
      openingLayers: [],
      events: baseEvents
    });

    // NEW_LAYER creates a Jan 4 layer, so FIFO depletes L-NEW (Jan 2) first on i2 (2 @ 2000 = 4000)
    const newLayer = engine.calculate({
      policy: {
        policyId: 'p-nl',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN',
        returnRestockStrategy: 'NEW_LAYER'
      },
      openingLayers: [],
      events: baseEvents
    });

    const rtlIssue2 = returnToLayer.lineItems.find((l) => l.eventId === 'i2');
    const nlIssue2 = newLayer.lineItems.find((l) => l.eventId === 'i2');

    expect(rtlIssue2?.cogsMinorUnits).toBe(2000);
    expect(nlIssue2?.cogsMinorUnits).toBe(4000);
  });

  it('normalizes UoM across receipts and issues', () => {
    const ledger = engine.calculate({
      policy: {
        policyId: 'fifo-uom',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN',
        uomConversions: {
          'SODA': {
            baseUnit: 'EA',
            conversions: { EA: 1, SIXPACK: 6, CASE: 24 }
          }
        }
      },
      openingLayers: [],
      events: [
        {
          eventId: 'r-case',
          type: 'RECEIPT',
          tenantId: 't1',
          sku: 'SODA',
          occurredAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 1,
          unit: 'CASE',
          unitCostMinorUnits: 100 // 100 minor units per base unit (EA)
        },
        {
          eventId: 'i-pack',
          type: 'ISSUE',
          tenantId: 't1',
          sku: 'SODA',
          occurredAt: '2026-01-02T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 2,
          unit: 'SIXPACK'
        }
      ]
    });

    expect(ledger.totals.totalCogsMinorUnits).toBe(1200); // 12 EA @ 100
    expect(ledger.endingBalances[0]?.quantityOnHand).toBe('12');
  });

  it('produces idempotent deterministic SHA-256 statementId and computes retroactive diffs', () => {
    const baselineInput: ValuationInput = {
      policy: {
        policyId: 'fifo-usd',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: risingCostEvents
    };

    const run1 = engine.calculate(baselineInput);
    const run2 = engine.calculate(baselineInput);
    expect(run1.statementId).toMatch(/^[a-f0-9]{64}$/);
    expect(run1.correlationId).toMatch(/^[a-f0-9]{64}$/);
    expect(run1).toEqual(run2);

    const revisedInput: ValuationInput = {
      ...baselineInput,
      policy: {
        ...baselineInput.policy,
        policyId: 'lifo-usd',
        method: 'LIFO'
      }
    };

    const diff = engine.diff(baselineInput, revisedInput);
    expect(diff.policyChanged).toBe(true);
    expect(diff.cogsDeltaMinorUnits).toBe(5000); // 25000 - 20000
    expect(diff.endingValueDeltaMinorUnits).toBe(-5000); // 5000 - 10000
    expect(diff.diffId).toMatch(/^[a-f0-9]{64}$/);
  });

  it('enforces domain purity: zero DB, ORM, HTTP, or filesystem imports inside src/domain/', () => {
    const domainDir = resolve(process.cwd(), 'src/domain');
    const files = collectTsFiles(domainDir);
    expect(files.length).toBeGreaterThan(0);

    const forbiddenPatterns = [
      /from\s+['"]@modelcontextprotocol/,
      /from\s+['"]fastify/,
      /from\s+['"]@fastify/,
      /from\s+['"]node:fs/,
      /from\s+['"]fs['"]/,
      /from\s+['"]node:http/,
      /from\s+['"]http['"]/,
      /from\s+['"]prisma/,
      /from\s+['"]@prisma/,
      /from\s+['"]typeorm/,
      /from\s+['"]drizzle/,
      /from\s+['"]pg['"]/,
      /from\s+['"]mysql/,
      /from\s+['"]sqlite/
    ];

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(content, `Forbidden import matched ${pattern} in ${file}`).not.toMatch(pattern);
      }
    }
  });
});
