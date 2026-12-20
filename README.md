# cost-layer-engine

A pure, deterministic, stateless TypeScript/Node.js cost-layer inventory valuation engine built with **Domain-Driven Design (DDD)** and **strict Test-Driven Development (TDD)**.

## Features

- **Zero infrastructure coupling in `src/domain/`**: No DB, ORM, HTTP, or filesystem imports.
- **Data-driven valuation policies**: `FIFO`, `LIFO`, `FEFO` (expiry-aware), and `WEIGHTED_AVERAGE` dispatched via `POLICY_REGISTRY`.
- **Safe monetary arithmetic**: Integer minor units (`minorUnits`) with `decimal.js` (`HALF_EVEN` / `HALF_UP`) and zero penny drift on full depletion.
- **Full movement lifecycle**: `RECEIPT`, `ISSUE`, `RETURN` (`RETURN_TO_LAYER` vs `NEW_LAYER`), `ADJUSTMENT`, and `KIT_BUILD` (component roll-up + assembly overhead).
- **UoM normalization**: Exact decimal conversion factors per SKU.
- **Multi-tenant SKU isolation**: Strict `(tenantId, sku)` partitioning.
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
