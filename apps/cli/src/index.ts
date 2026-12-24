#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  contextExtensionRefPattern,
  modeSelectorPattern,
  parseSessionListResult,
  parseHostStatusResult,
} from '@saturn-universe/protocol';
import { LocalHostUnavailableError, workspaceRoot } from './client.js';
import {
  AuthError,
  CliError,
  CommandError,
  SubmissionReceiptError,
  UsageError,
  exitCode,
  formatCommandDiagnostic,
  formatDiagnosticReference,
  safeCode,
} from './cli-diagnostics.js';
import { argumentsFor, execute, integer, knownSubcommands, settingsSubcommands } from './commands.js';
import { stripWorkspaceFlag } from './subcommand-options.js';
import { helpTarget, requestedHelp, unknownCommand } from './cli-help.js';
import { attach } from './attach.js';
import { sendHostCommand } from './host-command.js';
import {
  buildRuntimeHostEnv,
  connectHost,
  ensureHost,
  inspectHostPermission,
  recoverHost,
  resolveHostEntry,
  shouldEnableEnvProxy,
} from './host-launcher.js';
import type { HostLaunchOptions } from './host-launcher.js';
import { renderModelFailure } from './renderer.js';
import { runConfigCommand } from './config-cli.js';
import type { CliOutput, CliResult } from './results.js';
import { readSubmissionPrompt } from './submission-prompt.js';
import { inspectUserConfig } from './user-config.js';
import {
  cliDisplay,
  cleanText,
  formatActivityList,
  formatHelp,
  formatStatus,
  idleDescription,
} from './cli-display.js';
import { SATURN_CLI_VERSION } from './version.js';
import { printUpdateNotice, scheduleUpdateCheck } from './update-notifier.js';
import { openBoardUrl } from './board-url.js';

const argv = process.argv.slice(2);
const positionalSeparator = argv.indexOf('--');
const json = (positionalSeparator < 0 ? argv : argv.slice(0, positionalSeparator)).includes('--json');
let showUpdate =
  !json &&
  !process.env.CI &&
  Boolean(process.stderr.isTTY) &&
  (argv.length === 0 ||
    (argv.length === 1 && ['--version', '-v'].includes(argv[0]!)) ||
    argv.includes('doctor'));
async function executeProvider(args: string[], root?: string): Promise<void> {
  const { runProviderCommand } = await import('./provider.js');
  await runProviderCommand(args, root === undefined ? {} : { root });
}

async function main(): Promise<void> {
  const { workspace, rest: args } = stripWorkspaceFlag(argv);
  if (args[0] === '--json' && args.length > 1) {
    const flag = args.shift()!;
    const separator = args.indexOf('--');
    args.splice(separator < 0 ? args.length : separator, 0, flag);
  }
  prioritizeConfiguredSubmission(args);
  const [head, action] = args;
  const headless =
    head === 'exec' ||
    (action === 'exec' && head !== undefined && !knownSubcommands.has(head)) ||
    args.includes('--non-interactive');
  if (headless) showUpdate = false;
  if (
    shouldEnableEnvProxy(process.env) &&
    'setGlobalProxyFromEnv' in http &&
    typeof http.setGlobalProxyFromEnv === 'function'
  ) {
    http.setGlobalProxyFromEnv();
  }
  if (
    !headless &&
    !json &&
    !process.env.CI &&
    head !== 'update' &&
    (showUpdate || (process.stdin.isTTY && process.stdout.isTTY && head !== 'host'))
  )
    scheduleUpdateCheck();
  if (args.length === 1 && (head === '--version' || head === '-v')) {
    process.stdout.write(SATURN_CLI_VERSION + '\n');
    return;
  }
  const help = requestedHelp(args);
  if (help !== undefined) {
    output({ ok: true, result: { help } });
    return;
  }
  if (head === 'serve' || head === 'access') {
    const { serveCli, accessCli } = await import('./access-cli.js');
    return (head === 'serve' ? serveCli : accessCli)(args.slice(1), workspace ?? process.cwd());
  }
  if (head === 'auth') throw new AuthError('设置 AI 服务请运行 saturn provider add。', 'USAGE');
  if (head === 'update') {
    if (args.length !== 1) throw new UsageError('用法：saturn update');
    const { prepareSelfUpdate, installSelfUpdate } = await import('./self-update.js');
    try {
      const plan = await prepareSelfUpdate();
      if (plan.target) await installSelfUpdate(plan, (message) => process.stdout.write(message + '\n'));
      else process.stdout.write(`Saturn ${plan.current} 已是最新版本。\n`);
    } catch (error) {
      process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
      process.exitCode = 1;
    }
    return;
  }
  if (head === 'hosts') {
    if (workspace) throw new UsageError('hosts 查看本机所有工作区，请移除 -C。');
    const { runHosts } = await import('./hosts-cli.js');
    return runHosts(args.slice(1), json);
  }
  if (head === 'host') {
    if (workspace && hostRootIndex(args.slice(1)) >= 0)
      throw new UsageError('请使用 -C 指定 Host 工作区，或传入一个位置参数目录。');
    await runHostProcess(args.slice(1), workspace);
    return;
  }
  if (
    !head ||
    head.startsWith('-') ||
    head === 'run' ||
    head === 'provider' ||
    settingsSubcommands.has(head) ||
    knownSubcommands.has(head)
  )
    return runFlagFirst(args, workspace);

  if (!workspace && (path.isAbsolute(head) || /[\\/]/.test(head) || head === '.' || head === '..'))
    return runFlagFirst(args.slice(1), await workspaceRoot(head));
  if (!workspace && (await stat(head).catch(() => undefined))?.isDirectory())
    return runFlagFirst(args.slice(1), await workspaceRoot(head));
  const recognized = [
    ...knownSubcommands,
    ...settingsSubcommands,
    'access',
    'host',
    'hosts',
    'provider',
    'run',
    'serve',
    'update',
  ];
  throw unknownCommand(head, recognized);
}

function hostRootIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--allow-unsafe-sandbox-fallback') continue;
    if (['--config', '--profile', '--task-profile', '--mode', '--gateway-identity'].includes(arg)) i++;
    else if (!arg.startsWith('-')) return i;
  }
  return -1;
}

async function runHostProcess(hostArgs: string[], workspace?: string): Promise<void> {
  const hostEntry = await resolveHostEntry();
  const resolvedArgs = [...hostArgs];
  const index = hostRootIndex(hostArgs);
  if (index >= 0) resolvedArgs[index] = path.resolve(hostArgs[index]!);
  else resolvedArgs.unshift(await workspaceRoot(workspace ?? process.cwd()));
  const child = spawn(process.execPath, [hostEntry, ...resolvedArgs], {
    stdio: 'inherit',
    windowsHide: true,
    env: buildRuntimeHostEnv(process.env),
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new CliError('HOST_UNAVAILABLE')));
    child.once('close', (code) => {
      if (code !== null && code !== 0) process.exitCode = code;
      resolve();
    });
  });
}

async function listWorkspaceSessions(root: string) {
  const limit = 50;
  try {
    const workspaces = await sendHostCommand(root, { type: 'workspace.query' });
    return workspaces[0]
      ? await sendHostCommand(root, { type: 'session.list', workspaceId: workspaces[0].id, limit })
      : [];
  } catch (error) {
    if (!(error instanceof LocalHostUnavailableError)) throw error;
  }

  const { readOfflineWorkspaceSessions, SessionPreviewError } = await import('@saturn-universe/storage');
  try {
    const sessions = await readOfflineWorkspaceSessions(root, limit);
    if (!parseSessionListResult(sessions, undefined, limit))
      throw new SessionPreviewError('SESSION_PREVIEW_CORRUPT');
    return sessions;
  } catch (error) {
    if (!(error instanceof SessionPreviewError)) throw error;
    const details = {
      SESSION_PREVIEW_UNREADABLE: '离线会话列表无法读取工作区数据库或 SQLite 日志文件。',
      SESSION_PREVIEW_LOCKED: '工作区数据库正被占用，请稍后重试。',
      SESSION_PREVIEW_CORRUPT: '工作区数据库或会话索引已损坏，无法离线列出会话。',
      SESSION_PREVIEW_UNSUPPORTED: '工作区数据库版本或会话索引状态不支持离线读取。请启动 Saturn 后重试。',
      SESSION_PREVIEW_WORKSPACE_MISMATCH: '数据库记录与当前工作区不匹配，无法离线列出会话。',
    };
    if (error.code === 'SESSION_PREVIEW_UNREADABLE') {
      const cause = error.cause as { code?: string; errcode?: number; errstr?: string } | undefined;
      const directory = error.dataDir ? ` 数据目录为 ${error.dataDir}。` : '';
      const sqlite =
        cause?.code === 'ERR_SQLITE_ERROR' && typeof cause.errcode === 'number'
          ? ` (SQLite ${cause.errcode}${typeof cause.errstr === 'string' ? `, ${cause.errstr}` : ''})`
          : '';
      const underlying =
        typeof cause?.code === 'string' ? ` 底层错误为 ${safeCode(cause.code)}${sqlite}。` : '';
      throw new CommandError(error.code, details[error.code] + directory + underlying);
    }
    throw new CommandError(error.code, details[error.code]);
  }
}

async function runFlagFirst(args: string[], workspace?: string): Promise<void> {
  prioritizeConfiguredSubmission(args);
  const [group, action, ...tail] = args;
  const rootForGroup = () => workspaceRoot(workspace ?? process.cwd());
  const tty = process.stdin.isTTY && process.stdout.isTTY && !json;
  if ((group === 'run' || group === 'session') && (!action || action === 'list' || action === '--json')) {
    if (tail.some((arg) => arg !== '--json')) throw new CliError('USAGE');
    const root = await rootForGroup();
    const sessions = await listWorkspaceSessions(root);
    const items =
      group === 'session'
        ? sessions
        : sessions
            .filter((s) => s.latestRunId)
            .map((s) => ({ id: s.latestRunId, title: s.title, status: s.latestRunStatus }));
    if (json) process.stdout.write(JSON.stringify({ ok: true, result: items }) + '\n');
    else {
      if (process.stdout.isTTY) process.stdout.write(formatActivityList(group, items) + '\n');
      else
        for (const item of items)
          process.stdout.write(
            item.title.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') + ' · ' + item.status + ' · ' + item.id + '\n',
          );
      if (!process.stdout.isTTY && !items.length) process.stdout.write('当前工作区还没有记录。\n');
      if (group === 'session' && tty && !action) {
        const { pickAction } = await import('./menu.js');
        const selected = await pickAction('打开对话', ['新建对话', ...sessions.map((s) => s.title), '返回']);
        const { startRepl } = await import('./repl.js');
        if (selected === 0) return startRepl({ workdir: root });
        const session = sessions[selected - 1];
        if (session) return startRepl({ workdir: root, sessionId: session.id });
      }
    }
    return;
  }
  if (group === 'session' && action === 'new')
    return runSubcommand(await rootForGroup(), ['session', ...tail]);
  if (group === 'run' && action && ['show', 'attach', 'cancel', 'wait'].includes(action))
    return runSubcommand(await rootForGroup(), [action === 'show' ? 'query' : action, ...tail]);
  if (group && ['config', 'mcp', 'skill', 'sandbox'].includes(group) && !action && tty) {
    const { manageSettings } = await import('./settings-menu.js');
    await manageSettings(group, await rootForGroup());
    return;
  }
  if (group && knownSubcommands.has(group)) {
    await runSubcommand(await rootForGroup(), args);
    return;
  }
  if (group === 'provider') {
    await executeProvider(args.slice(1), workspace === undefined ? undefined : await rootForGroup());
    return;
  }
  if (group === 'config') {
    await runConfigCommand([...(workspace ? ['--workspace', workspace] : []), ...args.slice(1)]);
    return;
  }
  if (group === 'mode') {
    const { runModeCommand } = await import('./mode-cli.js');
    process.exitCode = await runModeCommand(
      action === '--json' ? ['list', ...args.slice(1)] : args.slice(1),
      await rootForGroup(),
    );
    return;
  }
  if (group === 'skill') {
    const root = await rootForGroup();
    const { runSkillCommand } = await import('./skill-cli.js');
    await runSkillCommand(action === '--json' ? ['list', ...args.slice(1)] : args.slice(1), root);
    return;
  }
  if (group === 'mcp') {
    const root = await rootForGroup();
    const { runMcpCommand } = await import('./mcp-cli.js');
    await runMcpCommand(action === '--json' ? ['list', ...args.slice(1)] : args.slice(1), root);
    return;
  }
  if (group === 'permissions') {
    const { permissionsText } = await import('./permissions-cli.js');
    process.stdout.write(permissionsText(await rootForGroup(), args.slice(1), !!process.stdout.isTTY) + '\n');
    return;
  }
  if (group === 'artifacts') {
    const { runArtifacts } = await import('./artifacts-cli.js');
    await runArtifacts(args.slice(1), await rootForGroup());
    return;
  }
  if (group === 'sandbox') {
    const root = await rootForGroup();
    const { runSandboxCommand } = await import('./sandbox-cli.js');
    await runSandboxCommand(args.slice(1), root);
    return;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        run: { type: 'string' },
        member: { type: 'string' },
        remote: { type: 'string' },
        'token-stdin': { type: 'boolean' },
        profile: { type: 'string' },
        'task-profile': { type: 'string' },
        mode: { type: 'string' },
        skill: { type: 'string', multiple: true },
        config: { type: 'string' },
        session: { type: 'string' },
        'allow-unsafe-sandbox-fallback': { type: 'boolean' },
      },
    });
  } catch {
    throw new CliError('USAGE');
  }
  const values = parsed.values;
  if (values.remote && parsed.positionals[0] === 'steer') {
    const [, content] = parsed.positionals;
    if (
      typeof values.remote !== 'string' ||
      typeof values.run !== 'string' ||
      !values.run ||
      !content?.trim() ||
      parsed.positionals.length !== 2 ||
      Object.keys(values).some((k) => !['remote', 'run', 'member', 'token-stdin'].includes(k))
    )
      throw new CliError('USAGE');
    const { openRemote } = await import('./access-cli.js');
    const { remoteSteer, formatDelivery } = await import('./remote-repl.js');
    const receipt = await remoteSteer(
      await openRemote(values.remote, !!values['token-stdin']),
      values.run,
      content,
      typeof values.member === 'string' ? { memberId: values.member } : {},
    );
    process.stdout.write(formatDelivery(receipt) + '\n');
    return;
  }
  if (parsed.positionals.length || values.run !== undefined || values.member !== undefined)
    throw new CliError('USAGE');
  if (values.remote !== undefined || values['token-stdin']) {
    if (
      typeof values.remote !== 'string' ||
      !values.remote ||
      Object.keys(values).some((key) => !['remote', 'session', 'token-stdin'].includes(key))
    )
      throw new CliError('USAGE');
    const { openRemote } = await import('./access-cli.js');
    const { runRemoteRepl } = await import('./remote-repl.js');
    return runRemoteRepl(
      await openRemote(values.remote, !!values['token-stdin']),
      typeof values.session === 'string' ? values.session : undefined,
    );
  }
  const modeRef = typeof values.mode === 'string' ? values.mode : undefined;
  const skillRefs = Array.isArray(values.skill) ? (values.skill as string[]) : undefined;
  if (
    (modeRef !== undefined && !modeSelectorPattern.test(modeRef)) ||
    skillRefs?.some((ref) => !contextExtensionRefPattern.test(ref))
  )
    throw new CliError('USAGE');

  const workdir = await rootForGroup();
  if (tty && args.length === 0) {
    const inspection = await inspectUserConfig(workdir);
    if (!inspection.files.workspaceConfig.exists) {
      const { listProviderLogins } = await import('./auth-config.js');
      const models = await listProviderLogins(process.env, workdir);
      if (!models.some((m) => m.selected && m.supported && m.configured)) {
        const { pickAction } = await import('./menu.js');
        if ((await pickAction('尚未设置可用的 AI 服务。', ['现在设置', '暂时跳过'])) === 0)
          await executeProvider(['add'], workdir);
      }
    }
  }
  const { startRepl } = await import('./repl.js');
  await startRepl({
    workdir,
    ...(typeof values.config === 'string' ? { config: values.config } : {}),
    ...(typeof values.profile === 'string' ? { profile: values.profile } : {}),
    ...(typeof values['task-profile'] === 'string' ? { taskProfile: values['task-profile'] } : {}),
    ...(modeRef ? { modeRef } : {}),
    ...(skillRefs ? { skillRefs } : {}),
    ...(typeof values.session === 'string' ? { sessionId: values.session } : {}),
    ...(values['allow-unsafe-sandbox-fallback'] ? { allowUnsafeSandboxFallback: true } : {}),
  });
}

function prioritizeConfiguredSubmission(args: string[]): void {
  const first = args[0];
  const offset = first === '--config' ? 2 : first?.startsWith('--config=') ? 1 : 0;
  const command = args[offset];
  if (offset && (command === 'exec' || command === 'submit')) {
    args.splice(offset, 1);
    args.unshift(command);
  }
}

async function runSubcommand(root: string, subArgv: string[]): Promise<void> {
  if (subArgv[0] === 'doctor') {
    const { runDoctorCommand } = await import('./doctor-cli.js');
    process.exitCode = await runDoctorCommand(subArgv.slice(1), root);
    return;
  }
  const args = argumentsFor(subArgv);
  if (args.name === 'web' || (args.name === 'shutdown' && args.runId === 'web')) {
    const result = await execute(root, args);
    output({ ok: true, result });
    if (args.values.open && result.webLogin && !(await openBoardUrl(result.webLogin.url)))
      process.stderr.write('无法打开默认浏览器，请使用输出的登录链接。\n');
    return;
  }
  const launchOptions: HostLaunchOptions = {
    detach: true,
    ...(args.values.config ? { config: path.resolve(args.values.config) } : {}),
    ...(args.values.mode ? { mode: args.values.mode } : {}),
    ...(args.values['allow-unsafe-sandbox-fallback'] ? { allowUnsafeSandboxFallback: true } : {}),
  };
  if (args.name === 'exec') return runManagedExec(root, args, launchOptions);
  const startHost = args.values['start-host'] && args.name !== 'help' && args.name !== 'shutdown';
  if (args.name !== 'attach' && args.name !== 'wait') {
    const prompt = args.name === 'submit' ? await readSubmissionPrompt(args.values) : undefined;
    if (startHost) await ensureHost(root, launchOptions);
    else if (launchOptions.config) await connectHost(root, launchOptions);
    const result = await execute(root, { ...args, ...(prompt === undefined ? {} : { prompt }) });
    output({ ok: true, commandId: args.commandId, result });
    if (['query', 'refresh', 'progress'].includes(args.name)) runExit(result);
    return;
  }
  let host = startHost ? await ensureHost(root, launchOptions) : undefined;
  const stop = new AbortController();
  const detach = () => stop.abort();
  process.once('SIGINT', detach);
  process.once('SIGTERM', detach);
  try {
    const result = await attach(
      root,
      {
        ...args,
        ...(startHost &&
          args.values.reconnect && {
            async recoverLocalHost(code, signal) {
              host = await recoverHost(root, host, launchOptions, code, signal);
            },
          }),
      },
      (frame) => {
        if (args.name === 'attach' || !frame.ok) output(frame);
      },
      stop.signal,
    );
    if (result.detached) {
      output({ ok: true, type: 'detached', result: { runId: args.runId, cursor: result.cursor } });
      process.exitCode = 130;
    } else {
      if (args.name === 'wait') output({ ok: true, result: { runId: args.runId, ...result } });
      runExit(result);
    }
  } finally {
    process.off('SIGINT', detach);
    process.off('SIGTERM', detach);
  }
}

async function runManagedExec(
  root: string,
  args: ReturnType<typeof argumentsFor>,
  launchOptions: HostLaunchOptions,
): Promise<void> {
  const rawTimeout = args.values['timeout-ms'];
  const timeoutMs = rawTimeout === undefined || rawTimeout === '0' ? 0 : integer(rawTimeout, 0, 2147483647);
  const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const stop = new AbortController();
  const signal = deadline ? AbortSignal.any([stop.signal, deadline]) : stop.signal;
  const interrupt = () => stop.abort(130);
  const terminate = () => stop.abort(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  let runId: string | undefined;
  const progress = (frame: CliOutput) => output(frame, process.stderr);
  try {
    const prompt = await readSubmissionPrompt(args.values, signal);
    const permissionMode = args.permissionMode ?? (await inspectHostPermission(root, launchOptions, signal));
    if (!permissionMode)
      throw new UsageError(
        'saturn exec 需要明确的权限策略。请传 --permission-mode strict|default|full，或在配置中设置 run_defaults.permission_mode。',
      );
    let host = await ensureHost(root, launchOptions, signal);
    signal.throwIfAborted();
    // Once submission starts, wait for its receipt so an interrupt can cancel the admitted Run.
    const submitted = await execute(root, { ...args, permissionMode, prompt });
    runId = submitted.runId;
    if (!runId) throw new CliError('INVALID_REPLY');
    progress({ ok: true, type: 'submitted', commandId: args.commandId, result: submitted });
    const result = await attach(
      root,
      {
        ...args,
        runId,
        values: { ...args.values, 'timeout-ms': '0', reconnect: true },
        async recoverLocalHost(code, signal) {
          host = await recoverHost(root, host, launchOptions, code, signal);
        },
      },
      progress,
      signal,
    );
    if (result.detached) signal.throwIfAborted();
    if (!result.status) throw new CliError('INVALID_REPLY');
    output({ ok: true, type: 'result', result: { runId, ...result } });
    if (result.status === 'paused') process.exitCode = 6;
    else runExit(result);
  } catch (error) {
    if (runId && signal.aborted)
      await sendHostCommand(
        root,
        {
          type: 'run.cancel',
          runId,
          reason: typeof signal.reason === 'number' ? 'Managed execution interrupted' : 'Execution timeout',
        },
        { timeoutMs: 5000 },
      ).catch(() => undefined);
    if (!signal.aborted) throw error;
    if (typeof signal.reason === 'number') {
      output({ ok: true, type: 'interrupted', result: runId ? { runId } : {} });
      process.exitCode = signal.reason;
    } else {
      output({ ok: false, type: 'timeout', error: errorValue(new CliError('EXEC_TIMEOUT')) });
      process.exitCode = 124;
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function output(value: CliOutput, destination: NodeJS.WritableStream = process.stdout): void {
  if (json) {
    process.stdout.write(JSON.stringify(value) + '\n');
    return;
  }
  if (!value.ok) {
    printProblem(formatCommandDiagnostic(value.error));
    return;
  }
  const result = value.result;
  function writeGatewayStatus(web: NonNullable<CliResult['webGateway']>) {
    destination.write(
      'Web gateway ' +
        web.status +
        (web.status === 'running' ? ' ' + web.url + ' PID=' + web.pid : '') +
        ' log=' +
        web.logPath +
        '\n',
    );
  }
  const tty = destination === process.stdout && !!process.stdout.isTTY;
  if (result.help) {
    destination.write((tty ? formatHelp(result.help) : result.help) + '\n');
    return;
  }
  if (result.webOrgInit) {
    destination.write(
      '管理员 ' + result.webOrgInit.username + '\n一次性初始密码 ' + result.webOrgInit.password + '\n',
    );
    return;
  }
  if (result.webLogin) {
    destination.write(result.webLogin.url + '\n');
    return;
  }
  if (result.webShutdown) {
    destination.write(result.webShutdown.alreadyStopped ? 'Web 网关未运行。\n' : 'Web 网关已关闭。\n');
    return;
  }
  if (tty && result.epoch && result.activeMode) {
    const { webGateway, ...host } = result;
    const status = parseHostStatusResult(host);
    if (status) {
      destination.write(formatStatus(status) + '\n');
      if (webGateway) writeGatewayStatus(webGateway);
      return;
    }
  }
  const ui = tty ? cliDisplay() : undefined;
  function field(name: string, text: string, plain: string) {
    destination.write((ui ? ui.key(name, text) : plain) + '\n');
  }
  if (ui && (result.runId || result.sessionId || result.workspaceId))
    destination.write(ui.title(result.runId ? '运行' : result.sessionId ? '会话' : '工作区') + '\n\n');
  if (value.commandId) field('命令', value.commandId, 'commandId=' + value.commandId);
  if (result.runId) {
    const run = result.runId + (result.status ? ' ' + result.status : '');
    field('运行', run, 'Run ' + run);
  }
  if (result.sessionId) field('会话', result.sessionId, 'Session ' + result.sessionId);
  if (result.workspaceId) field('工作区', result.workspaceId, 'Workspace ' + result.workspaceId);
  if (result.cursor !== undefined) field('游标', String(result.cursor), 'cursor=' + result.cursor);
  if (result.compactionId)
    destination.write('Compaction ' + result.compactionId + ' replaced=' + result.replacedCount + '\n');
  if (result.compacted === false)
    destination.write('No eligible history to compact. Recent conversation was kept.\n');
  if (result.pauseReason) destination.write('Paused: ' + result.pauseReason + '\n');
  if (result.deliveryOutcome && result.deliveryOutcome !== result.status)
    field('Delivery', result.deliveryOutcome, 'deliveryOutcome=' + result.deliveryOutcome);
  if (result.completionWarning)
    destination.write('Completion warning: ' + result.completionWarning.message + '\n');
  if (result.error) process.stderr.write(formatDiagnosticReference(result.error) + '\n');
  for (const turn of result.turns ?? []) destination.write('Turn ' + turn.id + ' ' + turn.status + '\n');
  for (const step of result.steps ?? [])
    destination.write('Step ' + step.id + ' ' + step.kind + ' ' + step.status + '\n');
  if (result.plan) {
    destination.write(`Plan ${result.plan.decision} reason=${result.plan.reason}\n`);
    if (result.plan.summary) destination.write(`Summary: ${result.plan.summary}\n`);
  }
  if (result.concurrency !== undefined) destination.write('Team concurrency=' + result.concurrency + '\n');
  for (const member of result.members ?? [])
    destination.write(
      `Agent ${member.id} ${member.status} session=${member.agentSessionId}${member.parent ? ` parent=${member.parent}` : ''}\n`,
    );
  for (const task of result.tasks ?? [])
    destination.write(`Task ${task.memberId} ${task.status}\n${task.task}\n`);
  for (const message of result.inbox ?? [])
    destination.write(
      `Report ${message.from} -> ${message.to} ${message.readAt ? 'read' : 'unread'} ${message.sentAt}\n${message.text}\n`,
    );
  for (const tool of result.tools ?? []) {
    destination.write('Tool ' + tool.call.id + ' ' + tool.call.toolName + ' ' + tool.status + '\n');
    if (tool.approval?.status === 'pending')
      destination.write(
        'Approval ' + tool.approval.request.approvalId + ' toolCallId=' + tool.call.id + ' pending\n',
      );
  }
  for (const event of result.events ?? []) {
    if (event.type === 'model.failed' && event.error) {
      destination.write(`${event.position} ${event.type} ${renderModelFailure(event)}\n`);
      continue;
    }
    destination.write(event.position + ' ' + event.type + (event.text ? '\n' + event.text : '') + '\n');
    if (event.type === 'run.team.planned' && event.decision)
      destination.write(`Plan ${event.decision} reason=${event.reason ?? ''}\n`);
    if (event.type === 'run.team.message.sent' && event.from && event.to)
      destination.write(`Report ${event.from} -> ${event.to}\n${event.text ?? ''}\n`);
    if (event.approval)
      destination.write(
        'Approval ' + event.approval.approvalId + ' toolCallId=' + event.approval.toolCallId + ' pending\n',
      );
    if (event.error) process.stderr.write(formatDiagnosticReference(event.error) + '\n');
  }
  if (result.epoch) destination.write('Host epoch=' + result.epoch + '\n');
  if (!tty && result.epoch && result.activeMode) {
    const status = parseHostStatusResult(result);
    if (status?.hostPid) destination.write('PID ' + status.hostPid + '\n');
    if (status?.lastActivityAt)
      destination.write('最近活动 ' + status.lastActivityAt + '  ·  ' + idleDescription(status) + '\n');
  }
  if (result.host?.status === 'stopped') destination.write('Host stopped · saturn hosts\n');
  if (result.webGateway) writeGatewayStatus(result.webGateway);
  if (result.stopping) field('Host', '正在停止', 'Host stopping');
}

function runExit(result: Pick<CliResult, 'status'>): void {
  if (result.status === 'failed') process.exitCode = 4;
  if (result.status === 'cancelled') process.exitCode = 5;
}

function errorValue(error: CliError) {
  const { code, diagnosticId, retryable, commandDetail } = error;
  return {
    code,
    diagnosticId,
    retryable,
    ...(error instanceof CommandError ? { detail: error.detail } : {}),
    ...(error instanceof AuthError && error.configProblem ? error.configProblem : {}),
    ...(commandDetail ? { commandDetail } : {}),
    ...(error instanceof SubmissionReceiptError ? { submissionId: error.submissionId } : {}),
  };
}

function printProblem(message: string) {
  if (!process.stderr.isTTY) return process.stderr.write(message + '\n');
  const ui = cliDisplay(true, process.stderr.columns);
  return process.stderr.write(
    ui.paint('status.error', '✕ Saturn') + '  ' + message.split('\n').map(cleanText).join('\n  ') + '\n',
  );
}

main()
  .then(async () => {
    if (showUpdate && !process.exitCode)
      await printUpdateNotice().catch(() => {
        /* Cache failures are silent. */
      });
  })
  .catch((error) => {
    const safe = error instanceof CliError ? error : new CliError('COMMAND_FAILED');
    if (json) output({ ok: false, error: errorValue(safe) });
    else if (safe instanceof CommandError) printProblem(safe.detail);
    else if (safe.code === 'USAGE') {
      let target: string[] = [];
      try {
        target = helpTarget(stripWorkspaceFlag(argv).rest);
      } catch {
        // An invalid workspace argument can prevent command lookup.
      }
      printProblem(`参数无法识别。运行 saturn ${[...target, '--help'].join(' ')} 查看用法。`);
    } else if (safe.code === 'HOST_UNAVAILABLE')
      printProblem('当前工作区尚未连接。运行 saturn hosts 查看本机 Host，或运行 saturn 打开工作台。');
    else output({ ok: false, error: errorValue(safe) });
    process.exitCode = exitCode(safe.code);
  });
