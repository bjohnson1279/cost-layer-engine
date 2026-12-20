import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CalculateValuationUseCase } from '../../application/CalculateValuationUseCase.js';
import {
  DEFAULT_MCP_TOOL_LIMITS,
  registerValuationMcpTools,
  type McpToolLimits
} from './tools.js';

export interface McpServerFactoryOptions {
  readonly name?: string;
  readonly version?: string;
  readonly useCase?: CalculateValuationUseCase;
  readonly maxEvents?: number;
  readonly maxOpeningLayers?: number;
}

export function createMcpServer(options: McpServerFactoryOptions = {}): McpServer {
  const useCase = options.useCase ?? new CalculateValuationUseCase();
  const limits: McpToolLimits = {
    maxEvents: options.maxEvents ?? DEFAULT_MCP_TOOL_LIMITS.maxEvents,
    maxOpeningLayers: options.maxOpeningLayers ?? DEFAULT_MCP_TOOL_LIMITS.maxOpeningLayers
  };

  const server = new McpServer({
    name: options.name ?? 'cost-layer-engine',
    version: options.version ?? '1.0.0'
  });

  registerValuationMcpTools(server, useCase, limits);
  return server;
}

export function createStatelessStreamableHttpTransport(): StreamableHTTPServerTransport {
  return new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });
}

export async function startStdioMcpServer(
  options: McpServerFactoryOptions = {}
): Promise<McpServer> {
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close();
  };

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });

  await server.connect(transport);
  return server;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectExecution()) {
  void startStdioMcpServer().catch((err: unknown) => {
    process.stderr.write(`Failed to start cost-layer-engine MCP server: ${String(err)}\n`);
    process.exit(1);
  });
}
