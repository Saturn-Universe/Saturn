import { expandMcpServerConfig } from '@saturn-universe/protocol';
import type { NormalizedMcpServerConfig } from '@saturn-universe/protocol';
import { McpError, openMcpServer } from '@saturn-universe/tools';
import type { McpServerConfig } from '@saturn-universe/tools';

export interface McpProbeTool {
  readonly name: string;
  readonly description: string;
  readonly effects: 'read' | 'write';
}

export interface McpProbeSummary {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly tools: readonly McpProbeTool[];
  readonly error?: string;
}

function toAdapterConfig(server: NormalizedMcpServerConfig): McpServerConfig {
  return {
    ...(server.transport === 'stdio'
      ? {
          transport: server.transport,
          command: server.command,
          ...(server.args ? { args: server.args } : {}),
          ...(server.env ? { env: server.env } : {}),
        }
      : {
          transport: server.transport,
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
        }),
    ...(server.tools ? { tools: server.tools } : {}),
    ...(server.read_only_tools ? { readOnlyTools: server.read_only_tools } : {}),
    ...(server.timeout_ms === undefined ? {} : { timeoutMs: server.timeout_ms }),
  };
}

function sanitizeProbeError(raw: string, secrets: readonly string[]): string {
  let cleaned = raw;
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.replaceAll(secret, '[redacted]');
  }
  cleaned = cleaned
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 500 ? `${cleaned.slice(0, 499)}…` : cleaned;
}

export async function probeMcpServer(
  serverId: string,
  config: NormalizedMcpServerConfig,
  workspaceRoot: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  } = {},
): Promise<McpProbeSummary> {
  const startedAt = performance.now();
  const env = options.env ?? process.env;
  const expanded = expandMcpServerConfig(config, (name) => env[name]);
  if (expanded.missingVars.length > 0) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - startedAt),
      tools: [],
      error: `Missing environment variable(s): ${expanded.missingVars.join(', ')}`,
    };
  }
  const timeoutMs = options.timeoutMs ?? config.timeout_ms ?? 10_000;
  const signal = AbortSignal.timeout(Math.max(500, timeoutMs));
  const secrets = [...expanded.expandedSecrets];
  let stderrTail = '';
  let connection: Awaited<ReturnType<typeof openMcpServer>> | undefined;
  try {
    connection = await openMcpServer(
      serverId,
      toAdapterConfig(expanded.config),
      workspaceRoot,
      signal,
      undefined,
      (tail) => {
        stderrTail = tail;
      },
    );
    const tools: McpProbeTool[] = connection.bindings.map(({ definition }) => ({
      name: definition.name,
      description: definition.description,
      effects: definition.effects === 'read' ? 'read' : 'write',
    }));
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - startedAt),
      tools,
    };
  } catch (error) {
    const raw =
      error instanceof McpError ? error.message : error instanceof Error ? error.message : String(error);
    const detail = stderrTail ? `${raw} (stderr: ${stderrTail})` : raw;
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - startedAt),
      tools: [],
      error: sanitizeProbeError(detail || 'MCP connection failed', secrets),
    };
  } finally {
    if (connection) {
      await connection.close().catch(() => {});
    }
  }
}
