import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/infrastructure/mcp/index.js';
import {
  calculateValuation,
  diffValuations,
  type CostLayerSnapshot,
  type MovementEvent
} from '../../src/index.js';

interface SkuWidgetFixture {
  tenantId: string;
  sku: string;
  currency: string;
  timezone: string;
  openingLayers: CostLayerSnapshot[];
  events: MovementEvent[];
}

const skuWidget01Fixture: SkuWidgetFixture = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/sku-widget-01.json'), 'utf8')
);

describe('Cost Layer Engine MCP Server (in-memory transport)', () => {
  let client: Client;
  let closeAll: () => Promise<void>;

  beforeEach(async () => {
    const server = createMcpServer({ maxEvents: 25, maxOpeningLayers: 25 });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    closeAll = async () => {
      await client.close();
      await server.close();
    };
  });

  afterEach(async () => {
    await closeAll();
  });

  it('registers all four read-only, non-destructive tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([
      'diff_valuation_scenarios',
      'list_valuation_policies',
      'simulate_cost_layer_valuation',
      'simulate_kit_cogs'
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, `${tool.name} readOnlyHint`).toBe(true);
      expect(tool.annotations?.destructiveHint, `${tool.name} destructiveHint`).toBe(false);
    }
  });

  it('list_valuation_policies returns FIFO, LIFO, FEFO, and WEIGHTED_AVERAGE', async () => {
    const result = await client.callTool({
      name: 'list_valuation_policies',
      arguments: {}
    });

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      policies: Array<{ method: string }>;
      roundingModes: string[];
    };
    expect(structured.policies.map((p) => p.method)).toEqual([
      'FIFO',
      'LIFO',
      'FEFO',
      'WEIGHTED_AVERAGE'
    ]);
    expect(structured.roundingModes).toEqual(['HALF_EVEN', 'HALF_UP']);
    expect(result.content).toHaveLength(1);
  });

  it('simulate_cost_layer_valuation verifies FIFO vs LIFO divergence, partial layer splits, audit traces, and library parity', async () => {
    const events: MovementEvent[] = [
      {
        eventId: 'r1',
        type: 'RECEIPT',
        tenantId: 'tenant-1',
        sku: 'WIDGET-1',
        occurredAt: '2026-01-01T10:00:00.000Z',
        timezone: 'America/Denver',
        quantity: 10,
        unit: 'EA',
        unitCostMinorUnits: 1000,
        layerId: 'L-1'
      },
      {
        eventId: 'r2',
        type: 'RECEIPT',
        tenantId: 'tenant-1',
        sku: 'WIDGET-1',
        occurredAt: '2026-01-05T10:00:00.000Z',
        timezone: 'America/Denver',
        quantity: 10,
        unit: 'EA',
        unitCostMinorUnits: 2000,
        layerId: 'L-2'
      },
      {
        eventId: 'i1',
        type: 'ISSUE',
        tenantId: 'tenant-1',
        sku: 'WIDGET-1',
        occurredAt: '2026-01-10T15:00:00.000Z',
        timezone: 'America/Denver',
        quantity: 15,
        unit: 'EA'
      }
    ];

    const fifoInput = {
      policy: {
        policyId: 'mcp-fifo',
        method: 'FIFO' as const,
        currency: 'USD',
        roundingMode: 'HALF_EVEN' as const
      },
      openingLayers: [],
      events
    };

    const lifoInput = {
      policy: {
        policyId: 'mcp-lifo',
        method: 'LIFO' as const,
        currency: 'USD',
        roundingMode: 'HALF_EVEN' as const
      },
      openingLayers: [],
      events
    };

    const fifoRes = await client.callTool({
      name: 'simulate_cost_layer_valuation',
      arguments: fifoInput
    });
    const lifoRes = await client.callTool({
      name: 'simulate_cost_layer_valuation',
      arguments: lifoInput
    });

    expect(fifoRes.isError).not.toBe(true);
    expect(lifoRes.isError).not.toBe(true);

    const fifoStructured = fifoRes.structuredContent as {
      statementId: string;
      correlationId: string;
      cogsMinor: number;
      endingInventoryMinor: number;
      layerDeltas: Array<{ layerId: string; partialSplit: boolean; remainingQuantityAfter: string }>;
      auditEntries: Array<{ action: string }>;
    };
    const lifoStructured = lifoRes.structuredContent as {
      statementId: string;
      cogsMinor: number;
      endingInventoryMinor: number;
    };

    // Exact FIFO vs LIFO divergence
    expect(fifoStructured.cogsMinor).toBe(20000);
    expect(fifoStructured.endingInventoryMinor).toBe(10000);
    expect(lifoStructured.cogsMinor).toBe(25000);
    expect(lifoStructured.endingInventoryMinor).toBe(5000);

    // Partial layer split + audit trace
    expect(fifoStructured.layerDeltas).toHaveLength(2);
    expect(fifoStructured.layerDeltas[1]?.partialSplit).toBe(true);
    expect(fifoStructured.layerDeltas[1]?.remainingQuantityAfter).toBe('5');
    expect(fifoStructured.auditEntries.length).toBeGreaterThanOrEqual(4);

    // Byte-for-byte parity with in-process library
    const directLedger = calculateValuation(fifoInput);
    expect(fifoStructured.statementId).toBe(directLedger.statementId);
    expect(fifoStructured.correlationId).toBe(directLedger.correlationId);
  });

  it('simulate_kit_cogs verifies UoM conversions, component roll-ups, and shortage reporting', async () => {
    const okRes = await client.callTool({
      name: 'simulate_kit_cogs',
      arguments: {
        policy: {
          policyId: 'kit-fifo',
          method: 'FIFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN',
          uomConversions: {
            BOLT: { baseUnit: 'EA', conversions: { EA: 1, BOX: 12 } },
            PLATE: { baseUnit: 'EA', conversions: { EA: 1 } },
            'ASSEMBLY-KIT': { baseUnit: 'EA', conversions: { EA: 1 } }
          }
        },
        openingLayers: [],
        componentReceipts: [
          {
            eventId: 'r-bolt',
            type: 'RECEIPT',
            tenantId: 't1',
            sku: 'BOLT',
            occurredAt: '2026-01-01T00:00:00.000Z',
            timezone: 'UTC',
            quantity: 2,
            unit: 'BOX', // 24 EA @ 50 = 1200
            unitCostMinorUnits: 50
          },
          {
            eventId: 'r-plate',
            type: 'RECEIPT',
            tenantId: 't1',
            sku: 'PLATE',
            occurredAt: '2026-01-01T00:00:00.000Z',
            timezone: 'UTC',
            quantity: 5,
            unit: 'EA',
            unitCostMinorUnits: 500
          }
        ],
        kitBuild: {
          eventId: 'kb-1',
          type: 'KIT_BUILD',
          tenantId: 't1',
          sku: 'ASSEMBLY-KIT',
          occurredAt: '2026-01-02T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 2,
          unit: 'EA',
          assemblyOverheadMinorUnits: 200,
          components: [
            { sku: 'BOLT', quantity: 10, unit: 'EA' }, // 10 * 50 = 500
            { sku: 'PLATE', quantity: 2, unit: 'EA' } // 2 * 500 = 1000
          ]
        },
        kitIssue: {
          eventId: 'ki-1',
          type: 'ISSUE',
          tenantId: 't1',
          sku: 'ASSEMBLY-KIT',
          occurredAt: '2026-01-03T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 1,
          unit: 'EA'
        }
      }
    });

    expect(okRes.isError).not.toBe(true);
    const structured = okRes.structuredContent as {
      kitBuildValueMinor: number;
      cogsMinor: number;
      componentRollups: Array<{ componentSku: string; totalCostMinorUnits: number }>;
    };
    // 500 + 1000 + 200 overhead = 1700 for 2 kits -> 850 COGS for 1 kit issued
    expect(structured.kitBuildValueMinor).toBe(1700);
    expect(structured.cogsMinor).toBe(850);
    expect(structured.componentRollups).toHaveLength(2);

    // Shortage reporting
    const shortageRes = await client.callTool({
      name: 'simulate_kit_cogs',
      arguments: {
        policy: {
          policyId: 'kit-short',
          method: 'FIFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN'
        },
        openingLayers: [],
        componentReceipts: [],
        kitBuild: {
          eventId: 'kb-short',
          type: 'KIT_BUILD',
          tenantId: 't1',
          sku: 'ASSEMBLY-KIT',
          occurredAt: '2026-01-02T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 1,
          unit: 'EA',
          components: [{ sku: 'MISSING-PART', quantity: 5, unit: 'EA' }]
        }
      }
    });

    expect(shortageRes.isError).toBe(true);
    const errText = (shortageRes.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(errText).toContain('INSUFFICIENT_STOCK');
    expect(errText).toContain('MISSING-PART');
  });

  it('diff_valuation_scenarios verifies retroactive edits and policyDecisionDiff output', async () => {
    const baseline = {
      policy: {
        policyId: 'diff-fifo',
        method: 'FIFO' as const,
        currency: 'USD',
        roundingMode: 'HALF_EVEN' as const
      },
      openingLayers: [],
      events: [
        {
          eventId: 'r1',
          type: 'RECEIPT' as const,
          tenantId: 't1',
          sku: 'PUMP',
          occurredAt: '2026-01-01T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 1000
        },
        {
          eventId: 'r2',
          type: 'RECEIPT' as const,
          tenantId: 't1',
          sku: 'PUMP',
          occurredAt: '2026-01-02T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 2000
        },
        {
          eventId: 'i1',
          type: 'ISSUE' as const,
          tenantId: 't1',
          sku: 'PUMP',
          occurredAt: '2026-01-03T00:00:00.000Z',
          timezone: 'UTC',
          quantity: 10,
          unit: 'EA'
        }
      ]
    };

    const revised = {
      ...baseline,
      policy: {
        ...baseline.policy,
        policyId: 'diff-lifo',
        method: 'LIFO' as const
      }
    };

    const res = await client.callTool({
      name: 'diff_valuation_scenarios',
      arguments: { baseline, revised }
    });

    expect(res.isError).not.toBe(true);
    const structured = res.structuredContent as {
      diffId: string;
      baselineStatementId: string;
      revisedStatementId: string;
      cogsMinor: number;
      endingInventoryMinor: number;
      policyDecisionDiff: {
        policyChanged: boolean;
        baselineMethod: string;
        revisedMethod: string;
      };
      auditEntries: unknown[];
    };

    const directDiff = diffValuations(baseline, revised);
    expect(structured.diffId).toBe(directDiff.diffId);
    expect(structured.baselineStatementId).toBe(directDiff.baselineStatementId);
    expect(structured.revisedStatementId).toBe(directDiff.revisedStatementId);
    expect(structured.cogsMinor).toBe(10000);
    expect(structured.endingInventoryMinor).toBe(-10000);
    expect(structured.policyDecisionDiff).toMatchObject({
      policyChanged: true,
      baselineMethod: 'FIFO',
      revisedMethod: 'LIFO'
    });
    expect(structured.auditEntries.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects offset-less ISO timestamps, malformed quantities, and oversized batches with structured tool errors', async () => {
    // 1. Offset-less ISO timestamp
    const badTimestamp = await client.callTool({
      name: 'simulate_cost_layer_valuation',
      arguments: {
        policy: {
          policyId: 'p1',
          method: 'FIFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN'
        },
        openingLayers: [],
        events: [
          {
            eventId: 'e1',
            type: 'RECEIPT',
            tenantId: 't1',
            sku: 'SKU-1',
            occurredAt: '2026-01-01T10:00:00',
            timezone: 'UTC',
            quantity: 5,
            unit: 'EA',
            unitCostMinorUnits: 100
          }
        ]
      }
    });
    expect(badTimestamp.isError).toBe(true);

    // 2. Malformed quantity
    const badQty = await client.callTool({
      name: 'simulate_cost_layer_valuation',
      arguments: {
        policy: {
          policyId: 'p1',
          method: 'FIFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN'
        },
        openingLayers: [],
        events: [
          {
            eventId: 'e1',
            type: 'RECEIPT',
            tenantId: 't1',
            sku: 'SKU-1',
            occurredAt: '2026-01-01T10:00:00.000Z',
            timezone: 'UTC',
            quantity: 'not-a-number',
            unit: 'EA',
            unitCostMinorUnits: 100
          }
        ]
      }
    });
    expect(badQty.isError).toBe(true);

    // 3. Oversized event batch (> configured maxEvents of 25)
    const oversizedEvents = Array.from({ length: 26 }, (_, idx) => ({
      eventId: `e-${idx}`,
      type: 'RECEIPT',
      tenantId: 't1',
      sku: 'SKU-1',
      occurredAt: '2026-01-01T10:00:00.000Z',
      timezone: 'UTC',
      quantity: 1,
      unit: 'EA',
      unitCostMinorUnits: 100
    }));

    const oversizedRes = await client.callTool({
      name: 'simulate_cost_layer_valuation',
      arguments: {
        policy: {
          policyId: 'p1',
          method: 'FIFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN'
        },
        openingLayers: [],
        events: oversizedEvents
      }
    });
    expect(oversizedRes.isError).toBe(true);
    const oversizedText = (oversizedRes.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(oversizedText).toContain('BATCH_LIMIT_EXCEEDED');
  });

  describe('SKU-WIDGET-01 Scenarios', () => {
    it('simulate_cost_layer_valuation with FIFO matches exact COGS (7000), layer balances (3/5/5 = 13 EA), and audit traces', async () => {
      const res = await client.callTool({
        name: 'simulate_cost_layer_valuation',
        arguments: {
          policy: {
            policyId: 'widget-fifo',
            method: 'FIFO',
            currency: skuWidget01Fixture.currency,
            roundingMode: 'HALF_EVEN'
          },
          openingLayers: skuWidget01Fixture.openingLayers,
          events: skuWidget01Fixture.events
        }
      });

      expect(res.isError).not.toBe(true);
      const structured = res.structuredContent as {
        statementId: string;
        correlationId: string;
        cogsMinor: number;
        endingInventoryMinor: number;
        endingBalances: Array<{
          sku: string;
          quantityOnHand: string;
          layers: Array<{ layerId: string; remainingQuantity: string }>;
        }>;
        auditEntries: Array<{ action: string; layerId: string | null }>;
      };

      expect(structured.cogsMinor).toBe(7000);
      expect(structured.endingInventoryMinor).toBe(19000);

      const balance = structured.endingBalances.find((b) => b.sku === 'SKU-WIDGET-01');
      expect(balance?.quantityOnHand).toBe('13');

      const remainingByLayer = Object.fromEntries(
        (balance?.layers ?? []).map((l) => [l.layerId, l.remainingQuantity])
      );
      expect(remainingByLayer).toEqual({
        'lot-2026-11-01': '3',
        'lot-2026-11-15': '5',
        'mov-01': '5'
      });

      expect(structured.auditEntries.length).toBeGreaterThanOrEqual(4);
      expect(structured.auditEntries.some((a) => a.action === 'LAYER_PARTIAL_DEPLETION')).toBe(true);
    });

    it('simulate_cost_layer_valuation with LIFO matches exact COGS (11800) and layer balances (10/3/0 = 13 EA)', async () => {
      const res = await client.callTool({
        name: 'simulate_cost_layer_valuation',
        arguments: {
          policy: {
            policyId: 'widget-lifo',
            method: 'LIFO',
            currency: skuWidget01Fixture.currency,
            roundingMode: 'HALF_EVEN'
          },
          openingLayers: skuWidget01Fixture.openingLayers,
          events: skuWidget01Fixture.events
        }
      });

      expect(res.isError).not.toBe(true);
      const structured = res.structuredContent as {
        cogsMinor: number;
        endingInventoryMinor: number;
        endingBalances: Array<{
          sku: string;
          quantityOnHand: string;
          layers: Array<{ layerId: string; remainingQuantity: string }>;
        }>;
        layerDeltas: Array<{ layerId: string; quantityDepleted: string; remainingQuantityAfter: string }>;
      };

      expect(structured.cogsMinor).toBe(11800); // 5 * 1800 + 2 * 1400
      expect(structured.endingInventoryMinor).toBe(14200); // 10 * 1000 + 3 * 1400

      const balance = structured.endingBalances.find((b) => b.sku === 'SKU-WIDGET-01');
      expect(balance?.quantityOnHand).toBe('13');

      const remainingByLayer = Object.fromEntries(
        (balance?.layers ?? []).map((l) => [l.layerId, l.remainingQuantity])
      );
      expect(remainingByLayer).toEqual({
        'lot-2026-11-01': '10',
        'lot-2026-11-15': '3'
      });
      // mov-01 fully depleted to 0
      const mov01Depletion = structured.layerDeltas.find((d) => d.layerId === 'mov-01');
      expect(mov01Depletion?.quantityDepleted).toBe('5');
      expect(mov01Depletion?.remainingQuantityAfter).toBe('0');
    });

    it('diff_valuation_scenarios compares FIFO vs LIFO on SKU-WIDGET-01 with includeAuditDiff: true', async () => {
      const res = await client.callTool({
        name: 'diff_valuation_scenarios',
        arguments: {
          includeAuditDiff: true,
          baseline: {
            policy: {
              policyId: 'widget-fifo',
              method: 'FIFO',
              currency: skuWidget01Fixture.currency,
              roundingMode: 'HALF_EVEN'
            },
            openingLayers: skuWidget01Fixture.openingLayers,
            events: skuWidget01Fixture.events
          },
          revised: {
            policy: {
              policyId: 'widget-lifo',
              method: 'LIFO',
              currency: skuWidget01Fixture.currency,
              roundingMode: 'HALF_EVEN'
            },
            openingLayers: skuWidget01Fixture.openingLayers,
            events: skuWidget01Fixture.events
          }
        }
      });

      expect(res.isError).not.toBe(true);
      const structured = res.structuredContent as {
        cogsDeltaMinor: number;
        endingInventoryDeltaMinor: number;
        skuDiffs: Array<{
          sku: string;
          baselineEndingQuantity: string;
          revisedEndingQuantity: string;
          endingQuantityDelta: string;
        }>;
        policyDecisionDiff: {
          policyChanged: boolean;
          baselineMethod: string;
          revisedMethod: string;
          summary: string;
        };
        auditDiff?: unknown[];
      };

      expect(structured.cogsDeltaMinor).toBe(4800);
      expect(structured.endingInventoryDeltaMinor).toBe(-4800);

      const widgetDiff = structured.skuDiffs.find((s) => s.sku === 'SKU-WIDGET-01');
      expect(widgetDiff?.baselineEndingQuantity).toBe('13');
      expect(widgetDiff?.revisedEndingQuantity).toBe('13');
      expect(widgetDiff?.endingQuantityDelta).toBe('0');

      expect(structured.policyDecisionDiff.policyChanged).toBe(true);
      expect(structured.policyDecisionDiff.baselineMethod).toBe('FIFO');
      expect(structured.policyDecisionDiff.revisedMethod).toBe('LIFO');
      expect(structured.policyDecisionDiff.summary).toContain('FIFO');
      expect(structured.policyDecisionDiff.summary).toContain('LIFO');
      expect(structured.auditDiff?.length).toBeGreaterThanOrEqual(1);
    });

    it('simulate_kit_cogs rolls up SKU-WIDGET-01 with BOX -> EA UoM conversion and reports shortages cleanly', async () => {
      // Consumes 1.5 BOX (= 6 EA @ 1000 from lot-2026-11-01 = 6000) + 2 EA fastener @ 250 (= 500) + 500 overhead = 7000 for 2 kits -> 3500 unit cost
      const res = await client.callTool({
        name: 'simulate_kit_cogs',
        arguments: {
          policy: {
            policyId: 'widget-kit-fifo',
            method: 'FIFO',
            currency: 'USD',
            roundingMode: 'HALF_EVEN',
            uomConversions: {
              'SKU-WIDGET-01': { baseUnit: 'EA', conversions: { EA: 1, BOX: 4 } },
              'SKU-FASTENER-01': { baseUnit: 'EA', conversions: { EA: 1 } },
              'KIT-WIDGET-BUNDLE': { baseUnit: 'EA', conversions: { EA: 1 } }
            }
          },
          openingLayers: skuWidget01Fixture.openingLayers,
          componentReceipts: [
            {
              eventId: 'rcpt-fastener',
              type: 'RECEIPT',
              tenantId: skuWidget01Fixture.tenantId,
              sku: 'SKU-FASTENER-01',
              occurredAt: '2026-11-18T15:00:00Z',
              timezone: skuWidget01Fixture.timezone,
              quantity: 10,
              unit: 'EA',
              unitCostMinorUnits: 250
            }
          ],
          kitBuild: {
            eventId: 'kb-widget-01',
            type: 'KIT_BUILD',
            tenantId: skuWidget01Fixture.tenantId,
            sku: 'KIT-WIDGET-BUNDLE',
            occurredAt: '2026-11-23T15:00:00Z',
            timezone: skuWidget01Fixture.timezone,
            quantity: 2,
            unit: 'EA',
            assemblyOverheadMinorUnits: 500,
            components: [
              { sku: 'SKU-WIDGET-01', quantity: '1.5', unit: 'BOX' },
              { sku: 'SKU-FASTENER-01', quantity: 2, unit: 'EA' }
            ]
          }
        }
      });

      expect(res.isError).not.toBe(true);
      const structured = res.structuredContent as {
        totalKitCostMinor: number;
        unitKitCostMinor: number;
        componentBreakdown: Array<{
          componentSku: string;
          quantityConsumed: string;
          totalCostMinorUnits: number;
        }>;
      };

      expect(structured.totalKitCostMinor).toBe(7000);
      expect(structured.unitKitCostMinor).toBe(3500);
      expect(structured.componentBreakdown).toHaveLength(2);
      expect(structured.componentBreakdown[0]).toMatchObject({
        componentSku: 'SKU-WIDGET-01',
        quantityConsumed: '6',
        totalCostMinorUnits: 6000
      });
      expect(structured.componentBreakdown[1]).toMatchObject({
        componentSku: 'SKU-FASTENER-01',
        quantityConsumed: '2',
        totalCostMinorUnits: 500
      });

      // Insufficient stock returns structured MCP tool error without throwing transport exception
      const shortage = await client.callTool({
        name: 'simulate_kit_cogs',
        arguments: {
          policy: {
            policyId: 'widget-kit-short',
            method: 'FIFO',
            currency: 'USD',
            roundingMode: 'HALF_EVEN',
            uomConversions: {
              'SKU-WIDGET-01': { baseUnit: 'EA', conversions: { EA: 1, BOX: 4 } },
              'KIT-WIDGET-BUNDLE': { baseUnit: 'EA', conversions: { EA: 1 } }
            }
          },
          openingLayers: skuWidget01Fixture.openingLayers, // 15 EA available
          componentReceipts: [],
          kitBuild: {
            eventId: 'kb-widget-short',
            type: 'KIT_BUILD',
            tenantId: skuWidget01Fixture.tenantId,
            sku: 'KIT-WIDGET-BUNDLE',
            occurredAt: '2026-11-23T15:00:00Z',
            timezone: skuWidget01Fixture.timezone,
            quantity: 1,
            unit: 'EA',
            components: [{ sku: 'SKU-WIDGET-01', quantity: 5, unit: 'BOX' }] // 20 EA > 15 EA
          }
        }
      });

      expect(shortage.isError).toBe(true);
      const parsedErr = JSON.parse(
        (shortage.content as Array<{ text: string }>)[0]?.text ?? '{}'
      ) as { error?: { code?: string; details?: { sku?: string } } };
      expect(parsedErr.error?.code).toBe('INSUFFICIENT_STOCK');
      expect(parsedErr.error?.details?.sku).toBe('SKU-WIDGET-01');
    });

    it('rejects offset-less ISO timestamps on openingLayers and guarantees deterministic idempotency across shuffled metadata key order', async () => {
      // Offset-less receivedAt on openingLayers
      const badLayerTimestamp = await client.callTool({
        name: 'simulate_cost_layer_valuation',
        arguments: {
          policy: {
            policyId: 'widget-fifo',
            method: 'FIFO',
            currency: 'USD',
            roundingMode: 'HALF_EVEN'
          },
          openingLayers: [
            {
              ...skuWidget01Fixture.openingLayers[0]!,
              receivedAt: '2026-11-01T15:00:00'
            }
          ],
          events: []
        }
      });
      expect(badLayerTimestamp.isError).toBe(true);

      // Deterministic idempotency across repeated calls and shuffled metadata key order
      const run1 = await client.callTool({
        name: 'simulate_cost_layer_valuation',
        arguments: {
          policy: {
            policyId: 'widget-fifo',
            method: 'FIFO',
            currency: 'USD',
            roundingMode: 'HALF_EVEN'
          },
          openingLayers: skuWidget01Fixture.openingLayers,
          events: skuWidget01Fixture.events
        }
      });

      const reorderedOpeningLayers = skuWidget01Fixture.openingLayers.map((layer) => ({
        currency: layer.currency,
        metadata: {
          receiptReference: layer.metadata.receiptReference,
          lotNumber: layer.metadata.lotNumber
        },
        remainingValueMinorUnits: layer.remainingValueMinorUnits,
        unitCostMinorUnits: layer.unitCostMinorUnits,
        baseUnit: layer.baseUnit,
        remainingQuantity: layer.remainingQuantity,
        originalQuantity: layer.originalQuantity,
        timezone: layer.timezone,
        receivedAt: layer.receivedAt,
        sku: layer.sku,
        tenantId: layer.tenantId,
        layerId: layer.layerId
      }));

      const run2 = await client.callTool({
        name: 'simulate_cost_layer_valuation',
        arguments: {
          events: skuWidget01Fixture.events,
          openingLayers: reorderedOpeningLayers,
          policy: {
            roundingMode: 'HALF_EVEN',
            currency: 'USD',
            method: 'FIFO',
            policyId: 'widget-fifo'
          }
        }
      });

      const s1 = run1.structuredContent as { statementId: string; correlationId: string };
      const s2 = run2.structuredContent as { statementId: string; correlationId: string };

      expect(s1.statementId).toMatch(/^[a-f0-9]{64}$/);
      expect(s1.statementId).toBe(s2.statementId);
      expect(s1.correlationId).toBe(s2.correlationId);
    });
  });

  it('simulate_cost_layer_valuation reports transfer deltas against the source warehouse', async () => {
    const base = { tenantId: 't-wh', sku: 'SKU-A', timezone: 'UTC', unit: 'EA' };
    const events = [
      { ...base, eventId: 'r1', type: 'RECEIPT' as const, occurredAt: '2026-01-01T00:00:00.000Z', warehouseId: 'EAST', quantity: 5, unitCostMinorUnits: 100 },
      { ...base, eventId: 'x1', type: 'TRANSFER' as const, occurredAt: '2026-01-02T00:00:00.000Z', fromWarehouseId: 'EAST', toWarehouseId: 'WEST', quantity: 2 }
    ];
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const result = await client.callTool({ name: 'simulate_cost_layer_valuation', arguments: { policy, events } });
    const structured = result.structuredContent as {
      layerDeltas: Array<{ eventId: string; warehouseId?: string; quantityDepleted: string }>;
    };
    expect(structured.layerDeltas.map((d) => [d.eventId, d.warehouseId, d.quantityDepleted])).toEqual([['x1', 'EAST', '2']]);
  });

  it('simulate_cost_layer_valuation accepts landed cost', async () => {
    const base = { tenantId: 't-lc', timezone: 'UTC' };
    const events = [
      { ...base, eventId: 'r1', type: 'RECEIPT' as const, sku: 'SKU-A', occurredAt: '2026-01-01T00:00:00.000Z', quantity: 4, unit: 'EA', unitCostMinorUnits: 100 },
      { ...base, eventId: 'f1', type: 'LANDED_COST' as const, occurredAt: '2026-01-02T00:00:00.000Z', amountMinorUnits: 80, chargeType: 'FREIGHT', targets: [{ eventId: 'r1' }] }
    ];
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const result = await client.callTool({ name: 'simulate_cost_layer_valuation', arguments: { policy, events } });
    expect(result.structuredContent).toMatchObject({ endingInventoryMinor: 480, cogsMinor: 0 });
  });

  it('reports write-downs in simulations and diffs', async () => {
    const base = { tenantId: 't-wd', sku: 'SKU-A', timezone: 'UTC' };
    const events = (value: number) => [
      { ...base, eventId: 'r1', type: 'RECEIPT' as const, occurredAt: '2026-01-01T00:00:00.000Z', quantity: 4, unit: 'EA', unitCostMinorUnits: 100 },
      { ...base, eventId: 'w1', type: 'WRITE_DOWN' as const, occurredAt: '2026-01-02T00:00:00.000Z', netRealizableUnitValueMinorUnits: value }
    ];
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const result = await client.callTool({ name: 'simulate_cost_layer_valuation', arguments: { policy, events: events(60) } });
    expect(result.structuredContent).toMatchObject({ endingInventoryMinor: 240, cogsMinor: 0, writeDownsMinor: 160 });
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('WriteDowns=160 minor units');

    const diff = await client.callTool({
      name: 'diff_valuation_scenarios',
      arguments: { baseline: { policy, events: events(60) }, revised: { policy, events: events(50) } }
    });
    expect(diff.structuredContent).toMatchObject({ writeDownDeltaMinor: 40, endingInventoryDeltaMinor: -40 });
    expect((diff.content as Array<{ text: string }>)[0]!.text).toContain('WriteDownDelta=40 minor units');
  });

  it('closes a period, and counts the layers of a previous close against the limit', async () => {
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const period = { periodId: '2026-01', closesAt: '2026-02-01T00:00:00Z' };
    const receipts = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        eventId: `r${i}`, type: 'RECEIPT' as const, tenantId: 't-pc', sku: 'SKU-A', timezone: 'UTC',
        occurredAt: '2026-01-01T00:00:00.000Z', quantity: 1, unit: 'EA', unitCostMinorUnits: 100
      }));
    const close = (count: number) =>
      client.callTool({
        name: 'simulate_cost_layer_valuation',
        arguments: { policy, period, events: receipts(count) }
      });
    const open = (previousClose: unknown) =>
      client.callTool({ name: 'simulate_cost_layer_valuation', arguments: { policy, previousClose, events: [] } });

    const jan = await close(2);
    expect((jan.content as Array<{ text: string }>)[0]!.text).toContain('Closed period "2026-01"');
    const small = (jan.structuredContent as { periodClose: unknown }).periodClose;
    expect((await open(small)).structuredContent).toMatchObject({ endingInventoryMinor: 200 });

    // The test server allows 25 opening layers.
    const large = calculateValuation({ policy, openingLayers: [], period, events: receipts(26) }).periodClose;
    const rejected = await open(large);
    expect(rejected.isError).toBe(true);
    expect((rejected.content as Array<{ text: string }>)[0]!.text).toContain('BATCH_LIMIT_EXCEEDED');
  });
});
