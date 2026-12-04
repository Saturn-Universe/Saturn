import { nonTerminalRunStatuses, terminalRunStatuses } from '@saturn-universe/core';

const statuses = [...nonTerminalRunStatuses, ...terminalRunStatuses].join('|');
const transition = new RegExp(
  '^invalid run transition: (' +
    statuses +
    ') -> (run\\.(?:started|paused|resumed|cancel_requested|completed|failed|cancelled))$',
);
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const reference = new RegExp('^(' + uuid + ')/(' + uuid + ')$');
const unresolvedPrefix = 'Unresolved tool calls: ';

export type CommandErrorDetail =
  | { readonly kind: 'run_transition'; readonly reason: string }
  | {
      readonly kind: 'unresolved_tool_calls';
      readonly calls: readonly { readonly runId: string; readonly toolCallId: string }[];
    };

// Keep the v1 reply shape and expose only runtime-owned state names and identifiers.
export function parseCommandErrorDetail(code: string, message: string): CommandErrorDetail | undefined {
  if (code === 'INVALID_TRANSITION') {
    const match = transition.exec(message);
    if (match)
      return { kind: 'run_transition', reason: 'invalid run transition: ' + match[1] + ' -> ' + match[2] };
    if (message === 'This Run has no resumable checkpoint')
      return { kind: 'run_transition', reason: message };
  }
  if (code === 'SESSION_UNRESOLVED_TOOL_CALLS' && message.startsWith(unresolvedPrefix)) {
    const calls = message
      .slice(unresolvedPrefix.length)
      .split(', ')
      .flatMap((value) => {
        const match = reference.exec(value);
        return match ? [{ runId: match[1]!, toolCallId: match[2]! }] : [];
      });
    if (calls.length) return { kind: 'unresolved_tool_calls', calls };
  }
  return undefined;
}

export function formatCommandErrorDetail(detail: CommandErrorDetail): string {
  if (detail.kind === 'run_transition') return detail.reason;
  return unresolvedPrefix + detail.calls.map(({ runId, toolCallId }) => runId + '/' + toolCallId).join(', ');
}
