import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ZodError } from 'zod';
import { DomainError } from '../../domain/errors.js';
import type { PolicyDescriptor } from '../../domain/services/PolicyRegistry.js';
import type {
  AuditEntrySnapshot,
  KitComponentValuation,
  LayerDepletionRecord,
  ValuationDiffResult,
  ValuationLedger
} from '../../domain/types.js';

export interface LayerDeltaSummary extends LayerDepletionRecord {
  readonly eventId: string;
  readonly tenantId: string;
  readonly sku: string;
  readonly warehouseId?: string;
}

export interface PolicyDecisionDiffSummary {
  readonly policyChanged: boolean;
  readonly baselineMethod: string;
  readonly revisedMethod: string;
  readonly summary: string;
}

export class McpBatchLimitError extends Error {
  public readonly code = 'BATCH_LIMIT_EXCEEDED';
  public readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, details: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'McpBatchLimitError';
    this.details = details;
  }
}

export function formatPolicyCatalogResult(
  policies: readonly PolicyDescriptor[]
): CallToolResult {
  const structuredContent: Record<string, unknown> = {
    policies: policies.map((p) => ({ ...p })),
    roundingModes: ['HALF_EVEN', 'HALF_UP'],
    returnRestockStrategies: ['RETURN_TO_LAYER', 'NEW_LAYER'],
    fefoMissingExpiryBehaviors: ['LAST', 'FIRST', 'REJECT']
  };

  const methodList = policies.map((p) => `${p.method} (${p.name})`).join(', ');
  const summary = `Supported valuation policies: ${methodList}. Rounding modes: HALF_EVEN, HALF_UP.`;

  return {
    content: [{ type: 'text', text: summary }],
    structuredContent
  };
}

function extractLayerDeltas(ledger: ValuationLedger): readonly LayerDeltaSummary[] {
  const deltas: LayerDeltaSummary[] = [];
  for (const item of ledger.lineItems) {
    // A transfer draws from its source; its line item carries the destination.
    const warehouseId = item.transfer ? item.transfer.fromWarehouseId ?? undefined : item.warehouseId;
    const warehouse = warehouseId === undefined ? {} : { warehouseId };
    for (const dep of item.depletions) {
      deltas.push({
        eventId: item.eventId,
        tenantId: item.tenantId,
        sku: item.sku,
        ...warehouse,
        ...dep
      });
    }
    if (item.kitComponents) {
      for (const comp of item.kitComponents) {
        for (const dep of comp.depletions) {
          deltas.push({
            eventId: item.eventId,
            tenantId: item.tenantId,
            sku: comp.componentSku,
            ...warehouse,
            ...dep
          });
        }
      }
    }
  }
  return deltas;
}

export function formatValuationLedgerResult(ledger: ValuationLedger): CallToolResult {
  const layerDeltas = extractLayerDeltas(ledger);
  const writeDowns = ledger.totals.totalWriteDownsMinorUnits;
  const structuredContent: Record<string, unknown> = {
    statementId: ledger.statementId,
    correlationId: ledger.correlationId,
    currency: ledger.currency,
    policy: ledger.policy,
    cogsMinor: ledger.totals.totalCogsMinorUnits,
    ...(writeDowns === undefined ? {} : { writeDownsMinor: writeDowns }),
    endingInventoryMinor: ledger.totals.totalEndingValueMinorUnits,
    totals: ledger.totals,
    endingBalances: ledger.endingBalances,
    layerDeltas,
    policyDecisionDiff: null,
    auditEntries: ledger.auditTrail as readonly AuditEntrySnapshot[],
    ...(ledger.periodClose ? { periodClose: ledger.periodClose } : {})
  };

  const summary =
    `Valuation (${ledger.policy.method}/${ledger.currency}) completed. ` +
    `COGS=${ledger.totals.totalCogsMinorUnits} minor units, ` +
    (writeDowns === undefined ? '' : `WriteDowns=${writeDowns} minor units, `) +
    `EndingInventory=${ledger.totals.totalEndingValueMinorUnits} minor units, ` +
    `LayerDeltas=${layerDeltas.length}, StatementId=${ledger.statementId.slice(0, 12)}.` +
    (ledger.periodClose
      ? ` Closed period "${ledger.periodClose.periodId}", CloseId=${ledger.periodClose.closeId.slice(0, 12)}.`
      : '');

  return {
    content: [{ type: 'text', text: summary }],
    structuredContent
  };
}

export function formatKitCogsResult(
  ledger: ValuationLedger,
  kitBuildEventId: string
): CallToolResult {
  const layerDeltas = extractLayerDeltas(ledger);
  const kitLine = ledger.lineItems.find((item) => item.eventId === kitBuildEventId);
  const componentRollups: readonly KitComponentValuation[] = kitLine?.kitComponents ?? [];
  const kitBuildValueMinor = kitLine?.receiptValueMinorUnits ?? 0;

  const kitBalance = kitLine
    ? ledger.endingBalances.find(
        (b) =>
          b.tenantId === kitLine.tenantId &&
          b.sku === kitLine.sku &&
          b.warehouseId === kitLine.warehouseId
      )
    : undefined;
  const kitLayer = kitLine?.createdLayerId
    ? kitBalance?.layers.find((l) => l.layerId === kitLine.createdLayerId)
    : undefined;
  const kitIssueDepletion = ledger.lineItems
    .find((item) => item.eventType === 'ISSUE' && item.sku === kitLine?.sku)
    ?.depletions.find((d) => d.layerId === kitLine?.createdLayerId);
  const unitKitCostMinor =
    kitLayer?.unitCostMinorUnits ??
    kitIssueDepletion?.unitCostMinorUnits ??
    kitBalance?.weightedAverageUnitCostMinorUnits ??
    0;

  const structuredContent: Record<string, unknown> = {
    statementId: ledger.statementId,
    correlationId: ledger.correlationId,
    currency: ledger.currency,
    kitSku: kitLine?.sku ?? null,
    kitLayerId: kitLine?.createdLayerId ?? null,
    kitBuildValueMinor,
    totalKitCostMinor: kitBuildValueMinor,
    unitKitCostMinor,
    cogsMinor: ledger.totals.totalCogsMinorUnits,
    endingInventoryMinor: ledger.totals.totalEndingValueMinorUnits,
    componentRollups,
    componentBreakdown: componentRollups,
    layerDeltas,
    policyDecisionDiff: null,
    auditEntries: ledger.auditTrail as readonly AuditEntrySnapshot[]
  };

  const summary =
    `Kit COGS simulation (${ledger.policy.method}/${ledger.currency}) for ${kitLine?.sku ?? 'kit'}: ` +
    `BuildValue=${kitBuildValueMinor} minor units (unit=${unitKitCostMinor}) across ${componentRollups.length} component(s), ` +
    `IssuedCOGS=${ledger.totals.totalCogsMinorUnits} minor units, ` +
    `EndingInventory=${ledger.totals.totalEndingValueMinorUnits} minor units.`;

  return {
    content: [{ type: 'text', text: summary }],
    structuredContent
  };
}

export function formatValuationDiffResult(
  diff: ValuationDiffResult,
  options: { readonly includeAuditDiff?: boolean } = {}
): CallToolResult {
  const summaryNote = diff.policyChanged
    ? `Depletion order switched from ${diff.baselineMethod} to ${diff.revisedMethod} (COGS delta ${diff.cogsDeltaMinorUnits} ${diff.currency})`
    : `Policy unchanged (${diff.baselineMethod}); movement or input delta applied (COGS delta ${diff.cogsDeltaMinorUnits} ${diff.currency})`;

  const policyDecisionDiff: PolicyDecisionDiffSummary = {
    policyChanged: diff.policyChanged,
    baselineMethod: diff.baselineMethod,
    revisedMethod: diff.revisedMethod,
    summary: summaryNote
  };

  const writeDownDelta = diff.writeDownDeltaMinorUnits;
  const structuredContent: Record<string, unknown> = {
    diffId: diff.diffId,
    statementId: diff.revisedStatementId,
    baselineStatementId: diff.baselineStatementId,
    revisedStatementId: diff.revisedStatementId,
    correlationId: diff.diffId,
    currency: diff.currency,
    cogsMinor: diff.cogsDeltaMinorUnits,
    endingInventoryMinor: diff.endingValueDeltaMinorUnits,
    cogsDeltaMinor: diff.cogsDeltaMinorUnits,
    ...(writeDownDelta === undefined ? {} : { writeDownDeltaMinor: writeDownDelta }),
    endingInventoryDeltaMinor: diff.endingValueDeltaMinorUnits,
    layerDeltas: [],
    policyDecisionDiff,
    skuDiffs: diff.skuDiffs,
    eventDiffs: diff.eventDiffs,
    auditEntries: diff.auditTrail,
    ...(options.includeAuditDiff ? { auditDiff: diff.auditTrail } : {})
  };

  const summary =
    `Valuation diff (${diff.baselineMethod} -> ${diff.revisedMethod}, ${diff.currency}): ` +
    `COGSDelta=${diff.cogsDeltaMinorUnits} minor units, ` +
    (writeDownDelta === undefined ? '' : `WriteDownDelta=${writeDownDelta} minor units, `) +
    `EndingInventoryDelta=${diff.endingValueDeltaMinorUnits} minor units, ` +
    `PolicyChanged=${diff.policyChanged}, DiffId=${diff.diffId.slice(0, 12)}.`;

  return {
    content: [{ type: 'text', text: summary }],
    structuredContent
  };
}

export function formatToolError(error: unknown): CallToolResult {
  if (error instanceof ZodError) {
    const payload = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Tool input failed schema validation',
        issues: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
          message: issue.message
        }))
      }
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }]
    };
  }

  if (error instanceof McpBatchLimitError) {
    const payload = {
      error: {
        code: error.code,
        message: error.message,
        details: error.details
      }
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }]
    };
  }

  if (error instanceof DomainError) {
    const payload = {
      error: {
        code: error.code,
        message: error.message,
        details: error.details ?? {}
      }
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }]
    };
  }

  const message = error instanceof Error ? error.message : 'Unexpected MCP tool error';
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: {
            code: 'INTERNAL_ERROR',
            message
          }
        })
      }
    ]
  };
}
