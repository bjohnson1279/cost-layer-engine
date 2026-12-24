# cost-layer-engine

A pure, deterministic, stateless TypeScript/Node.js cost-layer inventory valuation engine built with **Domain-Driven Design (DDD)** and **strict Test-Driven Development (TDD)**.

## Features

- **Zero infrastructure coupling in `src/domain/`**: No DB, ORM, HTTP, or filesystem imports.
- **Data-driven valuation policies**: `FIFO`, `LIFO`, `FEFO` (expiry-aware), and `WEIGHTED_AVERAGE` dispatched via `POLICY_REGISTRY`.
- **Safe monetary arithmetic**: Integer minor units (`minorUnits`) with `decimal.js` (`HALF_EVEN` / `HALF_UP`) and zero penny drift on full depletion.
- **Full movement lifecycle**: `RECEIPT`, `ISSUE`, `RETURN` (`RETURN_TO_LAYER` vs `NEW_LAYER`), `ADJUSTMENT`, `KIT_BUILD` (component roll-up + assembly overhead), `TRANSFER` between warehouses, `LANDED_COST` (freight, duty, and other charges), and `WRITE_DOWN` to net realizable value.
- **Period close**: Close a period with a roll-forward per SKU and warehouse, lock it, and open the next one from the close.
- **Warehouses**: Optional `warehouseId` on movements and layers; each warehouse keeps its own layers, average cost, and ending balance.
- **UoM normalization**: Exact decimal conversion factors per SKU.
- **Multi-tenant SKU isolation**: Strict `(tenantId, sku, warehouseId)` partitioning.
- **Deterministic auditability**: SHA-256 `statementId` / `correlationId`, full `AuditEntry[]` trail, and retroactive movement / policy-change `diff()`.
- **Dual delivery**: Embed in-process via `src/index.ts` or run as a Fastify HTTP microservice with OpenAPI docs at `/docs` and RFC 7807 `application/problem+json` error responses.

## Quick Start

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Library Usage

```ts
import { calculateValuation, diffValuations } from 'cost-layer-engine';

const ledger = calculateValuation({
  policy: {
    policyId: 'fifo-usd',
    method: 'FIFO',
    currency: 'USD',
    roundingMode: 'HALF_EVEN'
  },
  openingLayers: [],
  events: [
    {
      eventId: 'rcpt-1',
      type: 'RECEIPT',
      tenantId: 'tenant-1',
      sku: 'WIDGET-1',
      occurredAt: '2026-01-01T10:00:00.000Z',
      timezone: 'America/Denver',
      quantity: 10,
      unit: 'EA',
      unitCostMinorUnits: 1000
    },
    {
      eventId: 'iss-1',
      type: 'ISSUE',
      tenantId: 'tenant-1',
      sku: 'WIDGET-1',
      occurredAt: '2026-01-02T10:00:00.000Z',
      timezone: 'America/Denver',
      quantity: 4,
      unit: 'EA'
    }
  ]
});
```

### Warehouses and transfers

Add `warehouseId` to any movement or opening layer to track stock per warehouse, and use `TRANSFER` to move it:

```ts
{
  eventId: 'xfer-1',
  type: 'TRANSFER',
  tenantId: 'tenant-1',
  sku: 'WIDGET-1',
  occurredAt: '2026-01-03T10:00:00.000Z',
  timezone: 'America/Denver',
  fromWarehouseId: 'EAST', // omit to move stock that has no warehouse yet
  toWarehouseId: 'WEST',
  quantity: 4,
  unit: 'EA'
}
```

`endingBalances` then has one entry per `(tenantId, sku, warehouseId)`. Without `warehouseId`, inputs and results are the same as before. See section 8 of [ACCOUNTING_NOTES.md](./ACCOUNTING_NOTES.md).

### Landed cost

Use `LANDED_COST` to add freight, duty, or other charges to stock that was already received or transferred. One charge can cover several receipts, transfers, and SKUs:

```ts
{
  eventId: 'freight-1',
  type: 'LANDED_COST',
  tenantId: 'tenant-1',
  occurredAt: '2026-01-05T10:00:00.000Z',
  timezone: 'America/Denver',
  amountMinorUnits: 12500,
  chargeType: 'FREIGHT',
  allocateBy: 'VALUE', // or 'QUANTITY', or 'WEIGHT' with a weight on each target
  targets: [
    { eventId: 'rcpt-1' }, // a RECEIPT
    { eventId: 'xfer-1' }, // a TRANSFER: only the units it moved
    { sku: 'WIDGET-2', layerId: 'RCPT-rcpt-9' } // a layer, e.g. from openingLayers
  ]
}
```

Units still on hand take their share into inventory. The share of units already sold goes to COGS. See section 9 of [ACCOUNTING_NOTES.md](./ACCOUNTING_NOTES.md).

### Write-downs

Use `WRITE_DOWN` when stock is worth less than it cost. Give the net realizable value of one base unit, and any stock on hand carried above it is lowered to it:

```ts
{
  eventId: 'nrv-1',
  type: 'WRITE_DOWN',
  tenantId: 'tenant-1',
  sku: 'WIDGET-1',
  occurredAt: '2026-01-31T23:59:59.000Z',
  timezone: 'America/Denver',
  warehouseId: 'EAST', // omit for stock that has no warehouse
  netRealizableUnitValueMinorUnits: 700,
  layerId: 'RCPT-rcpt-1', // optional: only this layer, e.g. a damaged lot
  reason: 'Discontinued'
}
```

The loss is reported in `totals.totalWriteDownsMinorUnits`, separate from COGS. Values are never written back up. See section 10 of [ACCOUNTING_NOTES.md](./ACCOUNTING_NOTES.md).

### Period close

Add `period` to close a period. The ledger then has a `periodClose`; store it, and pass it back unchanged as `previousClose` to open the next period:

```ts
const january = calculateValuation({
  policy,
  openingLayers: [],
  events: januaryEvents,
  period: { periodId: '2026-01', closesAt: '2026-02-01T07:00:00Z' } // midnight in Denver
});

const february = calculateValuation({
  policy,
  openingLayers: [], // already in the close
  previousClose: january.periodClose,
  events: februaryEvents,
  period: { periodId: '2026-02', closesAt: '2026-03-01T07:00:00Z' }
});
```

`periodClose.rollForward` shows how each SKU and warehouse got from its opening value to its ending value. A movement dated before the previous close is rejected with `PERIOD_CLOSED`. The same fields work in the HTTP and MCP requests. See section 11 of [ACCOUNTING_NOTES.md](./ACCOUNTING_NOTES.md).

## HTTP API (`/api/v1`)

- `GET /api/v1/health`
- `GET /api/v1/policies`
- `POST /api/v1/valuations/calculate`
- `POST /api/v1/valuations/batch`
- `POST /api/v1/valuations/diff`
- `GET /docs` (Swagger UI) & `GET /docs/json` (OpenAPI 3.1)

## MCP Server (Read-Only)

Build and launch the stateless `stdio` MCP server:

```bash
npm run build
npm run mcp
```

Exposed read-only tools (`readOnlyHint: true`, `destructiveHint: false`):
- `list_valuation_policies`
- `simulate_cost_layer_valuation`
- `simulate_kit_cogs`
- `diff_valuation_scenarios`

### Client Configuration Examples

**VS Code (`.vscode/mcp.json`)**:
```json
{
  "servers": {
    "cost-layer-engine": {
      "type": "stdio",
      "command": "node",
      "args": ["dist/infrastructure/mcp/server.js"]
    }
  }
}
```

**Claude Code (`~/.claude.json` or `.mcp.json`)**:
```json
{
  "mcpServers": {
    "cost-layer-engine": {
      "command": "node",
      "args": ["/absolute/path/to/cost-layer-engine/dist/infrastructure/mcp/server.js"]
    }
  }
}
```

**Gemini CLI (`~/.gemini/settings.json`)**:
```json
{
  "mcpServers": {
    "cost-layer-engine": {
      "command": "node",
      "args": ["/absolute/path/to/cost-layer-engine/dist/infrastructure/mcp/server.js"]
    }
  }
}
```

See [ACCOUNTING_NOTES.md](./ACCOUNTING_NOTES.md) for accounting disclaimers and precision details.
