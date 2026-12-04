import type { OperatorPrompt, OperatorResponse, ToolDefinition } from './contracts.js';

export function matchesOperatorResponse(prompt: OperatorPrompt, response: OperatorResponse): boolean {
  return (
    response.kind === 'cancel' ||
    (prompt.kind === 'external' && response.kind === 'external_complete') ||
    (prompt.kind === 'text' &&
      response.kind === 'text' &&
      response.text.trim().length > 0 &&
      response.text.length <= 8192) ||
    (prompt.kind === 'choice' &&
      response.kind === 'choice' &&
      prompt.options.some(({ id }) => id === response.optionId))
  );
}

const MAX_TOOL_ABORT_GRACE_MS = 5000;

export function toolAbortGraceIssue(
  graceMs: ToolDefinition['abortGraceMs'],
): 'invalid-count' | 'above-limit' | undefined {
  if (graceMs === undefined) return undefined;
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) return 'invalid-count';
  return graceMs > MAX_TOOL_ABORT_GRACE_MS ? 'above-limit' : undefined;
}
