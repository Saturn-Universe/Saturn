import { parseArgs } from 'node:util';
import { CliError, UsageError } from './cli-diagnostics.js';
import { compactionOptions } from './compaction-command.js';
import { reconciliationOptions } from './reconcile-command.js';

export const subcommandOptions = {
  json: { type: 'boolean' },
  host: { type: 'string' },
  port: { type: 'string' },
  'public-origin': { type: 'string' },
  'org-mode': { type: 'boolean' },
  org: { type: 'string' },
  admin: { type: 'string' },
  workspace: { type: 'string', multiple: true },
  open: { type: 'boolean' },
  'start-host': { type: 'boolean' },
  'non-interactive': { type: 'boolean' },
  'permission-mode': { type: 'string' },
  'allow-unsafe-sandbox-fallback': { type: 'boolean' },
  'command-id': { type: 'string' },
  text: { type: 'string' },
  'text-file': { type: 'string' },
  stdin: { type: 'boolean' },
  config: { type: 'string', multiple: true },
  session: { type: 'string' },
  title: { type: 'string' },
  profile: { type: 'string' },
  'task-profile': { type: 'string' },
  mode: { type: 'string' },
  skill: { type: 'string', multiple: true },
  'team-file': { type: 'string' },
  'team-preset': { type: 'string' },
  concurrency: { type: 'string' },
  'max-members': { type: 'string' },
  member: { type: 'string' },
  after: { type: 'string' },
  timeline: { type: 'boolean' },
  limit: { type: 'string' },
  approval: { type: 'string' },
  ...compactionOptions,
  ...reconciliationOptions,
  approve: { type: 'boolean' },
  deny: { type: 'boolean' },
  'decided-at': { type: 'string' },
  'defer-resume': { type: 'boolean' },
  reconnect: { type: 'boolean' },
  'poll-ms': { type: 'string' },
  'timeout-ms': { type: 'string' },
} as const;

export function stripWorkspaceFlag(args: readonly string[]): { workspace?: string; rest: string[] } {
  const rest: string[] = [];
  let workspace: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      rest.push(...args.slice(i));
      break;
    }
    // After "web", repeated --workspace values authorize additional roots. -C still sets the primary root.
    const web = rest[0] === 'web' || (rest[0] === '--json' && rest[1] === 'web');
    if (web && (arg === '--workspace' || arg.startsWith('--workspace='))) {
      rest.push(arg);
      continue;
    }
    if (arg === '--workspace' || arg === '-C') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new UsageError('请在 -C 或 --workspace 后指定目录。');
      workspace = value;
      continue;
    }
    if (arg.startsWith('--workspace=')) {
      workspace = arg.slice('--workspace='.length);
      if (!workspace) throw new UsageError('请为 --workspace 指定目录。');
      continue;
    }
    rest.push(arg);
  }
  return { ...(workspace !== undefined ? { workspace } : {}), rest };
}

export function parseSubcommandArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: subcommandOptions,
    });
  } catch {
    throw new CliError('USAGE');
  }
}
