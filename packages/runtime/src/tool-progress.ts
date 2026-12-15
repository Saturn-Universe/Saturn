import type { AssistantMessage, Hash, SurfaceItem, ToolOutcome, ToolCallId } from '@saturn-universe/core';

function failure(outcome: ToolOutcome, tool: string) {
  if (outcome.status !== 'success') return outcome.error.code;
  if (!['shell', 'read_process', 'run_process', 'run_readonly_command'].includes(tool)) return;
  const data = outcome.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const exit = 'exit_code' in data ? data.exit_code : 'exitCode' in data ? data.exitCode : undefined;
  if (typeof exit === 'number' && exit !== 0) return `exit ${exit}`;
}

// Reconstruct decisions from durable results, including earlier turns of this Run.
// A fan-out is one decision. Transport retries and runtime reminders are not decisions.
export function assessToolProgress(items: readonly SurfaceItem[], current: AssistantMessage, hash: Hash) {
  const outcomes = new Map<ToolCallId, ToolOutcome>();
  const counts = new Map<string, number>();
  let batches = 0;
  let latest = '';
  let denied = false;
  history: for (let i = items.length - 1; i >= 0; --i) {
    const { message } = items[i]!;
    if (message.runId !== current.runId) continue;
    if (message.role === 'tool') {
      outcomes.set(message.result.toolCallId, message.result.outcome);
      continue;
    }
    if (message.role !== 'assistant' || !message.toolCalls.length) continue;
    if (!batches && message.id !== current.id) return;
    const keys = new Set<string>();
    for (const call of message.toolCalls) {
      const outcome = outcomes.get(call.id);
      if (!outcome) return;
      const code = failure(outcome, call.toolName);
      if (!code) break history;
      if (!batches && outcome.status === 'denied') denied = true;
      // Ignore display-only descriptions when comparing otherwise identical shell calls.
      const args = call.arguments.kind === 'json' ? call.arguments.value : call.arguments.raw;
      const key =
        call.toolName === 'shell' && args && typeof args === 'object' && !Array.isArray(args)
          ? Object.fromEntries(Object.entries(args).filter(([name]) => name !== 'description'))
          : args;
      keys.add(hash([call.toolName, key, code]));
      if (!batches)
        latest = `${call.toolName.replace(/[^a-z0-9_.-]/gi, '').slice(0, 80)} (${code.replace(/[^a-z0-9_ -]/gi, '').slice(0, 64)})`;
    }

    batches++;
    for (const key of keys) {
      if (batches !== 1 && !counts.has(key)) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (batches === 10) break;
  }
  const repeats = Math.max(0, ...counts.values());
  if (denied)
    return {
      stop: repeats >= 2 || batches >= 3,
      message:
        'Permission denied. Do not retry or bypass it. Report the blocker and continue only independent authorized work.',
    };
  if (repeats >= 3 || batches >= 10)
    return {
      stop: true,
      message: `Stopped after ${batches} unsuccessful tool decisions without progress. Last failure: ${latest}. Check the prerequisite before retrying.`,
    };
  if (repeats === 2 || batches === 8)
    return {
      stop: false,
      message:
        'Reassess the repeated failure. Do not repeat it without new evidence. Respect denials, installation bans and method limits. Finish independent work or summarize what remains blocked.',
    };
}
