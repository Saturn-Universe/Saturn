import type { HostCommandInput } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';
import { sendHostCommand } from './host-command.js';

export const compactionOptions = {
  'through-turn': { type: 'string' },
  summary: { type: 'string' },
} as const;

export const compactionOptionUsage = '[--through-turn ID] [--summary TEXT]';
export const nothingToCompact = '暂无可压缩的历史，已保留最近对话。';

export function compactionArguments(values: {
  readonly 'through-turn'?: string | boolean | undefined;
  readonly summary?: string | boolean | undefined;
}) {
  const { 'through-turn': throughTurnId, summary } = values;
  if (
    (throughTurnId !== undefined && (typeof throughTurnId !== 'string' || !throughTurnId)) ||
    (summary !== undefined && (typeof summary !== 'string' || !summary.trim()))
  )
    throw new CliError('USAGE');
  return {
    ...(throughTurnId === undefined ? {} : { throughTurnId }),
    ...(summary === undefined ? {} : { summary }),
  };
}

export async function compactRun(
  root: string,
  command: Extract<HostCommandInput, { type: 'surface.compact' }>,
  options?: Parameters<typeof sendHostCommand<'surface.compact'>>[2],
) {
  try {
    return await sendHostCommand(root, command, options);
  } catch (error) {
    if (
      error instanceof CliError &&
      error.commandDetail?.kind === 'compaction_failed' &&
      error.commandDetail.reason === 'no_safe_prefix'
    ) {
      return { runId: command.runId, compacted: false as const, reason: error.commandDetail.reason };
    }
    throw error;
  }
}
