import { modelToolOutcome } from '@saturn-universe/context';
import { hasStableCompactTools } from '@saturn-universe/core';
import type {
  ContextProviderInput,
  ModelCapabilities,
  ToolBinding,
  ToolDefinition,
  ToolSpec,
} from '@saturn-universe/core';

export const toolSearchName = 'tool_search';
const processTools = new Set(['read_process', 'write_process', 'stop_process']);
const processSources = new Set(['shell', 'start_process', ...processTools]);

export function createMcpSearchTool(
  catalog: (context: Parameters<ToolBinding['handler']['invoke']>[1]) => Promise<readonly ToolDefinition[]>,
): ToolBinding {
  return {
    definition: {
      name: toolSearchName,
      version: '1',
      description: 'Find connected MCP tools for a task. Matched tools become available on the next request.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 160 } },
        required: ['query'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      concurrency: 'parallel',
      timeoutMs: 5000,
      supportsIdempotencyKey: false,
      supportsReconcile: false,
    },
    handler: {
      async invoke(input, context) {
        const query = (input as { query: string }).query.trim().toLowerCase();
        const terms = query.match(/[\p{L}\p{N}]+/gu) ?? [];
        const definitions = await catalog(context);
        context.signal.throwIfAborted();
        const matches = definitions
          .flatMap(({ name, description, source }) => {
            if (source.kind !== 'mcp') return [];
            const keywords = `${source.serverId} ${source.remoteName}`.toLowerCase();
            const summary = description.slice(0, 512).toLowerCase();
            const score = terms.reduce(
              (total, term) => total + (keywords.includes(term) ? 4 : Number(summary.includes(term))),
              0,
            );
            return score ? [{ name, description: description.slice(0, 160), score }] : [];
          })
          .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'en'))
          .slice(0, 5);
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text: matches.length
                  ? matches.map(({ name, description }) => `${name} — ${description}`).join('\n')
                  : 'No matching MCP tools. Try a capability or server name.',
              },
            ],
            data: matches.map(({ name }) => name),
          },
        };
      },
    },
  };
}

export function exposeTools(
  input: Pick<ContextProviderInput, 'config' | 'runId' | 'state'>,
  specs: readonly ToolSpec[],
  capabilities: Pick<ModelCapabilities, 'images' | 'contextWindow'>,
): readonly ToolSpec[] {
  const { config, runId, state } = input;
  const bindings = config.pluginBindings?.tools ?? config.toolSnapshot?.definitions ?? [];
  const mcp = new Set(bindings.filter(({ source }) => source.kind === 'mcp').map(({ name }) => name));
  const canSearch = mcp.size > 0 && specs.some(({ canonicalName }) => canonicalName === toolSearchName);
  const mode = config.contextExtensions?.mode;
  const role = config.agentDepth ? 'worker' : 'main';
  const explicit = new Set([...(mode?.allowedTools ?? []), ...(mode?.toolRoles?.[role]?.allowedTools ?? [])]);
  const stable = hasStableCompactTools(config.toolSetVersion);
  const calls = new Map<string, string>();
  const selected = new Set<string>();
  let hasProcess = false;
  let hasRetainedResult = Boolean(state.surface.prunedEmergencyToolCallIds?.length);
  for (const { message } of state.surface.items) {
    if (!stable && message.runId !== runId) continue;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) calls.set(call.id, call.toolName);
    } else if (message.role === 'tool') {
      const { result } = message;
      const tool = calls.get(result.toolCallId);
      if (
        tool === toolSearchName &&
        result.outcome.status === 'success' &&
        Array.isArray(result.outcome.data)
      ) {
        if (!stable) selected.clear();
        for (const name of result.outcome.data) {
          if (typeof name === 'string') selected.add(name);
        }
      }
      if (stable) continue;
      const data = result.outcome.data;
      if (
        tool &&
        processSources.has(tool) &&
        (result.evidenceRef?.startsWith('process:') ||
          (result.outcome.status === 'success' &&
            data &&
            typeof data === 'object' &&
            'process_id' in data &&
            typeof data.process_id === 'string'))
      )
        hasProcess = true;
      if (!hasRetainedResult && modelToolOutcome(result, capabilities) !== result.outcome)
        hasRetainedResult = true;
    }
  }
  const visible = specs.filter(({ canonicalName: name }) => {
    if (name === toolSearchName) return canSearch;
    if (canSearch && mcp.has(name)) return explicit.has(name) || (!stable && selected.has(name));
    if (name === 'view_image') return capabilities.images;
    if (name === 'read_tool_result') return stable || hasRetainedResult || explicit.has(name);
    if (processTools.has(name)) return stable || hasProcess || explicit.has(name);
    return true;
  });
  if (!stable || !canSearch) return visible;
  const deferred = new Map(
    specs
      .filter(({ canonicalName }) => mcp.has(canonicalName) && !explicit.has(canonicalName))
      .map((spec) => [spec.canonicalName, spec]),
  );
  return [
    ...visible,
    ...[...selected].flatMap((name) => {
      const spec = deferred.get(name);
      return spec ? [spec] : [];
    }),
  ];
}
