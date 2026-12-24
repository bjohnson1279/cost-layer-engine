import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/infrastructure/http/server.js';

describe('Fastify HTTP API Integration (/api/v1)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/v1/health returns ok status', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/health'
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('cost-layer-engine');
  });

  it('GET /api/v1/policies returns registered valuation methods', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/policies'
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.policies).toHaveLength(4);
    expect(body.policies.map((p: { method: string }) => p.method)).toEqual([
      'FIFO',
      'LIFO',
      'FEFO',
      'WEIGHTED_AVERAGE'
    ]);
  });

  it('serves OpenAPI spec at /docs/json', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/docs/json'
    });

    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.info.title).toBe('Cost Layer Engine API');
  });

  it('POST /api/v1/valuations/calculate calculates deterministic FIFO ledger', async () => {
    const payload = {
      policy: {
        policyId: 'http-fifo',
        method: 'FIFO',
        currency: 'USD',
        roundingMode: 'HALF_EVEN'
      },
      openingLayers: [],
      events: [
        {
          eventId: 'e1',
          type: 'RECEIPT',
          tenantId: 't-http',
          sku: 'SKU-A',
          occurredAt: '2026-02-01T12:00:00.000Z',
          timezone: 'America/Chicago',
          quantity: 10,
          unit: 'EA',
          unitCostMinorUnits: 1000
        },
        {
          eventId: 'e2',
          type: 'ISSUE',
          tenantId: 't-http',
          sku: 'SKU-A',
          occurredAt: '2026-02-02T12:00:00.000Z',
          timezone: 'America/Chicago',
          quantity: 4,
          unit: 'EA'
        }
      ]
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/valuations/calculate',
      payload
    });

    expect(res.statusCode).toBe(200);
    const ledger = res.json();
    expect(ledger.statementId).toMatch(/^[a-f0-9]{64}$/);
    expect(ledger.totals.totalCogsMinorUnits).toBe(4000);
    expect(ledger.totals.totalEndingValueMinorUnits).toBe(6000);
    expect(ledger.auditTrail.length).toBeGreaterThanOrEqual(2);
  });

  it('POST /api/v1/valuations/batch evaluates multiple independent requests', async () => {
    const events = [
      {
        eventId: 'r1',
        type: 'RECEIPT',
        tenantId: 't1',
        sku: 'X',
        occurredAt: '2026-01-01T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 5,
        unit: 'EA',
        unitCostMinorUnits: 100
      },
      {
        eventId: 'r2',
        type: 'RECEIPT',
        tenantId: 't1',
        sku: 'X',
        occurredAt: '2026-01-02T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 5,
        unit: 'EA',
        unitCostMinorUnits: 200
      },
      {
        eventId: 'i1',
        type: 'ISSUE',
        tenantId: 't1',
        sku: 'X',
        occurredAt: '2026-01-03T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 5,
        unit: 'EA'
      }
    ];

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/valuations/batch',
      payload: {
        requests: [
          {
            policy: { policyId: 'b-fifo', method: 'FIFO', currency: 'USD', roundingMode: 'HALF_EVEN' },
            openingLayers: [],
            events
          },
          {
            policy: { policyId: 'b-lifo', method: 'LIFO', currency: 'USD', roundingMode: 'HALF_EVEN' },
            openingLayers: [],
            events
          }
        ]
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results).toHaveLength(2);
    expect(body.results[0].ledger.totals.totalCogsMinorUnits).toBe(500);
    expect(body.results[1].ledger.totals.totalCogsMinorUnits).toBe(1000);
  });

  it('POST /api/v1/valuations/diff computes policy-change delta', async () => {
    const events = [
      {
        eventId: 'r1',
        type: 'RECEIPT',
        tenantId: 't1',
        sku: 'X',
        occurredAt: '2026-01-01T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 10,
        unit: 'EA',
        unitCostMinorUnits: 1000
      },
      {
        eventId: 'r2',
        type: 'RECEIPT',
        tenantId: 't1',
        sku: 'X',
        occurredAt: '2026-01-02T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 10,
        unit: 'EA',
        unitCostMinorUnits: 2000
      },
      {
        eventId: 'i1',
        type: 'ISSUE',
        tenantId: 't1',
        sku: 'X',
        occurredAt: '2026-01-03T00:00:00.000Z',
        timezone: 'UTC',
        quantity: 10,
        unit: 'EA'
      }
    ];

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/valuations/diff',
      payload: {
        baseline: {
          policy: { policyId: 'p1', method: 'FIFO', currency: 'USD', roundingMode: 'HALF_EVEN' },
          openingLayers: [],
          events
        },
        revised: {
          policy: { policyId: 'p2', method: 'LIFO', currency: 'USD', roundingMode: 'HALF_EVEN' },
          openingLayers: [],
          events
        }
      }
    });

    expect(res.statusCode).toBe(200);
    const diff = res.json();
    expect(diff.policyChanged).toBe(true);
    expect(diff.cogsDeltaMinorUnits).toBe(10000);
    expect(diff.endingValueDeltaMinorUnits).toBe(-10000);
  });

  it('returns 400 RFC 7807 Problem Details on schema validation error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/valuations/calculate',
      payload: {
        policy: {
          policyId: 'bad',
          method: 'INVALID_METHOD',
          currency: 'US',
          roundingMode: 'HALF_EVEN'
        },
        events: []
      }
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(400);
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.errors)).toBe(true);
  });

  it('returns 422 RFC 7807 Problem Details on insufficient stock domain error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/valuations/calculate',
      payload: {
        policy: {
          policyId: 'fifo-strict',
          method: 'FIFO',
          currency: 'USD',
          roundingMode: 'HALF_EVEN'
        },
        openingLayers: [],
        events: [
          {
            eventId: 'i-short',
            type: 'ISSUE',
            tenantId: 't1',
            sku: 'EMPTY-SKU',
            occurredAt: '2026-01-01T00:00:00.000Z',
            timezone: 'UTC',
            quantity: 5,
            unit: 'EA'
          }
        ]
      }
    });

    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(422);
    expect(body.code).toBe('INSUFFICIENT_STOCK');
    expect(body.details.sku).toBe('EMPTY-SKU');
  });

  it('accepts warehouses and transfers, and rejects a transfer that uses warehouseId', async () => {
    const base = { tenantId: 't-wh', sku: 'SKU-A', timezone: 'UTC', unit: 'EA' };
    const events = [
      { ...base, eventId: 'r1', type: 'RECEIPT' as const, occurredAt: '2026-01-01T00:00:00.000Z', warehouseId: 'EAST', quantity: 5, unitCostMinorUnits: 100 },
      { ...base, eventId: 'x1', type: 'TRANSFER' as const, occurredAt: '2026-01-02T00:00:00.000Z', fromWarehouseId: 'EAST', toWarehouseId: 'WEST', quantity: 2 }
    ];
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const post = (body: unknown) =>
      app.inject({ method: 'POST', url: '/api/v1/valuations/calculate', payload: body as Record<string, unknown> });

    const ok = await post({ policy, events });
    expect(ok.statusCode).toBe(200);
    expect(
      ok.json().endingBalances.map((b: { warehouseId: string; totalValueMinorUnits: number }) => [b.warehouseId, b.totalValueMinorUnits])
    ).toEqual([['EAST', 300], ['WEST', 200]]);

    const bad = await post({ policy, events: [events[0], { ...events[1], warehouseId: 'EAST' }] });
    expect(bad.statusCode).toBe(400);
  });

  it('accepts landed cost and its ending layers, and rejects a stray sku or a mixed target', async () => {
    const base = { tenantId: 't-lc', timezone: 'UTC' };
    const events = [
      { ...base, eventId: 'r1', type: 'RECEIPT' as const, sku: 'SKU-A', occurredAt: '2026-01-01T00:00:00.000Z', quantity: 4, unit: 'EA', unitCostMinorUnits: 100 },
      { ...base, eventId: 'f1', type: 'LANDED_COST' as const, occurredAt: '2026-01-02T00:00:00.000Z', amountMinorUnits: 80, chargeType: 'FREIGHT', targets: [{ eventId: 'r1' }] }
    ];
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const post = (body: unknown) =>
      app.inject({ method: 'POST', url: '/api/v1/valuations/calculate', payload: body as Record<string, unknown> });

    const ok = await post({ policy, events });
    expect(ok.statusCode).toBe(200);
    const [balance] = ok.json().endingBalances;
    expect(balance.totalValueMinorUnits).toBe(480);

    const next = await post({ policy, openingLayers: balance.layers, events: [] });
    expect(next.json().endingBalances[0].layers).toEqual(balance.layers);

    for (const change of [{ sku: 'SKU-A' }, { targets: [{ eventId: 'r1', sku: 'SKU-A', layerId: 'RCPT-r1' }] }, { amountMinorUnits: 0 }]) {
      expect((await post({ policy, events: [events[0], { ...events[1], ...change }] })).statusCode).toBe(400);
    }
    const missing = await post({ policy, events: [events[1]] });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().code).toBe('LANDED_COST_TARGET_NOT_FOUND');
  });

  it('accepts a write-down and its ending layers, and rejects a negative or misspelled value', async () => {
    const base = { tenantId: 't-wd', sku: 'SKU-A', timezone: 'UTC' };
    const events = [
      { ...base, eventId: 'r1', type: 'RECEIPT' as const, occurredAt: '2026-01-01T00:00:00.000Z', quantity: 4, unit: 'EA', unitCostMinorUnits: 100 },
      { ...base, eventId: 'w1', type: 'WRITE_DOWN' as const, occurredAt: '2026-01-02T00:00:00.000Z', netRealizableUnitValueMinorUnits: 62.5, reason: 'Damaged' }
    ];
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const post = (body: unknown) =>
      app.inject({ method: 'POST', url: '/api/v1/valuations/calculate', payload: body as Record<string, unknown> });

    const ok = await post({ policy, events });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().totals).toMatchObject({ totalWriteDownsMinorUnits: 150, totalEndingValueMinorUnits: 250 });
    const [balance] = ok.json().endingBalances;

    const next = await post({ policy, openingLayers: balance.layers, events: [] });
    expect(next.json().endingBalances[0].layers).toEqual(balance.layers);

    for (const change of [{ netRealizableUnitValueMinorUnits: -1 }, { quantity: 2 }]) {
      expect((await post({ policy, events: [events[0], { ...events[1], ...change }] })).statusCode).toBe(400);
    }
    const missing = await post({ policy, events: [events[1]] });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().code).toBe('WRITE_DOWN_STOCK_NOT_FOUND');
  });

  it('closes a period and opens the next one from the close', async () => {
    const base = { tenantId: 't-pc', sku: 'SKU-A', timezone: 'UTC', quantity: 4, unit: 'EA' };
    const policy = { policyId: 'p', method: 'FIFO' as const, currency: 'USD', roundingMode: 'HALF_EVEN' as const };
    const post = (body: unknown) =>
      app.inject({ method: 'POST', url: '/api/v1/valuations/calculate', payload: body as Record<string, unknown> });
    const period = { periodId: '2026-01', closesAt: '2026-02-01T00:00:00Z' };

    const jan = await post({
      policy, period,
      events: [{ ...base, eventId: 'r1', type: 'RECEIPT', occurredAt: '2026-01-01T00:00:00.000Z', unitCostMinorUnits: 100 }]
    });
    expect(jan.statusCode).toBe(200);
    const previousClose = jan.json().periodClose;
    expect(previousClose.totals.endingValueMinorUnits).toBe(400);

    const issue = { ...base, eventId: 'i1', type: 'ISSUE', occurredAt: '2026-02-01T00:00:00.000Z' };
    const feb = await post({ policy, previousClose, events: [issue] });
    expect(feb.json().totals).toMatchObject({ totalCogsMinorUnits: 400, totalEndingValueMinorUnits: 0 });

    const late = await post({ policy, previousClose, events: [{ ...issue, occurredAt: '2026-01-31T23:59:59.000Z' }] });
    expect(late.statusCode).toBe(422);
    expect(late.json().code).toBe('PERIOD_CLOSED');

    expect((await post({ policy, period: { ...period, endsAt: period.closesAt }, events: [] })).statusCode).toBe(400);
    expect((await post({ policy, previousClose: { ...previousClose, note: 'x' }, events: [] })).statusCode).toBe(400);
  });
});
