export type AgentContextMetrics = {
  readonly contextWindow?: number;
  readonly windowInputTokens?: number;
  readonly lastInputTokens?: number;
  readonly lastOutputTokens?: number;
  readonly lastCachedInputTokens?: number;
  readonly outputTokensPerSec?: number;
};

export type AgentContextMetricsUpdate = {
  readonly [Key in keyof AgentContextMetrics]?: AgentContextMetrics[Key] | undefined;
};

export function mergeAgentContextMetrics(
  previous: AgentContextMetrics | undefined,
  ...updates: readonly (AgentContextMetricsUpdate | undefined)[]
): AgentContextMetrics | undefined {
  const merged = { ...previous };
  for (const update of updates) {
    if (!update) continue;
    if (update.contextWindow !== undefined) merged.contextWindow = update.contextWindow;
    if (update.windowInputTokens !== undefined) merged.windowInputTokens = update.windowInputTokens;
    if (update.lastInputTokens !== undefined) merged.lastInputTokens = update.lastInputTokens;
    if (update.lastOutputTokens !== undefined) merged.lastOutputTokens = update.lastOutputTokens;
    if (update.lastCachedInputTokens !== undefined)
      merged.lastCachedInputTokens = update.lastCachedInputTokens;
    if (update.outputTokensPerSec !== undefined) merged.outputTokensPerSec = update.outputTokensPerSec;
  }
  return Object.keys(merged).length ? merged : undefined;
}
