import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CalculateValuationUseCase } from '../../application/CalculateValuationUseCase.js';
import {
  CalculateValuationRequestSchema,
  CostLayerSnapshotSchema,
  DiffValuationRequestSchema,
  IssueMovementEventSchema,
  KitBuildMovementEventSchema,
  ReceiptMovementEventSchema,
  ValuationPolicyConfigSchema,
  type CalculateValuationRequest
} from '../../application/schemas.js';
import type { MovementEvent } from '../../domain/types.js';
import {
  formatKitCogsResult,
  formatPolicyCatalogResult,
  formatToolError,
  formatValuationDiffResult,
  formatValuationLedgerResult,
  McpBatchLimitError
} from './formatters.js';

export interface McpToolLimits {
  readonly maxEvents: number;
  readonly maxOpeningLayers: number;
}

export const DEFAULT_MCP_TOOL_LIMITS: McpToolLimits = Object.freeze({
  maxEvents: 1000,
  maxOpeningLayers: 500
});

export const DiffValuationMcpRequestSchema = DiffValuationRequestSchema.extend({
  includeAuditDiff: z.boolean().optional()
});

export const SimulateKitCogsRequestSchema = z.object({
  correlationId: z.string().trim().min(1).optional(),
  policy: ValuationPolicyConfigSchema,
  openingLayers: z.array(CostLayerSnapshotSchema).default([]),
  componentReceipts: z.array(ReceiptMovementEventSchema).default([]),
  kitBuild: KitBuildMovementEventSchema,
  kitIssue: IssueMovementEventSchema.optional()
});

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false
});

/** Opening layers given directly or inside a previous close. */
function openingLayerCount({ openingLayers, previousClose }: CalculateValuationRequest): number {
  return (previousClose?.balances ?? []).reduce(
    (sum, b) => sum + b.layers.length + b.soldOutLayers.length,
    openingLayers.length
  );
}

function assertWithinLimits(
  eventCount: number,
  openingLayerCount: number,
  limits: McpToolLimits,
  context: string
): void {
  if (eventCount > limits.maxEvents) {
    throw new McpBatchLimitError(
      `${context}: event count (${eventCount}) exceeds maximum allowed (${limits.maxEvents})`,
      { context, eventCount, maxEvents: limits.maxEvents }
    );
  }
  if (openingLayerCount > limits.maxOpeningLayers) {
    throw new McpBatchLimitError(
      `${context}: openingLayers count (${openingLayerCount}) exceeds maximum allowed (${limits.maxOpeningLayers})`,
      { context, openingLayerCount, maxOpeningLayers: limits.maxOpeningLayers }
    );
  }
}

export function registerValuationMcpTools(
  server: McpServer,
  useCase: CalculateValuationUseCase,
  limits: McpToolLimits = DEFAULT_MCP_TOOL_LIMITS
): void {
  server.registerTool(
    'list_valuation_policies',
    {
      title: 'List Valuation Policies',
      description:
        'List all supported stateless inventory cost-layer valuation policies (FIFO, LIFO, FEFO, WEIGHTED_AVERAGE), rounding modes, and restock strategies.',
      inputSchema: {},
      annotations: { ...READ_ONLY_ANNOTATIONS }
    },
    async () => {
      try {
        return formatPolicyCatalogResult(useCase.listPolicies());
      } catch (error) {
        return formatToolError(error);
      }
    }
  );

  server.registerTool(
    'simulate_cost_layer_valuation',
    {
      title: 'Simulate Cost Layer Valuation',
      description:
        'Run a deterministic, stateless cost-layer valuation over opening layers and movement events (RECEIPT, ISSUE, RETURN, ADJUSTMENT, KIT_BUILD, TRANSFER, LANDED_COST, WRITE_DOWN), optionally per warehouse. Give period to close a period, and pass the returned periodClose back unchanged as previousClose to open the next one.',
      inputSchema: CalculateValuationRequestSchema.shape,
      annotations: { ...READ_ONLY_ANNOTATIONS }
    },
    async (args) => {
      try {
        const parsed = CalculateValuationRequestSchema.parse(args);
        assertWithinLimits(
          parsed.events.length,
          openingLayerCount(parsed),
          limits,
          'simulate_cost_layer_valuation'
        );
        const ledger = useCase.execute(parsed);
        return formatValuationLedgerResult(ledger);
      } catch (error) {
        return formatToolError(error);
      }
    }
  );

  server.registerTool(
    'simulate_kit_cogs',
    {
      title: 'Simulate Kit / Assembly COGS',
      description:
        'Simulate component depletion with UoM normalization, assembly overhead roll-up into a finished kit cost layer, and optional kit issuance COGS.',
      inputSchema: SimulateKitCogsRequestSchema.shape,
      annotations: { ...READ_ONLY_ANNOTATIONS }
    },
    async (args) => {
      try {
        const parsed = SimulateKitCogsRequestSchema.parse(args);
        const events: MovementEvent[] = [...parsed.componentReceipts, parsed.kitBuild];
        if (parsed.kitIssue) {
          events.push(parsed.kitIssue);
        }
        assertWithinLimits(
          events.length,
          parsed.openingLayers.length,
          limits,
          'simulate_kit_cogs'
        );
        const ledger = useCase.execute({
          correlationId: parsed.correlationId,
          policy: parsed.policy,
          openingLayers: parsed.openingLayers,
          events
        });
        return formatKitCogsResult(ledger, parsed.kitBuild.eventId);
      } catch (error) {
        return formatToolError(error);
      }
    }
  );

  server.registerTool(
    'diff_valuation_scenarios',
    {
      title: 'Diff Valuation Scenarios',
      description:
        'Deterministically diff two valuation scenarios to measure retroactive movement edit impact or policy-change (e.g. FIFO vs LIFO) COGS and ending inventory deltas.',
      inputSchema: DiffValuationMcpRequestSchema.shape,
      annotations: { ...READ_ONLY_ANNOTATIONS }
    },
    async (args) => {
      try {
        const parsed = DiffValuationMcpRequestSchema.parse(args);
        assertWithinLimits(
          parsed.baseline.events.length,
          openingLayerCount(parsed.baseline),
          limits,
          'diff_valuation_scenarios.baseline'
        );
        assertWithinLimits(
          parsed.revised.events.length,
          openingLayerCount(parsed.revised),
          limits,
          'diff_valuation_scenarios.revised'
        );
        const diff = useCase.diff(parsed.baseline, parsed.revised);
        return formatValuationDiffResult(diff, { includeAuditDiff: parsed.includeAuditDiff });
      } catch (error) {
        return formatToolError(error);
      }
    }
  );
}
