import { randomUUID } from 'node:crypto';
import type { CommandErrorDetail } from '@saturn-universe/protocol';

export interface CliDiagnostic {
  readonly code: string;
  readonly diagnosticId: string;
  readonly retryable?: boolean;
  readonly commandDetail?: CommandErrorDetail | undefined;
  readonly submissionId?: string | undefined;
}

export class CliError extends Error implements CliDiagnostic {
  constructor(
    readonly code: string,
    readonly diagnosticId: string = randomUUID(),
    readonly retryable = false,
    readonly commandDetail?: CommandErrorDetail,
  ) {
    super(code);
  }
}

export class SubmissionReceiptError extends CliError {
  constructor(
    readonly submissionId: string,
    cause: CliError,
  ) {
    super('HOST_SUBMISSION_UNCONFIRMED', cause.diagnosticId, true);
  }
}

export class CommandError extends CliError {
  constructor(code: string, detail: string, diagnosticId?: string) {
    super(code, diagnosticId);
    this.detail = detail.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ');
    this.message = this.detail;
  }

  readonly detail: string;
}

export class UsageError extends CommandError {
  constructor(detail: string) {
    super('USAGE', detail);
  }
}

export class AuthError extends CommandError {
  constructor(
    detail: string,
    code = 'INVALID_CONFIG',
    readonly configProblem?: { source: string; field: string; hint: string },
  ) {
    super(code, detail);
  }
}

export function safeCode(value: string): string {
  return /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(value) ? value : 'RUN_FAILED';
}

export function formatDiagnosticReference(error: CliDiagnostic): string {
  return `${safeCode(error.code)} diagnosticId=${error.diagnosticId}`;
}

export function formatCommandDiagnostic(
  error: CliDiagnostic,
  reconcile = 'saturn reconcile',
  compact = 'saturn compact RUN_ID',
): string {
  const reference = formatDiagnosticReference(error);
  if (error instanceof CommandError) return reference + '\n' + error.detail;
  if (error.submissionId)
    return `${reference}\nThe submission receipt could not be confirmed. Repeat the same command with --command-id ${JSON.stringify(error.submissionId)} to recover the original submission.`;
  const detail = error.commandDetail;
  if (detail?.kind === 'run_transition') return reference + '\n' + detail.reason;
  if (detail?.kind === 'session_busy')
    return `${reference}\nThe session already has a Run. Follow it with saturn attach ${detail.activeRunId}.`;
  if (detail?.kind === 'compaction_failed') {
    const hint =
      compact === '/compact'
        ? `压缩失败，历史已保留（${detail.reason}）。可用 /compact --summary "…" 提供手动摘要。`
        : `Compaction did not change the history (${detail.reason}). To provide a manual summary, use ${compact} --summary "..."`;
    return `${reference}\n${hint}`;
  }
  if (error.code !== 'SESSION_UNRESOLVED_TOOL_CALLS') return reference;

  const calls = detail?.kind === 'unresolved_tool_calls' ? detail.calls : [];
  const targets = calls.length ? calls : [{ runId: 'RUN_ID', toolCallId: 'CALL_ID' }];
  const blockedRuns = new Map<string, number>();
  for (const { runId } of calls) blockedRuns.set(runId, (blockedRuns.get(runId) ?? 0) + 1);
  return [
    reference,
    'Reconcile the previous tool calls before submitting a new task. If an outcome cannot be verified, record that explicitly.',
    ...targets.map(
      ({ runId, toolCallId }) =>
        `${reconcile} ${runId} --tool-call ${toolCallId} --abandon-unknown --reason "Outcome could not be verified"`,
    ),
    ...[...blockedRuns]
      .filter(([, count]) => count > 1)
      .map(
        ([runId]) =>
          `${reconcile} ${runId} --all-unknown --abandon-unknown --reason "Outcomes could not be verified"`,
      ),
  ].join('\n');
}

export function isHostConnectionError(code: string): boolean {
  return ['HOST_UNAVAILABLE', 'HOST_DISCONNECTED', 'HOST_TIMEOUT', 'HOST_CLOSING'].includes(code);
}

export function exitCode(code: string): number {
  if (['INVALID_COMMAND', 'INVALID_CURSOR', 'INVALID_REPLY', 'INVALID_TEAM_CONFIG', 'USAGE'].includes(code))
    return 2;
  if (code.startsWith('HOST_') || code === 'WORKSPACE_UNAVAILABLE' || code === 'WORKSPACE_OWNED') return 3;
  return 1;
}
