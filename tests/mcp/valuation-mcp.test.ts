import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/infrastructure/mcp/index.js';
import { calculateValuation, diffValuations, type MovementEvent } from '../../src/index.js';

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
    expect(structured.policyDecisionDiff).toEqual({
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
});
