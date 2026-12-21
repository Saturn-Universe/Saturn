export const reasoningLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export function resolveReasoningEffort(
  effort: string | undefined,
  supported: readonly string[],
  tieBreak: 'higher' | 'lower' = 'lower',
): string | undefined {
  if (!effort || !supported.length || supported.includes(effort)) return effort;
  const rank = reasoningLevels.findIndex((level) => level === effort);
  if (rank < 0) return undefined;
  // An unsupported positive level should never disable thinking.
  const candidates = reasoningLevels.filter((level) => level !== 'none' && supported.includes(level));
  const distance = (level: (typeof reasoningLevels)[number]) =>
    Math.abs(reasoningLevels.indexOf(level) - rank);
  if (tieBreak === 'higher') candidates.reverse();
  return candidates.sort((a, b) => distance(a) - distance(b))[0];
}

const thinkingBudgets: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 32768,
};

export function resolveThinkingBudget(
  effort: string,
  maxOutputTokens: number,
  overrides?: Readonly<Record<string, number>>,
): number | undefined {
  if (!Object.hasOwn(thinkingBudgets, effort)) return undefined;
  const tokens = overrides?.[effort] ?? thinkingBudgets[effort]!;
  // Budget thinking shares the output ceiling with the answer. Leave room for
  // text and tool calls, respecting Anthropic's 1024-token thinking minimum.
  const reserved = Math.max(1, Math.min(256, maxOutputTokens - 1024));
  return Math.min(tokens, maxOutputTokens - reserved);
}
