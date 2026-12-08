import type { Context } from '@deepseek-ai/cordis';
import { setTimeout as delay } from 'node:timers/promises';
import { isCompactToolSet } from '@saturn-universe/core';
import type { ArtifactStore } from '@saturn-universe/core';
import { expandMcpServerConfig } from '@saturn-universe/protocol';
import type { NormalizedMcpServerConfig } from '@saturn-universe/protocol';
import { McpError, openMcpServer } from '@saturn-universe/tools';
import type { McpServerConfig } from '@saturn-universe/tools';
import type { McpDiscovery, McpServer, ToolConfiguration } from './tools-core-plugin.js';
import { sharedToolPriority } from './tools-core-plugin.js';
import { createMcpSearchTool } from './tool-exposure.js';

type OpenMcpConnection = Awaited<ReturnType<typeof openMcpServer>>;
type McpProbeResult = McpDiscovery & {
  readonly connection?: OpenMcpConnection;
  readonly retryable?: boolean;
};
const mcpStartupBudgetMs = 5000;

function adapterConfiguration(server: McpServer): McpServerConfig {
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

function sanitizeMcpDiagnostic(raw: string, secrets: readonly string[], length: number): string {
  let cleaned = raw;
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.replaceAll(secret, '[redacted]');
  }
  cleaned = cleaned
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > length ? `${cleaned.slice(0, length - 1)}…` : cleaned;
}

export function createMcpToolsPlugin(
  root: string,
  config: ToolConfiguration,
  trustedConfig: boolean,
  artifacts?: Pick<ArtifactStore, 'put'>,
) {
  return {
    name: 'mcp-tools',
    // Cordis unloads siblings concurrently. Keep the manager alive until the MCP effect has drained.
    inject: ['saturnTools', ...(config.workspaceTools ? ['saturnProcessManager'] : [])],
    async apply(ctx: Context, startupSignal: AbortSignal) {
      const tools = ctx.saturnTools;
      const pluginHost = ctx.get('saturnPluginHost') as Context['saturnPluginHost'] | undefined;
      const servers = Object.entries(config.mcpServers ?? {}).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const envLookup = config.mcpEnvLookup ?? ((name: string) => process.env[name]);
      const lifetime = new AbortController();
      const probe = async (
        [id, server]: (typeof servers)[number],
        signal: AbortSignal,
      ): Promise<McpProbeResult> => {
        const meta = config.mcpServerMeta?.[id];
        const trusted = meta?.trusted ?? trustedConfig;
        const base = {
          id,
          ...(meta ? { scope: meta.scope, transport: server.transport } : {}),
        };
        if (!trusted) {
          if (meta?.fromProjectMcpJson) {
            return {
              ...base,
              discovery: 'pending_trust',
              toolCount: 0,
              error: 'Project .mcp.json server disabled until workspace is trusted (/mcp trust)',
            };
          }
          return { ...base, discovery: 'trust_required', toolCount: 0 };
        }
        const expanded = expandMcpServerConfig(server as NormalizedMcpServerConfig, envLookup);
        if (expanded.missingVars.length > 0) {
          return {
            ...base,
            discovery: 'unavailable',
            toolCount: 0,
            error: `Missing environment variable(s): ${expanded.missingVars.join(', ')}`,
          };
        }
        const timeout = AbortSignal.timeout(mcpStartupBudgetMs);
        const secrets = [...(config.mcpSecrets ?? []), ...expanded.expandedSecrets];
        try {
          const connection = await openMcpServer(
            id,
            adapterConfiguration(expanded.config as McpServer),
            root,
            AbortSignal.any([signal, timeout]),
            artifacts,
            (tail) => {
              const stderr = sanitizeMcpDiagnostic(tail, secrets, 1024);
              if (stderr)
                pluginHost?.logger.error(
                  { code: 'MCP_STDIO_FAILED', serverId: id, stderr },
                  'MCP stdio disconnected',
                );
            },
          );
          return {
            ...base,
            discovery: 'ready',
            toolCount: connection.bindings.length,
            connection,
          };
        } catch (error) {
          const needsAuth = error instanceof McpError && error.kind === 'auth_required';
          return {
            ...base,
            discovery: needsAuth ? 'auth_required' : 'unavailable',
            toolCount: 0,
            retryable:
              timeout.aborted ||
              error instanceof TypeError ||
              (error instanceof McpError &&
                [408, 429, 499, 500, 502, 503, 504].includes(error.httpStatus ?? 0)),
            ...(timeout.aborted
              ? { error: 'MCP discovery exceeded the startup time budget' }
              : meta || (error instanceof McpError && error.kind !== 'protocol_error')
                ? {
                    error:
                      (error instanceof McpError && sanitizeMcpDiagnostic(error.message, secrets, 200)) ||
                      'MCP connection failed',
                  }
                : {}),
          };
        }
      };
      const summary = ({ connection: _connection, retryable: _retryable, ...rest }: McpProbeResult) => rest;
      const discovery = Promise.all(servers.map((server) => probe(server, startupSignal)));
      const disposals: (() => void)[] = [];
      let retries: Promise<unknown> | undefined;
      ctx.effect(() => async () => {
        lifetime.abort();
        const clients = await discovery;
        await retries;
        for (const dispose of disposals.reverse()) dispose();
        await Promise.allSettled(clients.map(async ({ connection }) => connection?.close()));
      });
      const clients = await discovery;
      startupSignal.throwIfAborted();

      const remote = clients
        .flatMap(({ connection }) => connection?.bindings ?? [])
        .sort((a, b) =>
          a.definition.name < b.definition.name ? -1 : a.definition.name > b.definition.name ? 1 : 0,
        );
      const sets = await tools.setMcpDefinitions(
        remote.map(({ definition }) => definition),
        clients.map(summary),
      );
      startupSignal.throwIfAborted();
      const register = (bindings: OpenMcpConnection['bindings'], versions: readonly string[]) => {
        for (const { definition, handler } of bindings)
          disposals.push(
            tools.registry.register(definition, handler, versions, {
              order: { tier: 'shared', priority: sharedToolPriority.mcp },
            }),
          );
      };
      register(remote, sets.mcpVersions);
      const storage = ctx.get('saturnStorage') as Context['saturnStorage'] | undefined;
      let searchAvailable = false;
      const registerSearch = () => {
        if (!storage || searchAvailable) return;
        searchAvailable = true;
        const search = createMcpSearchTool(async ({ runId, agentSessionId }) => {
          const { config } = await storage.store.environmentReader.load(runId, agentSessionId);
          return (await tools.registry.snapshot(config)).definitions;
        });
        disposals.push(
          tools.registry.register(
            search.definition,
            search.handler,
            sets.mcpVersions.filter(isCompactToolSet),
            {
              order: { tier: 'shared', priority: sharedToolPriority.mcp },
            },
          ),
        );
      };
      if (remote.length) registerSearch();
      retries = Promise.allSettled(
        clients.map(async (initial, index) => {
          let current = initial;
          for (let retry = 0; current.retryable && !lifetime.signal.aborted; retry++) {
            await delay(Math.min(30_000, 1000 * 2 ** Math.min(retry, 5)), undefined, {
              signal: lifetime.signal,
            });
            current = await probe(servers[index]!, lifetime.signal);
            if (lifetime.signal.aborted) {
              await current.connection?.close();
              return;
            }
            clients[index] = current;
            if (current.connection) {
              // New admissions can discover these tools. Existing frozen snapshots remain unchanged.
              register(current.connection.bindings, sets.mcpVersions.filter(isCompactToolSet));
              registerSearch();
            }
            await tools.setMcpDefinitions([], clients.map(summary));
          }
        }),
      );
    },
  };
}
