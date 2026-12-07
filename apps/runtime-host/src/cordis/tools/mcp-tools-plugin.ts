import type { Context } from '@deepseek-ai/cordis';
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
type McpProbeResult = McpDiscovery & { readonly connection?: OpenMcpConnection };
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

function sanitizeMcpError(error: unknown, secrets: readonly string[]): string {
  const raw = error instanceof McpError ? error.message : 'MCP connection failed';
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.replaceAll(secret, '[redacted]');
  }
  if (!cleaned) return 'MCP connection failed';
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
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
      const servers = Object.entries(config.mcpServers ?? {}).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const envLookup = config.mcpEnvLookup ?? ((name: string) => process.env[name]);
      const discovery: Promise<McpProbeResult[]> = Promise.all(
        servers.map(async ([id, server]): Promise<McpProbeResult> => {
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
          try {
            const connectionArgs = [
              id,
              adapterConfiguration(expanded.config as McpServer),
              root,
              AbortSignal.any([startupSignal, timeout]),
            ] as const;
            const connection = artifacts
              ? await openMcpServer(...connectionArgs, artifacts)
              : await openMcpServer(...connectionArgs);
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
              ...(timeout.aborted
                ? { error: 'MCP discovery exceeded the startup time budget' }
                : meta || (error instanceof McpError && error.kind !== 'protocol_error')
                  ? {
                      error: sanitizeMcpError(error, [
                        ...(config.mcpSecrets ?? []),
                        ...expanded.expandedSecrets,
                      ]),
                    }
                  : {}),
            };
          }
        }),
      );
      ctx.effect(() => async () => {
        const clients = await discovery;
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
        clients.map(({ connection: _connection, ...summary }) => summary),
      );
      startupSignal.throwIfAborted();
      for (const { definition, handler } of remote)
        ctx.effect(() =>
          tools.registry.register(definition, handler, sets.mcpVersions, {
            order: { tier: 'shared', priority: sharedToolPriority.mcp },
          }),
        );
      const storage = ctx.get('saturnStorage') as Context['saturnStorage'] | undefined;
      if (remote.length && storage) {
        const search = createMcpSearchTool(async ({ runId, agentSessionId }) => {
          const { config } = await storage.store.environmentReader.load(runId, agentSessionId);
          return (await tools.registry.snapshot(config)).definitions;
        });
        ctx.effect(() =>
          tools.registry.register(
            search.definition,
            search.handler,
            sets.mcpVersions.filter(isCompactToolSet),
            {
              order: { tier: 'shared', priority: sharedToolPriority.mcp },
            },
          ),
        );
      }
    },
  };
}
