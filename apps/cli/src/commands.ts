import { parseArgs } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  contextExtensionRefPattern,
  maxFrameBytes,
  MAX_RUN_PROGRESS_PAGE_SIZE,
  modeSelectorPattern,
  parseTeamConfig,
} from '@saturn-universe/protocol';
import type { HostCommandInput, PermissionMode } from '@saturn-universe/protocol';
import { normalizeGatewayHost } from '@saturn-universe/web-gateway';
import { CliError, UsageError } from './cli-diagnostics.js';
import { LocalHostUnavailableError } from './client.js';
import { compactionArguments, compactionOptions, compactRun } from './compaction-command.js';
import {
  ensureHostWorkspace,
  reconcileRunTool,
  resolveRunApproval,
  retryRunSubmission,
  sendHostCommand,
} from './host-command.js';
import { reconciliationCommand, reconciliationOptions } from './reconcile-command.js';
import type { RenderProgressEvent } from './renderer.js';
import type { CliResult } from './results.js';
import { help } from './cli-help.js';
import { readSubmissionPrompt, submissionPromptUsage, submissionTooLarge } from './submission-prompt.js';
import { launchWebGateway, shutdownWebGateway, webGatewayStatus } from './web-gateway.js';

export const settingsSubcommands = new Set(['config', 'skill', 'mcp', 'sandbox', 'mode']);

export const knownSubcommands = new Set([
  'init',
  'session',
  'submit',
  'exec',
  'query',
  'refresh',
  'team',
  'inbox',
  'wait',
  'progress',
  'attach',
  'cancel',
  'resume',
  'compact',
  'reconcile',
  'approval',
  'status',
  'doctor',
  'web',
  'shutdown',
  'help',
]);

function parseSubcommandArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean' },
        host: { type: 'string' },
        port: { type: 'string' },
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
      },
    });
  } catch {
    throw new CliError('USAGE');
  }
}

export function argumentsFor(args: string[]) {
  const parsed = parseSubcommandArgs(args);
  const [name, runId, ...extra] = parsed.positionals;
  const submitOptions = [
    'text',
    'text-file',
    'stdin',
    'config',
    'session',
    'title',
    'profile',
    'task-profile',
    'mode',
    'skill',
    'team-file',
    'team-preset',
    'concurrency',
    'max-members',
    'permission-mode',
    'non-interactive',
  ];
  const allowed: Record<string, string[]> = {
    init: [],
    session: ['title'],
    submit: submitOptions,
    exec: [...submitOptions, 'poll-ms', 'timeout-ms'],
    query: ['timeline'],
    refresh: [],
    team: [],
    inbox: ['member'],
    wait: ['poll-ms', 'timeout-ms', 'reconnect'],
    progress: ['after', 'limit'],
    attach: ['after', 'limit', 'poll-ms', 'timeout-ms', 'reconnect'],
    cancel: ['reason'],
    resume: [],
    compact: Object.keys(compactionOptions),
    reconcile: Object.keys(reconciliationOptions),
    approval: [
      'approval',
      'tool-call',
      'approve',
      'deny',
      'decided-by',
      'decided-at',
      'reason',
      'defer-resume',
    ],
    status: [],
    web: ['host', 'port', 'open'],
    shutdown: [],
    help: [],
  };
  if (
    !name ||
    !allowed[name] ||
    extra.length ||
    (name === 'shutdown'
      ? runId !== undefined && runId !== 'web'
      : ['init', 'session', 'submit', 'exec', 'status', 'web', 'help'].includes(name)
        ? runId !== undefined
        : !runId)
  )
    throw new CliError('USAGE');
  const globalAllowed =
    name === 'web'
      ? ['json']
      : name === 'help'
        ? ['json', 'command-id']
        : ['json', 'command-id', 'start-host', 'allow-unsafe-sandbox-fallback'];
  for (const key of Object.keys(parsed.values))
    if (![...globalAllowed, ...allowed[name]!].includes(key)) throw new CliError('USAGE');
  const { config: configPaths, skill: skillRefs, ...options } = parsed.values;
  if (configPaths && (configPaths.length !== 1 || !configPaths[0]?.trim()))
    throw new UsageError('请用 --config FILE 指定一份 TOML 配置。');
  const values = { ...options, ...(configPaths?.[0] ? { config: configPaths[0] } : {}) };
  const permissionMode = values['permission-mode'];
  if (
    permissionMode !== undefined &&
    permissionMode !== 'strict' &&
    permissionMode !== 'default' &&
    permissionMode !== 'full'
  )
    throw new CliError('USAGE');
  if (
    (values.mode !== undefined && !modeSelectorPattern.test(String(values.mode))) ||
    skillRefs?.some((ref) => !contextExtensionRefPattern.test(ref))
  )
    throw new CliError('USAGE');
  if (name === 'submit' || name === 'exec') {
    const sources = [values.text !== undefined, values['text-file'] !== undefined, Boolean(values.stdin)];
    if (sources.filter(Boolean).length !== 1) throw new UsageError(submissionPromptUsage);
    if (name === 'exec') {
      if (values['poll-ms'] !== undefined) integer(values['poll-ms'], 250, 60000);
      if (values['timeout-ms'] !== undefined && values['timeout-ms'] !== '0')
        integer(values['timeout-ms'], 0, 2147483647);
    }
    if (values.concurrency !== undefined) integer(values.concurrency, 1, 16);
    if (values['max-members'] !== undefined) integer(values['max-members'], 1, 15);
    if (
      values['team-file'] &&
      (values['team-preset'] !== undefined ||
        values.concurrency !== undefined ||
        values['max-members'] !== undefined)
    )
      throw new CliError('USAGE');
    if (
      values['team-preset'] !== undefined &&
      (values.concurrency !== undefined || values['max-members'] !== undefined)
    )
      throw new CliError('USAGE');
  }
  if (
    name === 'approval' &&
    (!values.approval || !values['tool-call'] || Boolean(values.approve) === Boolean(values.deny))
  )
    throw new CliError('USAGE');
  return {
    name,
    runId: runId ?? '',
    values,
    ...(name === 'compact' ? { compaction: compactionArguments(values) } : {}),
    skillRefs,
    permissionMode: permissionMode as PermissionMode | undefined,
    commandId: String(values['command-id'] ?? randomUUID()),
  };
}

export function integer(value: string | boolean | undefined, fallback: number, max: number): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new CliError('USAGE');
  return number;
}

type CliArguments = ReturnType<typeof argumentsFor> & { interactiveProgress?: boolean; prompt?: string };
export type RunProgressArguments = Pick<
  CliArguments,
  'runId' | 'values' | 'commandId' | 'interactiveProgress'
>;

export function runProgressCommand(args: RunProgressArguments, after = String(args.values.after ?? '0')) {
  return {
    type: 'run.progress' as const,
    runId: args.runId,
    after,
    limit: integer(args.values.limit, MAX_RUN_PROGRESS_PAGE_SIZE, MAX_RUN_PROGRESS_PAGE_SIZE),
    ...(args.interactiveProgress ? { interactive: true } : {}),
  };
}

export async function execute(
  root: string,
  args: CliArguments,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<CliResult> {
  const { name, runId, values, commandId } = args;
  const options = { commandId, timeoutMs, signal };
  switch (name) {
    case 'help':
      return { help };
    case 'init':
      return ensureHostWorkspace(root, options);
    case 'session': {
      const w = await ensureHostWorkspace(root, options);
      return sendHostCommand(
        root,
        { type: 'session.create', workspaceId: w.workspaceId, title: values.title ?? 'CLI session' },
        options,
      );
    }
    case 'exec':
    case 'submit': {
      const text = args.prompt ?? (await readSubmissionPrompt(values, signal));
      const teamFile = values['team-file'];
      const team = typeof teamFile === 'string' ? await readTeamFile(teamFile) : undefined;
      const concurrency = values.concurrency === undefined ? undefined : integer(values.concurrency, 1, 16);
      const maxMembers =
        values['max-members'] === undefined ? undefined : integer(values['max-members'], 1, 15);
      const teamHint =
        concurrency !== undefined || maxMembers !== undefined
          ? {
              force: true,
              ...(concurrency !== undefined ? { concurrency } : {}),
              ...(maxMembers !== undefined ? { maxMembers } : {}),
            }
          : undefined;
      const w = await ensureHostWorkspace(root, options);
      const sessionId =
        values.session === undefined
          ? (
              await sendHostCommand(
                root,
                { type: 'session.create', workspaceId: w.workspaceId, title: values.title ?? 'CLI task' },
                {
                  ...options,
                  commandId: 'cli:session:' + createHash('sha256').update(commandId).digest('hex'),
                },
              )
            ).sessionId
          : String(values.session);
      const command = {
        type: 'run.submit' as const,
        input: {
          workspaceId: w.workspaceId,
          sessionId,
          content: [{ type: 'text', text }],
          ...(values.profile ? { profile: values.profile } : {}),
          ...(values['task-profile'] ? { taskProfile: values['task-profile'] } : {}),
          ...(values.mode || team
            ? {
                config: {
                  ...(values.mode ? { modeRef: values.mode } : {}),
                  ...(team ? { team: { ...team, members: [...team.members] } } : {}),
                },
              }
            : {}),
          ...(args.skillRefs ? { skillRefs: args.skillRefs } : {}),
          ...(teamHint ? { teamHint } : {}),
          ...(values['team-preset'] ? { teamPreset: values['team-preset'] } : {}),
          ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
          ...(name === 'exec' || values['non-interactive'] ? { nonInteractive: true } : {}),
        },
      } satisfies Extract<HostCommandInput, { type: 'run.submit' }>;
      // Check the encoded body, including IDs and options, before admitting any Run.
      const body = JSON.stringify({ protocolVersion: 1, requestId: randomUUID(), commandId, command });
      if (Buffer.byteLength(body) > maxFrameBytes) throw submissionTooLarge();
      const result = await retryRunSubmission(
        commandId,
        () => sendHostCommand(root, command, options),
        signal,
      );
      return { ...result, sessionId };
    }
    case 'query': {
      if (!values.timeline) return sendHostCommand(root, { type: 'run.query', runId }, options);
      let after = '0';
      const events: RenderProgressEvent[] = [];
      while (true) {
        const {
          events: page,
          nextAfter,
          ...result
        } = await sendHostCommand(root, { type: 'run.timeline', runId, after }, options);
        events.push(...page);
        if (nextAfter === undefined) return { ...result, events };
        after = nextAfter;
      }
    }
    case 'refresh':
      return sendHostCommand(root, { type: 'run.query', runId }, options);
    case 'team':
      return sendHostCommand(root, { type: 'team.query', runId }, options);
    case 'inbox':
      return sendHostCommand(
        root,
        {
          type: 'team.inbox',
          runId,
          ...(values.member === undefined ? {} : { memberId: values.member }),
        },
        options,
      );
    case 'progress':
    case 'attach':
    case 'wait':
      return sendHostCommand(root, runProgressCommand(args), options);
    case 'cancel':
      return sendHostCommand(
        root,
        { type: 'run.cancel', runId, reason: values.reason ?? 'Cancelled from CLI' },
        options,
      );
    case 'resume':
      return sendHostCommand(root, { type: 'run.resume', runId }, options);
    case 'compact':
      return compactRun(root, { type: 'surface.compact', runId, ...args.compaction }, options);
    case 'reconcile': {
      const command = reconciliationCommand(values);
      if ('error' in command) throw new CliError('USAGE');
      return reconcileRunTool(root, runId, command, options);
    }
    case 'approval': {
      const resolved = await resolveRunApproval(
        root,
        runId,
        {
          approvalId: values.approval,
          toolCallId: values['tool-call'],
          approved: Boolean(values.approve),
          decidedBy: values['decided-by'],
          decidedAt: values['decided-at'],
          reason: values.reason,
          deferResume: values['defer-resume'],
        },
        options,
      );
      if (!resolved) throw new CliError('INVALID_COMMAND');
      return resolved.receipt;
    }
    case 'status': {
      const [host, webGateway] = await Promise.all([
        sendHostCommand(root, { type: 'host.status' }, options).catch((error: unknown) => {
          if (!(error instanceof LocalHostUnavailableError)) throw error;
          return { host: { status: 'stopped' } } as const;
        }),
        webGatewayStatus(),
      ]);
      return { ...host, webGateway };
    }
    case 'web': {
      let host: string | undefined;
      if (values.host !== undefined) {
        try {
          host = normalizeGatewayHost(values.host);
        } catch {
          throw new UsageError('--host 需要有效的主机名或 IP 地址。');
        }
      }
      const port = values.port === undefined ? undefined : Number(values.port);
      if (
        values.port !== undefined &&
        (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port! > 65535)
      )
        throw new UsageError('--port 需要 0 到 65535 之间的整数。');
      return { webLogin: await launchWebGateway(root, host, port) };
    }
    case 'shutdown':
      if (runId === 'web') return { webShutdown: await shutdownWebGateway() };
      return sendHostCommand(root, { type: 'host.shutdown' }, options);
    default:
      throw new CliError('USAGE');
  }
}

async function readTeamFile(filename: string): Promise<ReturnType<typeof parseTeamConfig>> {
  try {
    return parseTeamConfig(JSON.parse(await readFile(filename, 'utf8')));
  } catch {
    throw new CliError('INVALID_TEAM_CONFIG');
  }
}
