import { addAbortListener } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  contextExtensionRefPattern,
  DEFAULT_MODE_REF,
  DEFAULT_SESSION_LIST_LIMIT,
  discoverAgentSkills,
  modeSelectorPattern,
  parseTeamConfig,
  resolveModeSelector,
} from '@saturn-universe/protocol';
import type {
  DiscoveredSkillSummary,
  HostProfileSummary,
  HostStatusSnapshot,
  PermissionMode,
  SessionListItem,
  SessionSummary,
} from '@saturn-universe/protocol';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { closestCommand } from './cli-help.js';
import { configActions, inspectCliConfig } from './config-cli.js';
import {
  compactionArguments,
  compactionOptions,
  compactionOptionUsage,
  compactRun,
  nothingToCompact,
} from './compaction-command.js';
import type { ChoicePrompt, SlashCommandHint } from './composer.js';
import {
  ensureHostWorkspace,
  reconcileRunTool,
  resolveRunApproval,
  sendHostCommand,
} from './host-command.js';
import { stopHost } from './host-launcher.js';
import type { ManagedHost } from './host-launcher.js';
import {
  reconciliationCommand,
  reconciliationOptions,
  toolReconciliationDecision,
  toolReconciliationPrompt,
} from './reconcile-command.js';
import { applyReplMode, applyReplSessionMode } from './repl-host.js';
import { formatBoardUrlForSession } from './board-url.js';
import type { ReplHostState } from './repl-host.js';
import {
  renderConfigCheck,
  renderConfigInit,
  renderConfigSummary,
  renderReplHelp,
  renderShortcutHelp,
  renderTeamBoard,
  renderUsageCard,
} from './renderer.js';
import {
  initUserConfig,
  syncUserConfigDefaults,
  type SaveUserConfigResult,
  type UserConfigDefaultsPatch,
} from './user-config.js';
import {
  authenticateMcpServer,
  formatMcpServerStatus,
  listMcpServersInfo,
  setWorkspaceMcpTrust,
} from './mcp-cli.js';
import { exportSessionToJsonl, formatByteSize } from './export.js';
import { subscriptionUsage } from './subscription-usage.js';
import type { ProviderWizardResult } from './tui-provider-wizard.js';
import { formatTokenCompact } from './usage.js';
import { operatorCommand } from './operator-command.js';
import { themeHint } from './tui-theme.js';

export const SLASH_COMMAND_HINTS: readonly (SlashCommandHint & { readonly takesArgs?: boolean })[] = [
  {
    command: '/provider',
    summary: '添加或更新 AI Provider',
    takesArgs: false,
    submitWithoutArgs: true,
  },
  {
    command: '/model',
    summary: '选择模型和思考强度',
    takesArgs: false,
    submitWithoutArgs: true,
    currentValue: (ctx) => ctx.profileName,
    argOptions: (args, ctx) => {
      const profiles = (ctx.availableProfiles ?? []).map((profile) => ({
        value: profile.name,
        summary: profileSummary(profile),
        current: profile.name === ctx.profileName,
      }));
      const info = { value: '--info', summary: '查看模型能力、推理预算与订阅额度，不切换模型' };
      if (args.length === 1) return args[0] === '--info' ? profiles : [info];
      if (args.length) return [];
      return [...profiles, { value: 'default', summary: '恢复使用 Host 默认模型' }, info];
    },
  },
  {
    command: '/effort',
    submitWithoutArgs: true,
    summary: '切换思考强度 (/effort worker <level>)',
    takesArgs: true,
    currentValue: (ctx) => ctx.reasoningEffort ?? '(default)',
    argOptions: (args, ctx) => {
      const supported =
        ctx.availableReasoningEfforts && ctx.availableReasoningEfforts.length > 0
          ? ctx.availableReasoningEfforts
          : ['low', 'medium', 'high', 'max'];
      if (args.length === 1 && args[0]?.toLowerCase() === 'worker') {
        return [
          ...supported.map((level) => ({
            value: level,
            summary: '设置子代理思考强度',
            current: ctx.workerReasoningEffort === level,
          })),
          { value: 'off', summary: '关闭子代理思考强度', current: ctx.workerReasoningEffort === 'off' },
          { value: 'default', summary: '恢复子代理默认思考强度' },
        ];
      }
      if (args.length === 0) {
        return [
          ...supported.map((level) => ({
            value: level,
            summary: '切换当前模型思考强度',
            current: ctx.reasoningEffort === level,
          })),
          { value: 'off', summary: '关闭思考强度', current: ctx.reasoningEffort === 'off' },
          { value: 'default', summary: '恢复模型默认思考强度' },
          { value: 'worker', summary: '覆盖子代理思考强度 (/effort worker <level>)', appendSpace: true },
        ];
      }
      return [];
    },
  },
  {
    command: '/mode',
    submitWithoutArgs: true,
    summary: '切换当前会话或 Host Mode',
    takesArgs: true,
    currentValue: (ctx) =>
      ctx.activeMode
        ? `${ctx.activeMode.displayName} (${ctx.activeMode.ref})`
        : (ctx.modeRef ?? DEFAULT_MODE_REF),
    argOptions: (_args, ctx) =>
      (ctx.availableModes ?? []).map((m) => ({
        value: m.ref,
        summary: `${m.displayName} — ${m.description}`,
        current: m.ref === (ctx.activeMode?.ref ?? ctx.modeRef),
      })),
  },
  {
    command: '/permission',
    submitWithoutArgs: true,
    summary: '设置工具审批模式 (strict|default|full)',
    takesArgs: true,
    currentValue: (ctx) => ctx.permissionMode ?? 'default',
    argOptions: (_args, ctx) => [
      {
        value: 'strict',
        summary: '工作区内仅只读与只读插件自动放行，写入/命令/越界路径与插件写工具需审批',
        current: ctx.permissionMode === 'strict',
      },
      {
        value: 'default',
        summary: '工作区内读写/命令及白名单插件自动放行，越界路径与外部写工具需审批',
        current: (ctx.permissionMode ?? 'default') === 'default',
      },
      {
        value: 'full',
        summary: '全自动放行工作区内外普通操作与已授权 MCP/插件（保留安全硬防线）',
        current: ctx.permissionMode === 'full',
      },
    ],
  },
  { command: '/sandbox', summary: '查看当前沙箱与容器状态', takesArgs: false },
  {
    command: '/permissions',
    summary: '查看和收紧工作区权限、撤销授权',
    takesArgs: true,
    submitWithoutArgs: true,
  },
  { command: '/artifacts', summary: '查看本会话已保存的成果与导出方法', takesArgs: true },
  { command: '/new', summary: '新建并切换到新会话', takesArgs: true },
  { command: '/session', summary: '选择历史会话，不恢复执行', takesArgs: true, submitWithoutArgs: true },
  {
    command: '/resume',
    summary: '恢复最近会话或指定 sessionId/runId',
    takesArgs: true,
    submitWithoutArgs: true,
  },
  { command: '/attach', summary: '重新附着到运行中的任务', takesArgs: true, submitWithoutArgs: true },
  { command: '/reconcile', summary: '核对结果未确认的工具操作', takesArgs: true, submitWithoutArgs: true },
  { command: '/respond', summary: '回应或取消当前运行的人工请求', takesArgs: true },
  { command: '/approve', summary: '批准待审批的工具调用', takesArgs: true },
  { command: '/deny', summary: '拒绝待审批的工具调用', takesArgs: true },
  { command: '/compact', summary: '压缩上下文', takesArgs: true },
  { command: '/usage', summary: '查看上下文占用、Token、速率与花费', takesArgs: false },
  {
    command: '/team',
    submitWithoutArgs: true,
    summary: '启动 Agent Team 或查看团队状态',
    takesArgs: true,
    argOptions: (args, ctx) => {
      const last = args[args.length - 1];
      if (last === '--preset') {
        return (ctx.availableTeamPresets ?? []).map((preset) => ({
          value: preset,
          summary: '使用该团队预设',
          appendSpace: true,
        }));
      }
      if (last === '--concurrency' || last === '--max-members' || last === '--file') {
        return [];
      }
      return [
        { value: '--concurrency', summary: '最大并发卫星数 (1-16)', appendSpace: true },
        { value: '--max-members', summary: '最大团队成员数 (1-15)', appendSpace: true },
        { value: '--preset', summary: '使用预置团队模板', appendSpace: true },
        { value: '--file', summary: '从 JSON 配置文件加载团队', appendSpace: true },
      ];
    },
  },
  {
    command: '/skill',
    submitWithoutArgs: true,
    summary: '查看或开关 Skills',
    takesArgs: true,
    currentValue: (ctx) => {
      const discovered = ctx.discoveredSkills ?? [];
      if (discovered.length) {
        const disabled = new Set(ctx.disabledSkills ?? []);
        const enabled = discovered.filter((item) => !disabled.has(item.name)).length;
        return `${enabled}/${discovered.length} active`;
      }
      return ctx.skillRefs.length ? ctx.skillRefs.join(', ') : '(none)';
    },
    argOptions: (args, ctx) => {
      const discovered = ctx.discoveredSkills ?? [];
      const disabled = new Set(ctx.disabledSkills ?? []);
      if (args.length === 0) {
        return [
          { value: 'list', summary: '列出自动发现及已启用的 Skills' },
          { value: 'show', summary: '查看某个 Skill 的详细说明与资源', appendSpace: true },
          { value: 'toggle', summary: '启用或停用自动发现的 Skill', appendSpace: true },
          { value: 'enable', summary: '启用自动发现的 Skill', appendSpace: true },
          { value: 'disable', summary: '在当前会话停用自动发现的 Skill', appendSpace: true },
          { value: 'add', summary: '启用 Skill 或添加版本化 Skill', appendSpace: true },
          { value: 'remove', summary: '移除版本化 Skill 或停用 Skill', appendSpace: true },
          { value: 'clear', summary: '重置 Skill 选择（全部启用/清空手动项）' },
        ];
      }
      if (args.length === 1) {
        const sub = args[0]?.toLowerCase();
        if (sub === 'show' || sub === 'info' || sub === 'toggle') {
          return discovered.map((s) => ({
            value: s.name,
            summary: `[${s.scope}] ${s.description}`,
            current: !disabled.has(s.name),
          }));
        }
        if (sub === 'enable') {
          return discovered
            .filter((s) => disabled.has(s.name))
            .map((s) => ({
              value: s.name,
              summary: `[${s.scope}] ${s.description}`,
              current: false,
            }));
        }
        if (sub === 'disable') {
          return discovered
            .filter((s) => !disabled.has(s.name))
            .map((s) => ({
              value: s.name,
              summary: `[${s.scope}] ${s.description}`,
              current: true,
            }));
        }
        if (sub === 'add') {
          return [
            ...discovered.map((s) => ({
              value: s.name,
              summary: `[${s.scope}] ${s.description}`,
              current: !disabled.has(s.name),
            })),
            ...(ctx.availableSkills ?? []).map((s) => ({
              value: s,
              summary: '启用版本化 Skill',
              current: ctx.skillRefs.includes(s),
            })),
          ];
        }
        if (sub === 'remove') {
          return [
            ...ctx.skillRefs.map((s) => ({
              value: s,
              summary: '移除该版本化 Skill',
              current: true,
            })),
            ...discovered
              .filter((s) => !disabled.has(s.name))
              .map((s) => ({
                value: s.name,
                summary: `[${s.scope}] 停用该 Skill`,
                current: true,
              })),
          ];
        }
      }
      return [];
    },
  },
  {
    command: '/mcp',
    submitWithoutArgs: true,
    summary: '管理 MCP 服务、凭据与项目信任',
    takesArgs: true,
    currentValue: (ctx) => {
      const servers = ctx.mcpServers ?? [];
      if (!servers.length) return '(none)';
      const ready = servers.filter((s) => s.discovery === 'ready').length;
      return `${ready}/${servers.length} ready`;
    },
    argOptions: (args, ctx) => {
      const servers = ctx.mcpServers ?? [];
      if (args.length === 0) {
        return [
          { value: 'list', summary: '列出已配置的 MCP 服务器、状态与工具数' },
          { value: 'status', summary: '查看 MCP 连接与信任状态' },
          { value: 'trust', summary: '信任当前工作区的 .mcp.json 并连接服务' },
          { value: 'untrust', summary: '撤销当前工作区 .mcp.json 信任' },
          { value: 'show', summary: '查看指定 MCP 服务器详情', appendSpace: true },
          { value: 'auth', summary: '隐藏输入 HTTP MCP 凭据并重新连接', appendSpace: true },
        ];
      }
      const action = args[0]?.toLowerCase();
      if (args.length === 1 && (action === 'show' || action === 'get' || action === 'auth')) {
        return servers
          .filter((s) => action !== 'auth' || s.transport === 'http')
          .map((s) => ({
            value: s.id,
            summary: s.discovery === 'ready' ? `${s.discovery} · ${s.toolCount} tools` : s.discovery,
            current: s.discovery === 'ready',
          }));
      }
      return [];
    },
  },
  { command: '/queue', summary: '查看、编辑和排序待发消息' },
  { command: '/search', summary: '搜索执行记录 · Ctrl+F' },
  { command: '/diff', summary: '查看 Git 工作区差异' },
  { command: '/checkpoint', summary: '为下一次任务记录文件检查点' },
  { command: '/undo', summary: '选择并恢复检查点中的文件' },
  { command: '/fork', summary: '从近期对话创建分支草稿' },
  { command: '/rewind', summary: '从选定消息创建分支草稿' },
  { command: '/btw', summary: '旁白问答（不写入历史）', takesArgs: true },
  {
    command: '/config',
    submitWithoutArgs: true,
    summary: '查看或初始化 ~/.saturn/ 配置',
    takesArgs: true,
    currentValue: (ctx) => ctx.configSource ?? 'none',
    argOptions: () => [
      { value: 'show', summary: '查看当前配置摘要' },
      { value: 'check', summary: '检查配置文件与凭证就绪状态' },
      { value: 'init', summary: '初始化 ~/.saturn/ 配置目录' },
    ],
  },
  { command: '/export', summary: '导出完整会话为 JSONL', takesArgs: true },
  { command: '/cancel', summary: '取消当前 Run', takesArgs: true },
  { command: '/clear', summary: '清屏', takesArgs: false },
  themeHint,
  { command: '/update', summary: '检查并安装 Saturn 更新', takesArgs: false },
  { command: '/help', summary: '命令与快捷键速查', takesArgs: false },
  {
    command: '/hosts',
    summary: '跨工作区查看和清理本地 Host',
    takesArgs: true,
    submitWithoutArgs: true,
    argOptions: (args) =>
      args.length === 0
        ? [
            { value: 'list', summary: '查看所有 Host' },
            { value: 'stop', summary: '按 PID 停止空闲 Host', appendSpace: true },
            { value: 'prune', summary: '预览空闲旧版 Host 清理' },
          ]
        : args.length === 1 && args[0] === 'prune'
          ? [{ value: '--dry-run', summary: '仅预览清理，不停止 Host' }]
          : [],
  },
  { command: '/shutdown', summary: '关闭当前工作区 Host', takesArgs: false },
  { command: '/exit', summary: '退出 Saturn', takesArgs: false },
];

export const SLASH_COMMAND_NAMES = SLASH_COMMAND_HINTS.map((item) => item.command);
export const MORE_RESUME_SESSIONS = 'saturn:more-resume-sessions';

export interface ResumeSessionPage {
  readonly canLoadMore: boolean;
  readonly focusedId?: string | undefined;
}

export type ResumeSessionList =
  | {
      readonly kind: 'page';
      readonly sessions: readonly SessionListItem[];
      readonly canLoadMore: boolean;
    }
  | { readonly kind: 'resume-run' | 'unavailable' };

export type ResumeSessionSelection =
  | { readonly kind: 'selected'; readonly id: string }
  | { readonly kind: 'resume-run' | 'empty' }
  | null;

export type LoadResumeSessions = (signal: AbortSignal) => Promise<ResumeSessionList>;

export interface ReplState extends ReplHostState {
  sessionId?: string | undefined;
  member?: SessionSummary['member'] | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  taskProfile?: string | undefined;
  reasoningEffort?: string | undefined;
  profileDefaultReasoningEffort?: string | null | undefined;
  workerReasoningEffort?: string | undefined;
  hasRunHistory?: boolean | undefined;
  skillRefs: string[];
  disabledSkills?: string[] | undefined;
  permissionMode: PermissionMode;
  userMutatedDefaults?: Set<'permission' | 'effort' | 'workerEffort' | 'profile' | 'mode'> | undefined;
  lastRunId?: string | undefined;
  readonly runCursors: Map<string, string>;
}

export interface TeamHintConfig {
  readonly force?: boolean;
  readonly concurrency?: number;
  readonly maxMembers?: number;
}

export interface SubmitRunOptions {
  readonly text: string;
  readonly teamHint?: TeamHintConfig;
  readonly teamPreset?: string;
  readonly team?: ReturnType<typeof parseTeamConfig>;
}

export interface ReplHooks {
  readonly signal?: AbortSignal;
  write(text: string): void;
  writeLine(text: string): void;
  submitAndFollow(options: SubmitRunOptions): Promise<void>;
  followRun(runId: string, after?: string): Promise<void>;
  getFollowedRunId?(): string | undefined;
  getOperatorRequestRunId?(requestId: string): string | undefined;
  onOperatorResponse?(runId: string, requestId: string): void;
  ensureConnected(): Promise<ManagedHost>;
  refreshHostStatus(): Promise<HostStatusSnapshot | undefined>;
  isRunActive?(): boolean;
  steer?(content: string): Promise<void>;
  showSideQuestion?(question: string, ask: (signal?: AbortSignal) => Promise<string>): void;
  showInfoOverlay?(title: string, load: (signal?: AbortSignal) => Promise<string>, subtitle?: string): void;
  isPausedOrCheckpointedRun?(): boolean;
  retrySubmission?(): Promise<boolean>;
  previewSession?(sessionId: string): void;
  prepareResume?(
    previewList: boolean,
    signal?: AbortSignal,
    offset?: number,
  ): Promise<readonly SessionListItem[] | 'startup-failed' | undefined>;
  browseResumeSessions?(load: LoadResumeSessions): Promise<ResumeSessionSelection>;
  pickSession?(sessions: readonly SessionListItem[], page?: ResumeSessionPage): Promise<string | null>;
  promptChoice?(prompt: ChoicePrompt): Promise<string | null>;
  promptReconciliation?(prompt: ChoicePrompt): Promise<string | null>;
  runReconciliation?(runId: string, reconcile: (record: () => void) => Promise<boolean>): Promise<boolean>;
  openProviderWizard?(): Promise<ProviderWizardResult>;
  waitForProviderTransition?(): Promise<void>;
  switchMode?(targetMode: string): Promise<HostStatusSnapshot>;
  restartHost?(): Promise<HostStatusSnapshot>;
  promptMcpSecret?(label: string): Promise<string | null>;
  persistDefaults?(patch: UserConfigDefaultsPatch): Promise<SaveUserConfigResult>;
  getLiveMemberSession?(sessionId: string): SessionSummary | undefined;
  onSessionChanged?(info: SessionSummary): void | Promise<void>;
  onNewSession?(): void;
  interaction?(command: string): Promise<void>;
  onRunCancelRequested?(runId: string): void;
  checkSessionSwitch?(info: SessionSummary): void;
  getNavigationSignal?(): AbortSignal | undefined;
  renderBanner?(): string;
  clearScreen?(): void;
  boardInStatus?: boolean;
  requestUpdate?(): Promise<void>;
}

export function tokenizeCommandLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let escaping = false;
  let hasToken = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaping) current += '\\';
  if (quote) throw new Error('Unterminated quote in command');
  if (hasToken) tokens.push(current);
  return tokens;
}

export async function ensureWorkspaceId(state: ReplState, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!state.workspaceId) {
    const { workspaceId } = await ensureHostWorkspace(state.workdir, signal ? { signal } : undefined);
    signal?.throwIfAborted();
    state.workspaceId = workspaceId;
  }
  return state.workspaceId;
}

async function waitForResumeRead<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation();
  signal.throwIfAborted();
  // Leaving the picker cancels our wait for a shared operation such as Host startup.
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([cancelled, operation()]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

async function browseResumeSessions(
  state: ReplState,
  hooks: ReplHooks,
  allowResume = true,
): Promise<ResumeSessionSelection> {
  let firstPage = true;
  let usingPreview = false;
  let offset = 0;
  let sessions: readonly SessionListItem[] = [];
  const readPage = async (signal?: AbortSignal) => {
    await waitForResumeRead(() => hooks.ensureConnected(), signal);
    const workspaceId = await ensureWorkspaceId(state, signal);
    signal?.throwIfAborted();
    return sendHostCommand(
      state.workdir,
      {
        type: 'session.list',
        workspaceId,
        limit: DEFAULT_SESSION_LIST_LIMIT,
        ...(offset ? { offset } : {}),
      },
      { signal },
    );
  };
  const load = async (localSignal?: AbortSignal): Promise<ResumeSessionList> => {
    const signal =
      localSignal && hooks.signal
        ? AbortSignal.any([localSignal, hooks.signal])
        : (localSignal ?? hooks.signal);
    let preview: readonly SessionListItem[] | undefined;
    if (firstPage || usingPreview) {
      const prepare = hooks.prepareResume;
      if (prepare) {
        const previewList = usingPreview || (firstPage && !state.sessionId && !state.lastRunId);
        const prepared = await waitForResumeRead(() => prepare(previewList, signal, offset), signal);
        signal?.throwIfAborted();
        if (prepared === 'startup-failed') return { kind: 'unavailable' };
        preview = prepared;
      }
      if (allowResume && firstPage && hooks.isPausedOrCheckpointedRun?.()) return { kind: 'resume-run' };
    }
    usingPreview = preview !== undefined;
    const page = preview ?? (await readPage(signal));
    signal?.throwIfAborted();
    firstPage = false;
    offset += page.length;
    const shown = new Set(sessions.map(({ id }) => id));
    sessions = [...sessions, ...page.filter(({ id }) => !shown.has(id))];
    return { kind: 'page', sessions, canLoadMore: page.length === DEFAULT_SESSION_LIST_LIMIT };
  };

  const picked = hooks.browseResumeSessions
    ? await hooks.browseResumeSessions(load)
    : hooks.pickSession && (await chooseResumeSessionInLine(hooks.pickSession, load));
  if (picked?.kind === 'selected' && usingPreview) {
    hooks.previewSession?.(picked.id);
    if ((await hooks.prepareResume?.(false)) === 'startup-failed') return null;
  }
  return picked ?? null;
}

async function chooseResumeSessionInLine(
  pick: NonNullable<ReplHooks['pickSession']>,
  load: () => Promise<ResumeSessionList>,
): Promise<ResumeSessionSelection> {
  let previouslyShown = 0;
  for (;;) {
    const page = await load();
    if (page.kind === 'resume-run') return { kind: 'resume-run' };
    if (page.kind !== 'page') return null;
    const { sessions, canLoadMore } = page;
    if (!sessions.length) return { kind: 'empty' };
    const focusedId = previouslyShown ? (sessions[previouslyShown]?.id ?? sessions.at(-1)?.id) : undefined;
    const picked = await pick(sessions, { canLoadMore, focusedId });
    if (!picked) return null;
    if (picked !== MORE_RESUME_SESSIONS) return { kind: 'selected', id: picked };
    if (!canLoadMore) return null;
    previouslyShown = sessions.length;
  }
}

async function selectSession(state: ReplState, hooks: ReplHooks, sessionId: string, summary: SessionSummary) {
  state.sessionId = sessionId;
  state.member = summary.member;
  applyReplSessionMode(state, summary.modeRef);
  state.lastRunId = summary.latestRun?.id;
  state.hasRunHistory = (summary.runCount ?? 0) > 0 || state.lastRunId !== undefined;
  await hooks.onSessionChanged?.({ ...summary, id: sessionId });
}

async function switchSession(
  state: ReplState,
  hooks: ReplHooks,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) return;
  const live = hooks.getLiveMemberSession?.(sessionId);
  const session =
    live ?? (await sendHostCommand(state.workdir, { type: 'session.query', sessionId }, { signal }));
  if (signal?.aborted) return;
  hooks.checkSessionSwitch?.(session);
  await selectSession(state, hooks, sessionId, session);
}

export async function ensureSessionId(
  state: ReplState,
  title = 'CLI session',
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (state.sessionId) return state.sessionId;
  const workspaceId = await ensureWorkspaceId(state, signal);
  const created = await sendHostCommand(
    state.workdir,
    { type: 'session.create', workspaceId, title },
    signal ? { signal } : undefined,
  );
  state.sessionId = created.sessionId;
  return state.sessionId;
}

function parsePositiveInt(value: string | undefined, max: number, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${label} must be an integer between 1 and ${max}`);
  }
  return parsed;
}

function looksLikeRunId(value: string, lastRunId?: string): boolean {
  if (lastRunId && value === lastRunId) return true;
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) || /^run[-_]/i.test(value)
  );
}

function looksLikeTeamRunId(value: string, lastRunId?: string): boolean {
  if (lastRunId && value === lastRunId) return true;
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) || /^run[-_]\d/i.test(value)
  );
}

function looksLikeTurnId(value: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ||
    /^(?:turn[-_]|t[-_]\d)/i.test(value)
  );
}

function extractSaveFlag(args: readonly string[]): { readonly args: string[]; readonly save: boolean } {
  let save = false;
  const rest: string[] = [];
  for (const arg of args) {
    if (arg === '--save' || arg === '--global') save = true;
    else rest.push(arg);
  }
  return { args: rest, save };
}

function resolveActiveProfileStatus(state: ReplState, status?: HostStatusSnapshot) {
  const profiles = status?.profiles ?? [];
  const activeName =
    state.profile ??
    (state.taskProfile ? status?.taskProfiles?.[state.taskProfile] : undefined) ??
    status?.selectedProfile ??
    status?.defaultProfile;
  return profiles.find((item) => item.name === activeName);
}

function supportsReasoning(profile: HostProfileSummary): boolean {
  return Boolean(profile.reasoningModel || profile.reasoningEfforts?.length);
}

function modelDetails(profile: HostProfileSummary) {
  const source = (key: keyof NonNullable<HostProfileSummary['metadataSources']>) =>
    profile.metadataSources ? ' (' + profile.metadataSources[key] + ')' : '';
  return [
    profile.name,
    profile.contextWindow && '上下文 ' + profile.contextWindow + source('contextWindow'),
    profile.maxOutputTokens && '最大输出 ' + profile.maxOutputTokens + source('maxOutputTokens'),
    '视觉 ' + (profile.images ? '支持' : '未启用') + source('images'),
    '推理 ' + (supportsReasoning(profile) ? '支持' : '未启用') + source('reasoningModel'),
    profile.reasoningEfforts?.length &&
      '可用档位 ' + profile.reasoningEfforts.join(', ') + source('reasoningEfforts'),
    profile.reasoningEffort &&
      '默认强度 ' +
        (profile.requestedEffort ? profile.requestedEffort + ' → ' : '') +
        profile.reasoningEffort,
    profile.thinkingBudget && '默认推理预算 ' + profile.thinkingBudget + ' tokens',
    profile.pool &&
      '模型池 ' +
        profile.pool.active +
        '/' +
        profile.pool.total +
        ' 可用 · 已切换 ' +
        profile.pool.failovers +
        ' 次',
  ]
    .filter(Boolean)
    .join('\n');
}

function profileSummary(profile: HostProfileSummary): string {
  return [
    profile.modelId !== profile.name ? profile.modelId : undefined,
    profile.contextWindow ? `${formatTokenCompact(profile.contextWindow)} 上下文` : undefined,
    profile.maxOutputTokens ? formatTokenCompact(profile.maxOutputTokens) + ' 输出' : undefined,
    profile.pool ? '池 ' + profile.pool.active + '/' + profile.pool.total : undefined,
    profile.ready === false ? '缺少凭证' : undefined,
    supportsReasoning(profile) ? '支持思考' : '无思考',
  ]
    .filter(Boolean)
    .join(' · ');
}

function profileDefaultEffort(profile: HostProfileSummary): string | null {
  if (profile.defaultReasoningEffort !== undefined) return profile.defaultReasoningEffort;
  const effort = profile.reasoningEffort;
  return effort && !['auto', 'off', 'none'].includes(effort) ? effort : null;
}

function requireRunId(explicit: string | undefined, state: ReplState): string {
  const runId = explicit ?? state.lastRunId;
  if (!runId) throw new Error('No runId provided and no recent run in this session.');
  return runId;
}

function markUserMutated(
  state: ReplState,
  field: 'permission' | 'effort' | 'workerEffort' | 'profile' | 'mode',
): void {
  state.userMutatedDefaults ??= new Set();
  state.userMutatedDefaults.add(field);
}

async function maybePersistDefaults(
  state: ReplState,
  hooks: ReplHooks,
  patch: UserConfigDefaultsPatch,
  save: boolean,
): Promise<string> {
  if (!save) return '仅当前会话生效（加 --save 可同步至全局默认配置）';
  return persistGlobalDefaults(state, hooks, patch);
}

async function persistGlobalDefaults(
  state: ReplState,
  hooks: ReplHooks,
  patch: UserConfigDefaultsPatch,
): Promise<string> {
  try {
    const persist =
      hooks.persistDefaults ??
      ((nextPatch: UserConfigDefaultsPatch) => syncUserConfigDefaults(nextPatch, { workdir: state.workdir }));
    const result = await persist(patch);
    const base = '已同步至全局默认配置 (~/.saturn/config.toml)';
    return result.workspaceConfigOverrides
      ? `${base}（注意：当前工作区存在 .saturn/config.toml，将覆盖全局默认配置）`
      : base;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `（警告：未能写入全局默认配置：${message}）`;
  }
}

const immediateSlash = /^\/(btw|steer)(?:\s+([\s\S]*))?$/i;

function modelInspection(args: readonly string[]) {
  return (
    (args.length === 1 && args[0] === '--info') ||
    (args.length === 2 &&
      args.includes('--info') &&
      args.some((arg) => arg.length > 0 && !arg.startsWith('--')))
  );
}

function isReadOnlyImmediateSlash(trimmed: string): boolean {
  if (!trimmed.startsWith('/')) return false;
  let tokens: string[];
  try {
    tokens = tokenizeCommandLine(trimmed);
  } catch {
    return false;
  }
  const [rawCmd, sub, extra] = tokens;
  if (!rawCmd) return false;
  const cmd = rawCmd.toLowerCase();
  if (cmd === '/model') return modelInspection(tokens.slice(1));
  if (cmd === '/hosts')
    return tokens.length === 1 || (tokens.length === 2 && (sub === 'list' || sub === 'prune'));
  if (cmd === '/artifacts') return tokens.length === 1 || (tokens.length === 2 && /^\d+$/.test(sub ?? ''));
  if (cmd === '/permissions')
    return tokens.length === 1 || (tokens.length === 2 && ['list', 'audit'].includes(sub ?? ''));
  if (cmd === '/diff') return tokens.length === 1;
  if (cmd === '/usage' || cmd === '/help' || cmd === '/shortcuts' || cmd === '/sandbox' || cmd === '/board') {
    return tokens.length === 1;
  }
  if (cmd === '/config') {
    const action = (sub ?? 'show').toLowerCase();
    return tokens.length <= 2 && (action === 'show' || action === 'check');
  }
  if (cmd === '/mcp') {
    const action = (sub ?? 'list').toLowerCase();
    if (action === 'list' || action === 'status') return tokens.length <= 2;
    if (action === 'show' || action === 'get') return Boolean(extra) && tokens.length === 3;
    return false;
  }
  if (cmd === '/skill') {
    const action = (sub ?? 'list').toLowerCase();
    if (action === 'list') return tokens.length <= 2;
    if (action === 'show' || action === 'info') return Boolean(extra) && tokens.length === 3;
    return false;
  }
  return false;
}

export function isOperatorResponseCommand(line: string): boolean {
  return /^\/respond(?:\s|$)/i.test(line.trim());
}

export function isReconciliationCommand(line: string): boolean {
  return /^\/reconcile(?:\s|$)/i.test(line.trim());
}

export function isCancelCommand(line: string): boolean {
  return /^\/cancel(?:\s|$)/i.test(line.trim());
}

export function isImmediateSlashCommand(line: string, followingRun = false): boolean {
  const trimmed = line.trim();
  return (
    immediateSlash.test(trimmed) ||
    (followingRun &&
      (isOperatorResponseCommand(trimmed) || isReconciliationCommand(trimmed) || isCancelCommand(trimmed))) ||
    /^\/update(?:\s|$)/i.test(trimmed) ||
    isReadOnlyImmediateSlash(trimmed)
  );
}

export async function confirmChange(choose: NonNullable<ReplHooks['promptChoice']>, title: string) {
  return (
    (await choose({
      title,
      options: [
        { id: 'cancel', label: '取消' },
        { id: 'confirm', label: '确认执行' },
      ],
    })) === 'confirm'
  );
}

async function presentReadOnly(
  hooks: ReplHooks,
  title: string,
  load: (signal?: AbortSignal) => Promise<string>,
): Promise<'continue'> {
  if (hooks.showInfoOverlay) {
    hooks.showInfoOverlay(title, load);
    return 'continue';
  }
  hooks.writeLine(await load());
  return 'continue';
}

export function formatProviderWizardResult(result: ProviderWizardResult | undefined) {
  if (result?.pending) return;
  if (result?.saveError !== undefined) return `保存 Provider 配置失败。${result.saveError}`;
  if (!result?.saved || !result.defaultProfile) return;
  const status = {
    active: '当前模型已切换。',
    deferred: '任务结束后可重新加载配置。',
    failed: 'Host 重新加载失败。请检查当前工作区配置，修复后再试。',
    shadowed: '当前 Host 配置优先，请检查同名 Provider 或显式配置文件。',
    reloading: '',
    saved: '',
  }[result.reloadState ?? 'saved'];
  return `已保存 Provider ${result.provider ?? ''}（${result.defaultProfile}）。${status}`;
}

async function openProviderWizard(hooks: ReplHooks) {
  const message = formatProviderWizardResult(await hooks.openProviderWizard?.());
  if (message) hooks.writeLine(message);
}

export async function handleSlashCommand(
  line: string,
  state: ReplState,
  hooks: ReplHooks,
): Promise<'continue' | 'exit'> {
  const immediate = immediateSlash.exec(line.trim());
  if (immediate) {
    const command = immediate[1]!.toLowerCase();
    const text = immediate[2]?.trim();
    if (!text) {
      hooks.writeLine(command === 'btw' ? 'Usage: /btw <question>' : 'Usage: /steer <message>');
    } else if (command === 'steer') {
      if (!hooks.steer) throw new Error('/steer requires an active run in the TUI');
      await hooks.steer(text);
    } else {
      const member = state.member;
      const sessionId = member?.parentSessionId ?? state.sessionId;
      const ask = async (signal?: AbortSignal) => {
        if (!sessionId) throw new Error('/btw requires an existing session');
        await hooks.ensureConnected();
        const { answer } = await sendHostCommand(
          state.workdir,
          {
            type: 'session.btw',
            sessionId,
            question: text,
            ...(member ? { agentSessionId: member.agentSessionId } : {}),
          },
          { signal },
        );
        return answer;
      };
      if (hooks.showSideQuestion) hooks.showSideQuestion(text, ask);
      else hooks.writeLine(await ask());
    }
    return 'continue';
  }
  const tokens = tokenizeCommandLine(line.trim());
  if (!tokens.length) return 'continue';
  const [command, ...args] = tokens;
  const cmd = command!.toLowerCase();
  const infoOnly =
    args.length === 1 &&
    args[0] === '--info' &&
    ['/permission', '/effort', '/session', '/mode'].includes(cmd);
  if (infoOnly) args.pop();

  switch (cmd) {
    case '/queue':
    case '/search':
    case '/diff':
    case '/checkpoint':
    case '/undo':
    case '/fork':
    case '/rewind':
      if (hooks.interaction) await hooks.interaction(cmd);
      else hooks.writeLine('请在本地全屏终端使用此命令。');
      return 'continue';
    case '/artifacts': {
      const session = state.sessionId;
      const offset = Number(args[0] ?? 0);
      if (!session || state.member || args.length > 1 || !Number.isSafeInteger(offset) || offset < 0) {
        hooks.writeLine(
          state.member ? '请返回主会话查看成果。' : !session ? '请先打开会话。' : '用法  /artifacts [偏移量]',
        );
        return 'continue';
      }
      const root = state.workdir;
      return presentReadOnly(hooks, '会话成果', async (signal) => {
        const { sessionDeliverySummary } = await import('./artifacts-cli.js');
        return sessionDeliverySummary(root, session, offset, signal);
      });
    }
    case '/permissions': {
      if (state.member) {
        hooks.writeLine('请返回主会话管理权限。');
        return 'continue';
      }
      const { permissionsText } = await import('./permissions-cli.js');
      if (hooks.promptChoice && args.length === 1 && (args[0] === 'set' || args[0] === 'revoke')) {
        const { localAccess } = await import('@saturn-universe/storage/local-access');
        const access = localAccess(state.workdir).inspect(false);
        const setting = args[0] === 'set';
        const options = setting
          ? ['read-only', 'auto', 'full'].map((id) => ({ id, label: id, current: id === access?.profile }))
          : (access?.grants ?? [])
              .filter((g) => !g.revoked && typeof g.id === 'string')
              .map((g) => ({
                id: String(g.id),
                label: (g.tool + ' · ' + g.file).replace(/[\p{Cc}\p{Cf}]/gu, ' '),
                meta: String(g.id),
              }));
        if (!options.length) {
          hooks.writeLine('没有可撤销的授权。');
          return 'continue';
        }
        const picked = await hooks.promptChoice({
          title: setting ? '选择本地权限上限' : '选择要撤销的授权',
          options,
        });
        if (!picked || (setting && picked === access?.profile)) return 'continue';
        if (
          !(await confirmChange(
            hooks.promptChoice,
            setting ? '设为 ' + picked + ' 并撤销旧授权？' : '撤销授权 ' + picked + '？',
          ))
        )
          return 'continue';
        args.push(picked);
      }
      if (args.length) {
        try {
          hooks.writeLine(permissionsText(state.workdir, args));
        } catch (error) {
          hooks.writeLine(error instanceof Error ? error.message : '无法更新权限。');
        }
        return 'continue';
      }
      return presentReadOnly(hooks, '权限与隔离', async () => {
        const status = await Promise.resolve(hooks.refreshHostStatus()).catch(() => undefined);
        const mode = state.permissionMode;
        const sb = status?.sandbox;
        const approval =
          mode === 'strict'
            ? '写入、命令和越界路径需要审批'
            : mode === 'default'
              ? '工作区内常规读写和命令自动放行，越界路径和外部写工具需审批'
              : '普通操作自动放行，仍受 Mode、角色和系统隔离限制';
        const location = !status
          ? 'Host 状态不可用，无法确认隔离范围'
          : sb?.fallbackActive
            ? '⚠ 当前已回退到 Host，命令使用宿主机权限'
            : !sb || sb.backend === 'host' || sb.scope === 'none'
              ? 'Host · 命令使用宿主机权限，写入可能直接修改项目'
              : sb.backend === 'native'
                ? 'Native · 离线工作副本，修改不会自动写回项目'
                : sb.backend + ' · 容器工作副本';
        return [
          '下次提交  ' + mode + ' · ' + approval,
          location,
          ...(sb?.reason ? [sb.reason] : []),
          '',
          permissionsText(state.workdir, []),
          '/permission  调整下一次提交的审批设置',
          '/artifacts   查看本会话保存的文件',
        ].join('\n');
      });
    }
    case '/sandbox': {
      const status =
        (await Promise.resolve(hooks.refreshHostStatus()).catch(() => undefined)) ?? state.host?.status;
      const sandbox = status?.sandbox;
      hooks.writeLine(
        sandbox
          ? [
              `Sandbox: ${sandbox.backend} (${sandbox.state})`,
              `范围 ${sandbox.scope}`,
              sandbox.backend === 'native'
                ? '离线副本 · /artifacts 查看成果'
                : `运行中容器 ${sandbox.activeContainers}`,
              ...(sandbox.image ? [`镜像 ${sandbox.image}`] : []),
              ...(sandbox.reason ? [sandbox.reason] : []),
            ].join(' · ')
          : status
            ? 'Sandbox: 未配置沙箱'
            : 'Sandbox: 无法获取 Host 状态',
      );
      return 'continue';
    }
    case '/run': {
      const id = args[0] ?? state.lastRunId;
      if (!id) hooks.writeLine('本次对话还没有任务。');
      else {
        await hooks.ensureConnected();
        const task = await sendHostCommand(
          state.workdir,
          { type: 'run.summary', runId: id },
          { signal: hooks.signal },
        ).catch((error: unknown) => {
          if (error instanceof CliError && error.code === 'INVALID_COMMAND')
            throw new Error('当前 Saturn Host 不支持任务摘要，请更新或重启 Host。', { cause: error });
          throw error;
        });
        if (!hooks.signal?.aborted) hooks.writeLine('任务 ' + task.runId + ' · ' + task.status);
      }
      return 'continue';
    }
    case '/exit':
    case '/quit':
      return 'exit';

    case '/help':
      return presentReadOnly(hooks, '命令与快捷键', async () => renderReplHelp());

    case '/shortcuts':
      return presentReadOnly(hooks, '快捷键', async () => renderShortcutHelp());

    case '/theme':
      hooks.writeLine('/theme 仅在全屏终端中可用');
      return 'continue';

    case '/clear':
      if (hooks.clearScreen) {
        hooks.clearScreen();
      } else {
        hooks.write('\x1b[2J\x1b[H');
        if (hooks.renderBanner) hooks.write(hooks.renderBanner());
      }
      return 'continue';

    case '/board': {
      const host = await hooks.ensureConnected();
      let status: HostStatusSnapshot | undefined = host?.status ?? state.host?.status;
      if (!status?.boardUrl) {
        try {
          status = (await hooks.refreshHostStatus()) ?? status;
        } catch {
          // Keep previously known status if host.status refresh fails.
        }
      }
      const boardUrl = formatBoardUrlForSession(
        status?.boardUrl,
        state.member?.parentSessionId ?? state.sessionId,
      );
      if (boardUrl) {
        hooks.writeLine(`Board: ${boardUrl}`);
        return 'continue';
      }
      const modeRef = status?.activeMode?.ref ?? state.activeMode?.ref ?? state.modeRef;
      hooks.writeLine(
        `当前模式 (${modeRef ?? DEFAULT_MODE_REF}) 没有可用的插件看板 WebUI 地址。若插件提供看板，请查看 Host 日志或稍后重试 /board。`,
      );
      return 'continue';
    }

    case '/permission': {
      const { args: cleanArgs, save } = extractSaveFlag(args);
      if (!cleanArgs.length && hooks.promptChoice && !infoOnly) {
        const choices = SLASH_COMMAND_HINTS.find((h) => h.command === cmd)?.argOptions?.([], state) ?? [];
        const selected = await hooks.promptChoice({
          title: '选择审批模式',
          subtitle: '下一次提交生效 · Esc 取消',
          options: choices.map((o) => ({
            id: o.value,
            label: o.value,
            meta: o.summary,
            current: !!o.current,
          })),
        });
        if (!selected || (selected === state.permissionMode && !save)) return 'continue';
        cleanArgs.push(selected);
      }
      const mode = cleanArgs[0]?.toLowerCase();
      if (!cleanArgs.length) {
        hooks.writeLine(`Permission mode: ${state.permissionMode}`);
      } else if (cleanArgs.length === 1 && (mode === 'strict' || mode === 'default' || mode === 'full')) {
        state.permissionMode = mode;
        markUserMutated(state, 'permission');
        const syncNotice = await maybePersistDefaults(state, hooks, { permissionMode: mode }, save);
        hooks.writeLine(`Permission mode: ${mode} (new runs) · ${syncNotice}`);
      } else {
        hooks.writeLine('Usage: /permission [strict|default|full]');
      }
      return 'continue';
    }

    case '/team': {
      if (args.some((arg) => arg === '--member' || arg.startsWith('--member='))) {
        const parsed = parseArgs({
          args,
          allowPositionals: true,
          options: { member: { type: 'string' } },
        });
        if (parsed.positionals.length > 1 || !parsed.values.member)
          throw new Error('Usage: /team [runId] --member <memberId>');
        const navSignal = hooks.getNavigationSignal?.();
        const runId = requireRunId(parsed.positionals[0], state);
        await hooks.ensureConnected();
        if (navSignal?.aborted) return 'continue';
        const team = await sendHostCommand(
          state.workdir,
          {
            type: 'team.query',
            runId,
          },
          { signal: navSignal },
        );
        if (navSignal?.aborted) return 'continue';
        const member = team.members.find(({ id }) => id === parsed.values.member);
        if (!member?.agentSessionId) throw new Error('找不到团队成员会话');
        const target =
          member.id === 'main'
            ? (team.sessionId ?? state.member?.parentSessionId ?? state.sessionId)
            : member.agentSessionId;
        if (!target) throw new Error('找不到主会话');
        await switchSession(state, hooks, target, navSignal);
        return 'continue';
      }
      if (
        args.length === 0 ||
        (args.length === 1 && !args[0]!.startsWith('-') && looksLikeTeamRunId(args[0]!, state.lastRunId))
      ) {
        const runId = requireRunId(args[0], state);
        await hooks.ensureConnected();
        const team = await sendHostCommand(
          state.workdir,
          { type: 'team.query', runId },
          hooks.signal ? { signal: hooks.signal } : undefined,
        );
        hooks.writeLine(renderTeamBoard(team));
        return 'continue';
      }

      const parsed = parseArgs({
        args,
        allowPositionals: true,
        strict: true,
        options: {
          concurrency: { type: 'string' },
          'max-members': { type: 'string' },
          preset: { type: 'string' },
          file: { type: 'string' },
          text: { type: 'string' },
        },
      });
      const concurrency = parsePositiveInt(
        parsed.values.concurrency as string | undefined,
        16,
        'concurrency',
      );
      const maxMembers = parsePositiveInt(
        parsed.values['max-members'] as string | undefined,
        15,
        'max-members',
      );
      const preset = parsed.values.preset as string | undefined;
      const file = parsed.values.file as string | undefined;
      const prompt = (
        typeof parsed.values.text === 'string' ? parsed.values.text : parsed.positionals.join(' ')
      ).trim();

      if (file && (preset || concurrency !== undefined || maxMembers !== undefined)) {
        throw new Error('--file cannot be combined with --preset, --concurrency, or --max-members');
      }
      if (preset && (concurrency !== undefined || maxMembers !== undefined)) {
        throw new Error('--preset cannot be combined with --concurrency or --max-members');
      }
      if (!prompt) {
        throw new Error(
          'Usage: /team [--concurrency N] [--max-members N] [--preset NAME] [--file FILE] <prompt>',
        );
      }

      if (file) {
        const resolved = path.resolve(state.workdir, file);
        let rawContent: string;
        try {
          rawContent = await readFile(resolved, 'utf8');
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new CommandError('INVALID_TEAM_CONFIG', `无法读取团队配置文件 "${file}": ${detail}`);
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawContent);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new CommandError('INVALID_TEAM_CONFIG', `团队配置文件 "${file}" 不是合法 JSON: ${detail}`);
        }
        let team: ReturnType<typeof parseTeamConfig>;
        try {
          team = parseTeamConfig(parsedJson);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new CommandError('INVALID_TEAM_CONFIG', `团队配置文件 "${file}" 格式校验失败: ${detail}`);
        }
        await hooks.submitAndFollow({ text: prompt, team });
        return 'continue';
      }

      if (preset) {
        await hooks.submitAndFollow({ text: prompt, teamPreset: preset });
        return 'continue';
      }

      await hooks.submitAndFollow({
        text: prompt,
        teamHint: {
          force: true,
          ...(concurrency !== undefined ? { concurrency } : {}),
          ...(maxMembers !== undefined ? { maxMembers } : {}),
        },
      });
      return 'continue';
    }

    case '/effort': {
      const host = state.host ?? (await Promise.resolve(hooks.ensureConnected()).catch(() => undefined));
      const status = host?.status;
      const activeProfile = resolveActiveProfileStatus(state, status);
      const reasoningModel = activeProfile?.reasoningModel ?? status?.reasoningModel;
      const supportedEfforts = activeProfile?.reasoningEfforts ?? status?.reasoningEfforts ?? [];
      const currentMain =
        state.reasoningEffort ??
        (state.profileDefaultReasoningEffort === undefined
          ? (activeProfile?.reasoningEffort ?? status?.reasoningEffort ?? 'default')
          : (state.profileDefaultReasoningEffort ?? 'default'));

      const { args: cleanArgs, save } = extractSaveFlag(args);
      if (
        hooks.promptChoice &&
        !infoOnly &&
        (!cleanArgs.length || (cleanArgs.length === 1 && cleanArgs[0]?.toLowerCase() === 'worker'))
      ) {
        const levels =
          reasoningModel === false
            ? []
            : supportedEfforts.length
              ? supportedEfforts
              : ['low', 'medium', 'high', 'max'];
        for (;;) {
          const worker = cleanArgs.length > 0;
          const current = worker ? (state.workerReasoningEffort ?? 'default') : currentMain;
          const supported = [...new Set([...levels, 'off', 'default'])];
          const selected = await hooks.promptChoice({
            title: worker ? '子代理思考强度' : '思考强度',
            subtitle:
              reasoningModel === false ? '当前模型不支持调节思考强度' : '↑↓ 选择 · Enter 确认 · Esc 取消',
            options: [
              ...(!supported.includes(current)
                ? [{ id: '', label: '保持当前设置', meta: current, current: true }]
                : []),
              ...supported.map((id) => ({
                id,
                label: id === 'default' ? '恢复默认' : id === 'off' ? '关闭思考' : id,
                current: id === current,
              })),
              ...(worker
                ? []
                : [{ id: 'worker', label: '子代理思考强度 ›', meta: state.workerReasoningEffort ?? '默认' }]),
            ],
          });
          if (!selected || (selected === current && !save)) return 'continue';
          cleanArgs.push(selected);
          if (selected !== 'worker') break;
        }
      }
      if (!cleanArgs.length) {
        const lines = [
          `当前思考强度: ${currentMain}${state.workerReasoningEffort ? ` · 子代理: ${state.workerReasoningEffort}` : ''}`,
          supportedEfforts.length
            ? `当前模型支持: ${supportedEfforts.join(', ')}, off`
            : reasoningModel === false
              ? '当前模型不支持可调思考强度'
              : '当前模型支持: low, medium, high, max, off (以模型实际能力为准)',
        ];
        hooks.writeLine(lines.join('\n'));
        return 'continue';
      }

      const isWorker = cleanArgs[0]?.toLowerCase() === 'worker';
      if (isWorker) {
        const level = cleanArgs[1]?.toLowerCase();
        if (!level) {
          hooks.writeLine(`当前子代理思考强度: ${state.workerReasoningEffort ?? '(follow default)'}`);
          return 'continue';
        }
        if (cleanArgs.length > 2) {
          throw new Error('Usage: /effort worker <level|off|default> [--save]');
        }
        if (level === 'default' || level === 'clear') {
          state.workerReasoningEffort = undefined;
          markUserMutated(state, 'workerEffort');
          const syncNotice = await maybePersistDefaults(state, hooks, { workerReasoningEffort: null }, save);
          hooks.writeLine(`已恢复子代理默认思考强度 · ${syncNotice}`);
          return 'continue';
        }
        if (level === 'off' || level === 'none') {
          state.workerReasoningEffort = 'off';
          markUserMutated(state, 'workerEffort');
          const syncNotice = await maybePersistDefaults(state, hooks, { workerReasoningEffort: 'off' }, save);
          hooks.writeLine(`已切换子代理思考强度为 off · ${syncNotice}`);
          return 'continue';
        }
        if (reasoningModel === false) {
          throw new Error('当前模型不支持调节思考强度');
        }
        if (supportedEfforts.length > 0 && !supportedEfforts.includes(level)) {
          throw new Error(`当前模型不支持思考强度 "${level}"，可选值：${supportedEfforts.join(', ')}, off`);
        }
        state.workerReasoningEffort = level;
        markUserMutated(state, 'workerEffort');
        const syncNotice = await maybePersistDefaults(state, hooks, { workerReasoningEffort: level }, save);
        hooks.writeLine(`已切换子代理思考强度为 ${level} · ${syncNotice}`);
        return 'continue';
      }

      if (cleanArgs.length > 1) {
        throw new Error(
          'Usage: /effort [level|off|default] [--save] | /effort worker <level|off|default> [--save]',
        );
      }
      const level = cleanArgs[0]!.toLowerCase();
      const hasHistory = Boolean(state.lastRunId || state.hasRunHistory);
      const cacheHint = hasHistory ? '（提示：中途更改思考强度可能使下一次请求的提示词缓存失效）' : '';
      if (level === 'default' || level === 'clear') {
        state.reasoningEffort = undefined;
        markUserMutated(state, 'effort');
        const syncNotice = await maybePersistDefaults(state, hooks, { reasoningEffort: null }, save);
        hooks.writeLine(`已恢复思考强度为默认${cacheHint} · ${syncNotice}`);
        return 'continue';
      }
      if (level === 'off' || level === 'none') {
        state.reasoningEffort = 'off';
        markUserMutated(state, 'effort');
        const syncNotice = await maybePersistDefaults(state, hooks, { reasoningEffort: 'off' }, save);
        hooks.writeLine(`已切换思考强度为 off${cacheHint} · ${syncNotice}`);
        return 'continue';
      }
      if (reasoningModel === false) {
        throw new Error('当前模型不支持调节思考强度');
      }
      if (supportedEfforts.length > 0 && !supportedEfforts.includes(level)) {
        throw new Error(`当前模型不支持思考强度 "${level}"，可选值：${supportedEfforts.join(', ')}, off`);
      }
      state.reasoningEffort = level;
      markUserMutated(state, 'effort');
      const syncNotice = await maybePersistDefaults(state, hooks, { reasoningEffort: level }, save);
      hooks.writeLine(`已切换思考强度为 ${level}${cacheHint} · ${syncNotice}`);
      return 'continue';
    }

    case '/usage': {
      return presentReadOnly(hooks, '用量统计', async (signal) => {
        const host = state.host ?? (await hooks.ensureConnected());
        const status = host?.status ?? state.host?.status;
        const activeProfile = resolveActiveProfileStatus(state, status);
        if (!state.sessionId) {
          const emptyBucket = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
          return renderUsageCard({
            ...((activeProfile?.modelId ?? status?.modelId)
              ? { modelId: activeProfile?.modelId ?? status?.modelId }
              : {}),
            ...((activeProfile?.contextWindow ?? status?.contextWindow)
              ? { contextWindow: activeProfile?.contextWindow ?? status?.contextWindow }
              : {}),
            ...(activeProfile?.pricing ? { pricing: activeProfile.pricing } : {}),
            ...(activeProfile?.pricingSource ? { pricingSource: activeProfile.pricingSource } : {}),
            main: emptyBucket,
            subagent: emptyBucket,
            total: emptyBucket,
          });
        }
        const usage = await sendHostCommand(
          state.workdir,
          {
            type: 'session.usage',
            sessionId: state.sessionId,
          },
          signal ? { signal } : undefined,
        );
        const resolvedModelId =
          usage.modelId ?? usage.model?.modelId ?? activeProfile?.modelId ?? status?.modelId;
        return renderUsageCard({
          ...usage,
          ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
          ...(usage.contextWindow !== undefined
            ? {}
            : (activeProfile?.contextWindow ?? status?.contextWindow)
              ? { contextWindow: activeProfile?.contextWindow ?? status?.contextWindow }
              : {}),
          ...(usage.pricing ? {} : activeProfile?.pricing ? { pricing: activeProfile.pricing } : {}),
          ...(!usage.pricing && activeProfile?.pricingSource
            ? { pricingSource: activeProfile.pricingSource }
            : {}),
        });
      });
    }

    case '/new': {
      await hooks.ensureConnected();
      const workspaceId = await ensureWorkspaceId(state, hooks.signal);
      const title = args.join(' ').trim() || 'CLI session';
      const created = await sendHostCommand(
        state.workdir,
        { type: 'session.create', workspaceId, title },
        hooks.signal ? { signal: hooks.signal } : undefined,
      );
      hooks.signal?.throwIfAborted();
      await selectSession(state, hooks, created.sessionId, {
        id: created.sessionId,
        runCount: 0,
        turnCount: 0,
        stepCount: 0,
        todos: [],
      });
      if (hooks.onNewSession) hooks.onNewSession();
      else hooks.writeLine(`Session ${created.sessionId}`);
      return 'continue';
    }

    case '/session': {
      let targetId = args[0];
      if (!targetId && hooks.browseResumeSessions && !infoOnly) {
        const picked = await browseResumeSessions(state, hooks, false);
        if (picked?.kind === 'empty') hooks.writeLine('当前工作区没有历史会话。');
        if (picked?.kind !== 'selected' || picked.id === state.sessionId) return 'continue';
        targetId = picked.id;
      }
      if (!targetId) {
        if (!state.sessionId) {
          hooks.writeLine('Session: (none — created on first prompt)');
          return 'continue';
        }
        await hooks.ensureConnected();
        const info = await sendHostCommand(
          state.workdir,
          { type: 'session.query', sessionId: state.sessionId },
          hooks.signal ? { signal: hooks.signal } : undefined,
        );
        hooks.writeLine(
          `Session: ${state.sessionId}\nRuns: ${info.runCount ?? 0} · Main turns: ${info.turnCount ?? 0} · Steps: ${info.stepCount ?? 0}`,
        );
        return 'continue';
      }
      const navSignal = hooks.getNavigationSignal?.() ?? hooks.signal;
      hooks.previewSession?.(targetId);
      await hooks.ensureConnected();
      await switchSession(state, hooks, targetId, navSignal);
      return 'continue';
    }

    case '/attach': {
      const parsed = parseArgs({
        args,
        allowPositionals: true,
        strict: true,
        options: {
          after: { type: 'string' },
        },
      });
      let target = parsed.positionals[0] ?? state.lastRunId;
      if (!target && hooks.promptChoice) {
        await hooks.ensureConnected();
        const workspaceId = await ensureWorkspaceId(state, hooks.signal);
        const sessions = await sendHostCommand(
          state.workdir,
          {
            type: 'session.list',
            workspaceId,
            limit: DEFAULT_SESSION_LIST_LIMIT,
          },
          { signal: hooks.signal },
        );
        const options = sessions.flatMap((s) =>
          s.latestRunId && ['created', 'running', 'paused', 'cancelling'].includes(s.latestRunStatus ?? '')
            ? [{ id: s.latestRunId, label: s.title || s.id, meta: s.latestRunId }]
            : [],
        );
        if (!options.length) {
          hooks.writeLine('最近会话中没有可附着的任务。可用 /attach <runId> 指定其他任务。');
          return 'continue';
        }
        target = (await hooks.promptChoice({ title: '选择要附着的任务', options })) ?? undefined;
        if (!target) return 'continue';
      }
      const runId = requireRunId(target, state);
      const after = (parsed.values.after as string | undefined) ?? state.runCursors.get(runId) ?? '0';
      await hooks.ensureConnected();
      await hooks.followRun(runId, after);
      return 'continue';
    }

    case '/resume': {
      const target = args[0]?.trim();
      if (!target && (await hooks.retrySubmission?.())) return 'continue';
      if (target) hooks.previewSession?.(target);
      if (
        !target &&
        (hooks.browseResumeSessions || hooks.pickSession) &&
        !hooks.isPausedOrCheckpointedRun?.()
      ) {
        const picked = await browseResumeSessions(state, hooks);
        if (!picked) return 'continue';
        if (picked.kind === 'empty') {
          hooks.writeLine('当前工作区没有可恢复的历史会话。');
          return 'continue';
        }
        if (picked.kind === 'selected') return handleSlashCommand('/session ' + picked.id, state, hooks);
      } else if ((await hooks.prepareResume?.(false)) === 'startup-failed') {
        return 'continue';
      }
      const runId = target || requireRunId(undefined, state);
      await hooks.ensureConnected();
      if (target && target !== state.lastRunId) {
        const session = await sendHostCommand(state.workdir, {
          type: 'session.query',
          sessionId: target,
        }).catch((error: unknown) => {
          if (error instanceof CliError && error.code === 'NOT_FOUND') return undefined;
          throw error;
        });
        if (session) {
          hooks.checkSessionSwitch?.(session);
          await selectSession(state, hooks, target, session);
          return 'continue';
        }
      }
      if (hooks.getFollowedRunId?.() === runId) return 'continue';
      const run = await sendHostCommand(state.workdir, { type: 'run.query', runId });
      if (
        run?.tools?.some(({ status }) => status === 'outcome_unknown') ||
        run?.pauseReason === 'tool_outcome_unknown'
      )
        return handleSlashCommand('/reconcile ' + runId, state, hooks);
      if (run?.status === 'completed' || run?.status === 'cancelled') {
        hooks.writeLine(run.status === 'completed' ? '当前任务已完成。' : '当前任务已取消。');
        return 'continue';
      }
      if (
        run?.pauseReason === 'approval' ||
        ['created', 'running', 'cancelling'].includes(run?.status ?? '')
      ) {
        await hooks.followRun(runId, state.runCursors.get(runId) ?? '0');
        return 'continue';
      }
      const result = await sendHostCommand(state.workdir, { type: 'run.resume', runId });
      state.lastRunId = result.runId;
      await hooks.followRun(result.runId, state.runCursors.get(result.runId) ?? '0');
      return 'continue';
    }

    case '/export': {
      if (args.length > 1) {
        throw new Error('Usage: /export [path]');
      }
      const targetSessionId = state.member?.parentSessionId ?? state.sessionId;
      if (!targetSessionId) {
        throw new Error('当前没有可导出的会话（请先发送一条消息或切换到已有会话）。');
      }
      await hooks.ensureConnected();
      const exported = await exportSessionToJsonl({
        workdir: state.workdir,
        sessionId: targetSessionId,
        outputPath: args[0],
        sendCommand: (command) => sendHostCommand(state.workdir, command),
      });
      hooks.writeLine(
        `已导出会话 ${exported.sessionId} 至 ${exported.path}（${exported.count} 条记录，${formatByteSize(exported.bytes)}）`,
      );
      return 'continue';
    }

    case '/cancel': {
      const first = args[0];
      let runId: string;
      let reason: string;
      if (first && looksLikeRunId(first, state.lastRunId)) {
        runId = first;
        reason = args.slice(1).join(' ').trim() || 'Cancelled from CLI';
      } else {
        runId = requireRunId(hooks.getFollowedRunId?.(), state);
        reason = args.join(' ').trim() || 'Cancelled from CLI';
      }
      await hooks.ensureConnected();
      const result = await sendHostCommand(state.workdir, {
        type: 'run.cancel',
        runId,
        reason,
      });
      hooks.onRunCancelRequested?.(result.runId);
      hooks.writeLine(`Run ${result.runId} ${result.status ?? 'cancel_requested'}`);
      return 'continue';
    }

    case '/respond': {
      const followedRunId = hooks.getFollowedRunId?.();
      const requestRunId = args[0] && hooks.getOperatorRequestRunId?.(args[0]);
      const runId = requireRunId(followedRunId ?? (requestRunId || undefined), state);
      await hooks.ensureConnected();
      const result = await sendHostCommand(state.workdir, operatorCommand(runId, args));
      hooks.onOperatorResponse?.(runId, result.requestId);
      hooks.writeLine(
        result.outcome === 'resolved'
          ? `Operator response sent · ${result.requestId}`
          : `Operator request already resolved · ${result.requestId}`,
      );
      if (!followedRunId) await hooks.followRun(runId, state.runCursors.get(runId) ?? '0');
      return 'continue';
    }

    case '/approve':
    case '/deny': {
      const approved = cmd === '/approve';
      const { positionals, values } = parseArgs({
        args,
        allowPositionals: true,
        strict: true,
        options: {
          approval: { type: 'string' },
          'tool-call': { type: 'string' },
          reason: { type: 'string' },
          'defer-resume': { type: 'boolean' },
        },
      });
      if (positionals.length > 1) throw new CliError('USAGE');
      const runId = requireRunId(positionals[0], state);
      await hooks.ensureConnected();
      const deferResume = values['defer-resume'];
      const resolved = await resolveRunApproval(state.workdir, runId, {
        approvalId: values.approval,
        toolCallId: values['tool-call'],
        approved,
        reason: values.reason,
        deferResume,
      });
      if (!resolved) {
        hooks.writeLine(`No pending approval found on run ${runId}.`);
        return 'continue';
      }
      const {
        receipt: { approvalId },
        toolCallId,
      } = resolved;
      hooks.writeLine(`${approved ? 'Approved' : 'Denied'} ${approvalId} (${toolCallId}).`);
      if (!deferResume) {
        await hooks.followRun(runId, state.runCursors.get(runId) ?? '0');
      }
      return 'continue';
    }

    case '/reconcile': {
      const { positionals, values } = parseArgs({
        args,
        allowPositionals: true,
        strict: true,
        options: reconciliationOptions,
      });
      if (positionals.length > 1) throw new Error('/reconcile accepts at most one run ID');
      const runId = requireRunId(positionals[0] ?? hooks.getFollowedRunId?.(), state);
      const prompt = hooks.promptReconciliation ?? hooks.promptChoice;
      const reconcile = async (record: () => void): Promise<boolean> => {
        if (Object.keys(values).length === 0 && prompt) {
          await hooks.ensureConnected();
          const run = await sendHostCommand(state.workdir, { type: 'run.query', runId });
          const unknown = run.tools?.filter(({ status }) => status === 'outcome_unknown') ?? [];
          if (!unknown.length) {
            hooks.writeLine('当前任务没有需要核对的工具操作。');
            return false;
          }
          for (const tool of unknown) {
            const selected = await prompt(toolReconciliationPrompt(tool));
            const decision = toolReconciliationDecision(selected);
            if (!decision) return false;
            await sendHostCommand(state.workdir, {
              type: 'tool.reconcile',
              toolCallId: tool.call.id,
              decision,
            });
            record();
            if (selected === 'applied') hooks.writeLine('已记录操作生效的核对结论。完整工具结果仍未取回。');
          }
          return true;
        }
        const command = reconciliationCommand(values);
        if ('error' in command) throw new Error(command.error);
        await hooks.ensureConnected();
        const result = await reconcileRunTool(state.workdir, runId, command);
        const count = 'toolCallIds' in result ? result.toolCallIds.length : 1;
        if (count) record();
        hooks.writeLine(
          'toolCallIds' in result
            ? `Reconciled ${count} unknown tool calls.`
            : `Reconciled tool call ${result.toolCallId}.`,
        );
        return count > 0;
      };
      const reconciled = hooks.runReconciliation
        ? await hooks.runReconciliation(runId, reconcile)
        : await reconcile(() => {});
      if (reconciled && !hooks.getFollowedRunId?.()) {
        state.lastRunId = runId;
        await hooks.followRun(runId, state.runCursors.get(runId) ?? '0');
      }
      return 'continue';
    }

    case '/compact': {
      let runId: string | undefined;
      let throughTurnId: string | undefined;
      let summary: string | undefined;
      if (args.some((arg) => arg.startsWith('--'))) {
        const { positionals, values } = parseArgs({
          args,
          allowPositionals: true,
          strict: true,
          options: compactionOptions,
        });
        if (positionals.length > 1) throw new Error(`Usage: /compact [RUN] ${compactionOptionUsage}`);
        [runId] = positionals;
        ({ 'through-turn': throughTurnId, summary } = values);
      } else if (args.length === 1 && looksLikeRunId(args[0]!, state.lastRunId)) {
        [runId] = args;
      } else if (args.length > 0 && looksLikeTurnId(args[0]!)) {
        [throughTurnId] = args;
        summary = args.length > 1 ? args.slice(1).join(' ').trim() : undefined;
      } else if (args.length > 0) {
        summary = args.join(' ').trim();
      }
      const parameters = compactionArguments({ 'through-turn': throughTurnId, summary });
      if (!runId && !state.lastRunId && parameters.throughTurnId === undefined) {
        hooks.writeLine(nothingToCompact);
        return 'continue';
      }
      const target = requireRunId(runId, state);
      await hooks.ensureConnected();
      const result = await compactRun(state.workdir, {
        type: 'surface.compact',
        runId: target,
        ...parameters,
      });
      hooks.writeLine(
        'compacted' in result
          ? nothingToCompact
          : `Compaction ${result.compactionId} replaced=${result.replacedCount}`,
      );
      return 'continue';
    }

    case '/provider': {
      if (args.length > 1 || (args.length === 1 && args[0]!.toLowerCase() !== 'add')) {
        throw new UsageError('Usage: /provider');
      }
      if (!hooks.openProviderWizard) {
        throw new UsageError('添加 Provider 需要交互式终端，请运行 saturn provider add。');
      }
      await openProviderWizard(hooks);
      return 'continue';
    }

    case '/model': {
      const { args: cleanArgs, save } = extractSaveFlag(args);
      const inspect = modelInspection(args);
      if (!inspect && (cleanArgs.length > 1 || cleanArgs[0]?.startsWith('--')))
        throw new UsageError('Usage: /model [profile] [--save] | /model [profile] --info');
      await hooks.waitForProviderTransition?.();
      let target = cleanArgs.find((arg) => arg !== '--info');
      let effort: string | null | undefined;
      let profileDefault: string | null | undefined;
      if (!target || inspect) {
        const host =
          state.host ??
          (inspect ? await hooks.ensureConnected() : await hooks.ensureConnected().catch(() => undefined));
        const status = host?.status;
        const active = resolveActiveProfileStatus(state, status);
        const profiles = status?.profiles ?? [];
        if (inspect) {
          const profile = target ? profiles.find((item) => item.name === target) : active;
          if (target && !profile)
            throw new UsageError(`未知模型配置 "${target}"，请用 /model 查看可用模型。`);
          return presentReadOnly(hooks, '模型详情', async (signal) => {
            if (!profile) return '尚未选择模型。';
            return [modelDetails(profile), await subscriptionUsage(profile, state.workdir, signal)]
              .filter(Boolean)
              .join('\n');
          });
        }
        const quota = await subscriptionUsage(active, state.workdir, hooks.signal);
        if (!hooks.promptChoice) {
          hooks.writeLine(`Active profile: ${active?.name ?? state.profile ?? '(host default)'}`);
          if (quota) hooks.writeLine(quota);
          if (profiles.length)
            hooks.writeLine(
              `Available: ${profiles.map((p) => `${p.name} (${profileSummary(p)})`).join(', ')}`,
            );
          return 'continue';
        }
        const addProviderId = '__saturn_add_provider__';
        const available = profiles.filter((profile) => profile.ready !== false);
        if (!available.length) {
          if (!hooks.openProviderWizard) {
            hooks.writeLine('没有可用模型。使用 /provider 或 saturn provider add 添加模型。');
            return 'continue';
          }
          const picked = await hooks.promptChoice({
            title: '选择模型',
            subtitle: '当前没有可用模型',
            options: [{ id: addProviderId, label: '+ 添加 Provider' }],
          });
          if (picked === addProviderId) await openProviderWizard(hooks);
          return 'continue';
        }
        const selected = await hooks.promptChoice({
          title: '选择模型',
          ...(quota ? { subtitle: quota } : {}),
          options: [
            ...available.map((profile) => ({
              id: profile.name,
              label: profile.name,
              meta: profileSummary(profile),
              current: profile.name === active?.name,
            })),
            ...(hooks.openProviderWizard ? [{ id: addProviderId, label: '+ 添加 Provider' }] : []),
          ],
        });
        if (selected === addProviderId && hooks.openProviderWizard) {
          await openProviderWizard(hooks);
          return 'continue';
        }
        const profile = available.find((item) => item.name === selected);
        if (!profile) return 'continue';
        target = profile.name;
        effort = null;
        profileDefault = profileDefaultEffort(profile);
        if (supportsReasoning(profile)) {
          const levels = [
            ...new Set(profile.reasoningEfforts?.filter((level) => level !== 'off' && level !== 'none')),
          ];
          const current =
            (profile.name === active?.name
              ? (state.reasoningEffort ?? state.profileDefaultReasoningEffort ?? profile.reasoningEffort)
              : profileDefault) ?? undefined;
          const selectedQuota =
            profile.name === active?.name
              ? quota
              : await subscriptionUsage(profile, state.workdir, hooks.signal);
          const chosenEffort = await hooks.promptChoice({
            title: '选择思考强度',
            subtitle: selectedQuota ?? profile.name,
            options: [
              ...levels.map((level) => ({
                id: level,
                label: level,
                current: (current === 'none' ? 'off' : current) === level,
              })),
              {
                id: 'off',
                label: 'off',
                meta: '关闭思考',
                current: current === 'none' || current === 'off',
              },
              {
                id: 'default',
                label: 'default',
                meta: '使用模型默认思考强度',
                current: !current,
              },
            ],
          });
          if (chosenEffort === null) {
            hooks.writeLine('已取消模型切换。');
            return 'continue';
          }
          effort = chosenEffort === 'default' ? null : chosenEffort;
        }
      }
      if (effort === undefined && (target === 'clear' || target === 'default')) {
        state.profile = undefined;
        state.profileDefaultReasoningEffort = undefined;
        markUserMutated(state, 'profile');
        const syncNotice = await maybePersistDefaults(state, hooks, { defaultProfile: null }, save);
        hooks.writeLine(`Profile reset to host default. · ${syncNotice}`);
        return 'continue';
      }
      if (effort === undefined) {
        const profiles = state.host?.status.profiles;
        const profile = profiles?.find((item) => item.name === target);
        if (profiles?.length && !profile) {
          throw new UsageError(
            `未知模型配置 "${target}"，可选：${profiles.map((item) => item.name).join(', ')}`,
          );
        }
        if (profile) {
          const current = state.reasoningEffort;
          if (
            current &&
            current !== 'off' &&
            (profile.reasoningModel === false ||
              (profile.reasoningEfforts?.length && !profile.reasoningEfforts.includes(current)))
          )
            effort = null;
          if (effort === null || state.profileDefaultReasoningEffort !== undefined)
            profileDefault = profileDefaultEffort(profile);
        }
      }
      state.profile = target;
      markUserMutated(state, 'profile');
      state.profileDefaultReasoningEffort = profileDefault;
      if (effort !== undefined) {
        state.reasoningEffort = effort ?? undefined;
        markUserMutated(state, 'effort');
      }
      const syncNotice = await maybePersistDefaults(
        state,
        hooks,
        {
          defaultProfile: target,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        },
        save,
      );
      hooks.writeLine(
        `Profile set to ${target}.${effort !== undefined ? ` · 思考强度 ${effort ?? '默认'}` : ''} · ${syncNotice}`,
      );
      return 'continue';
    }

    case '/mode': {
      const { args: cleanArgs, save } = extractSaveFlag(args);
      if (!cleanArgs.length && hooks.promptChoice && !infoOnly) {
        const status = (await hooks.ensureConnected()).status;
        const active =
          state.sessionModeRef ?? state.activeMode?.ref ?? status?.activeMode?.ref ?? state.modeRef;
        const modes = status?.availableModes ?? [];
        if (!modes.length) {
          hooks.writeLine('未找到可用 Mode，请用 /config check 检查配置。');
          return 'continue';
        }
        const selected = await hooks.promptChoice({
          title: '选择 Mode',
          subtitle: modes.length === 1 ? '仅有一个可用 Mode · Esc 返回' : '↑↓ 选择 · Enter 确认 · Esc 取消',
          options: modes.map((m) => ({
            id: m.ref,
            label: m.displayName + ' (' + m.ref + ')',
            meta: m.description,
            current: m.ref === active,
          })),
        });
        if (!selected || (selected === active && !save)) return 'continue';
        cleanArgs.push(selected);
      }
      const target = cleanArgs[0];
      if (!target) {
        const host = await Promise.resolve(hooks.ensureConnected()).catch(() => state.host);
        const status = host?.status ?? state.host?.status;
        const active = state.activeMode ?? status?.activeMode;
        const activeLabel = active
          ? `${active.displayName} (${active.ref})`
          : (state.modeRef ?? DEFAULT_MODE_REF);
        hooks.writeLine(`Active mode: ${activeLabel}`);
        if (active?.description) hooks.writeLine(`  ${active.description}`);
        const available = status?.availableModes ?? [];
        if (available.length) {
          hooks.writeLine('Available modes:');
          for (const item of available) {
            const mark = item.ref === active?.ref ? '* ' : '  ';
            hooks.writeLine(`${mark}${item.ref} — ${item.displayName}: ${item.description}`);
          }
        }
        return 'continue';
      }
      if (cleanArgs.length > 1) {
        throw new Error('Usage: /mode [name|name@version] [--save]');
      }
      const normalizedInput = target === 'clear' || target === 'none' ? DEFAULT_MODE_REF : target;
      if (!modeSelectorPattern.test(normalizedInput)) {
        throw new Error('Mode 格式无效，请使用短名或版本化名称（如 default 或 default@1）');
      }
      if (hooks.isRunActive?.()) {
        throw new Error('当前有正在执行的任务，请等待完成或先 /cancel 后再切换 Mode');
      }
      if (state.sessionId) {
        await hooks.ensureConnected();
        const { mode } = await sendHostCommand(state.workdir, {
          type: 'session.mode.select',
          sessionId: state.member?.parentSessionId ?? state.sessionId,
          modeRef: normalizedInput,
        });
        state.sessionModeRef = mode.ref;
        applyReplMode(state, mode);
        hooks.writeLine('已切换当前会话的 Mode 为 ' + mode.displayName + ' (' + mode.ref + ')');
        return 'continue';
      }
      if (state.lastRunId) {
        try {
          const run = await sendHostCommand(state.workdir, {
            type: 'run.query',
            runId: state.lastRunId,
          });
          if (run?.status && ['created', 'running', 'paused', 'cancelling'].includes(run.status)) {
            throw new Error('当前有正在执行的任务，请等待完成或先 /cancel 后再切换 Mode');
          }
        } catch (error) {
          if (error instanceof CliError && ['HOST_UNAVAILABLE', 'NOT_FOUND'].includes(error.code)) {
            // Host stopped or run absent; safe to switch mode.
          } else if (error instanceof Error && error.message.includes('正在执行的任务')) {
            throw error;
          } else if (!(error instanceof CliError)) {
            throw error;
          }
        }
      }

      const host = state.host ?? (await Promise.resolve(hooks.ensureConnected()).catch(() => undefined));
      const available = host?.status?.availableModes;
      const matched = resolveModeSelector(normalizedInput, available);
      if (available?.length && !matched) {
        throw new Error(`未知 Mode "${target}"，可选：${available.map((item) => item.ref).join(', ')}`);
      }
      const resolvedRef = matched?.ref ?? normalizedInput;
      const currentRef = state.activeMode?.ref ?? host?.status?.activeMode?.ref;
      const persistedModeRef = target === 'clear' || target === 'none' ? null : resolvedRef;
      if (currentRef && resolvedRef === currentRef) {
        const currentSummary = state.activeMode ?? host?.status?.activeMode;
        const label = currentSummary ? `${currentSummary.displayName} (${currentSummary.ref})` : currentRef;
        markUserMutated(state, 'mode');
        const syncNotice = await maybePersistDefaults(state, hooks, { modeRef: persistedModeRef }, save);
        hooks.writeLine(`当前已处于模式: ${label} · ${syncNotice}`);
        return 'continue';
      }

      const nextStatus = hooks.switchMode ? await hooks.switchMode(resolvedRef) : undefined;
      applyReplMode(state, nextStatus?.activeMode ?? matched, resolvedRef);
      markUserMutated(state, 'mode');
      const syncNotice = await maybePersistDefaults(
        state,
        hooks,
        {
          modeRef: target === 'clear' || target === 'none' ? null : (state.activeMode?.ref ?? resolvedRef),
        },
        save,
      );
      const label = state.activeMode
        ? `${state.activeMode.displayName} (${state.activeMode.ref})`
        : state.modeRef;
      hooks.writeLine(`已切换至模式: ${label} · ${syncNotice}`);
      if (nextStatus?.boardUrl && !hooks.boardInStatus) {
        hooks.writeLine(`Board: ${nextStatus.boardUrl}`);
      }
      return 'continue';
    }

    case '/skill': {
      const action = (args[0] ?? 'list').toLowerCase();
      const ref = args[1];
      const host = state.host ?? (await Promise.resolve(hooks.ensureConnected()).catch(() => undefined));
      const discovered: readonly DiscoveredSkillSummary[] =
        host?.status?.discoveredSkills ?? (await discoverAgentSkills(state.workdir));
      const disabled = (state.disabledSkills ??= []);

      if (action === 'list') {
        const lines: string[] = [];
        if (discovered.length) {
          lines.push('Discovered skills:');
          for (const item of discovered) {
            const active = !disabled.includes(item.name);
            const marker = active ? '✓' : '○';
            const res = item.resources.length ? ` (${item.resources.length} resources)` : '';
            lines.push(
              `  ${marker} [${item.scope}] ${item.name} — ${item.description}${res}${active ? '' : ' [disabled]'}`,
            );
          }
        } else {
          lines.push('Discovered skills: (none)');
        }
        if (state.skillRefs.length) {
          lines.push(`Pinned versioned skills: ${state.skillRefs.join(', ')}`);
        }
        return presentReadOnly(hooks, 'Skills', async () => lines.join('\n'));
      }

      if (action === 'show' || action === 'info') {
        if (!ref) throw new Error('Usage: /skill show <name>');
        const found = discovered.find((item) => item.name === ref);
        if (!found) throw new Error(`Skill "${ref}" not found.`);
        const active = !disabled.includes(found.name);
        const lines = [
          `Skill: ${found.name} [${found.scope}] (${active ? 'enabled' : 'disabled'})`,
          `Source: ${found.source}`,
          `Description: ${found.description}`,
          ...(found.license ? [`License: ${found.license}`] : []),
          ...(found.compatibility ? [`Compatibility: ${found.compatibility}`] : []),
          `Resources (${found.resources.length}): ${found.resources.length ? found.resources.join(', ') : '(none)'}`,
        ];
        return presentReadOnly(hooks, `Skill · ${found.name}`, async () => lines.join('\n'));
      }

      if (action === 'toggle' || action === 'enable' || action === 'disable') {
        if (!ref) throw new Error(`Usage: /skill ${action} <name>`);
        const found = discovered.find((item) => item.name === ref);
        if (!found) throw new Error(`Skill "${ref}" not found.`);
        const idx = disabled.indexOf(found.name);
        const currentlyDisabled = idx >= 0;
        const shouldEnable = action === 'enable' ? true : action === 'disable' ? false : currentlyDisabled;
        if (shouldEnable && idx >= 0) disabled.splice(idx, 1);
        if (!shouldEnable && idx < 0) disabled.push(found.name);
        hooks.writeLine(
          `Skill "${found.name}" [${found.scope}] ${shouldEnable ? 'enabled' : 'disabled'} for this session.`,
        );
        return 'continue';
      }

      if (action === 'clear') {
        state.skillRefs.length = 0;
        disabled.length = 0;
        hooks.writeLine('Reset skill selection (all discovered skills enabled; pinned refs cleared).');
        return 'continue';
      }

      if (action === 'add') {
        if (!ref) throw new Error('Usage: /skill add <name | name@version>');
        const discoveredMatch = discovered.find((item) => item.name === ref);
        if (discoveredMatch && !contextExtensionRefPattern.test(ref)) {
          const idx = disabled.indexOf(discoveredMatch.name);
          if (idx >= 0) disabled.splice(idx, 1);
          hooks.writeLine(`Skill "${discoveredMatch.name}" [${discoveredMatch.scope}] enabled.`);
          return 'continue';
        }
        if (!contextExtensionRefPattern.test(ref)) {
          throw new Error('Usage: /skill add <name | name@version>');
        }
        if (!state.skillRefs.includes(ref)) state.skillRefs.push(ref);
        hooks.writeLine(`Active skills: ${state.skillRefs.join(', ')}`);
        return 'continue';
      }

      if (action === 'remove') {
        if (!ref) throw new Error('Usage: /skill remove <name | name@version>');
        const index = state.skillRefs.indexOf(ref);
        if (index >= 0) {
          state.skillRefs.splice(index, 1);
          hooks.writeLine(`Active skills: ${state.skillRefs.length ? state.skillRefs.join(', ') : '(none)'}`);
          return 'continue';
        }
        const discoveredMatch = discovered.find((item) => item.name === ref);
        if (discoveredMatch) {
          if (!disabled.includes(discoveredMatch.name)) disabled.push(discoveredMatch.name);
          hooks.writeLine(`Skill "${discoveredMatch.name}" disabled for this session.`);
          return 'continue';
        }
        hooks.writeLine(`Active skills: ${state.skillRefs.length ? state.skillRefs.join(', ') : '(none)'}`);
        return 'continue';
      }
      throw new Error('Usage: /skill [list|show|toggle|enable|disable|add|remove|clear] [name|ref]');
    }

    case '/mcp': {
      const action = (args[0] ?? 'list').toLowerCase();
      const target = args[1];

      const trust = action === 'trust' || action === 'enable';
      const untrust = action === 'untrust' || action === 'disable';
      if (trust || untrust || action === 'auth') {
        if (hooks.isRunActive?.()) {
          throw new Error('当前有正在执行的任务，请等待完成或先 /cancel 后再变更 MCP 设置');
        }
        if (state.lastRunId) {
          try {
            const run = await sendHostCommand(state.workdir, {
              type: 'run.query',
              runId: state.lastRunId,
            });
            if (run?.status && ['created', 'running', 'paused', 'cancelling'].includes(run.status)) {
              throw new Error('当前有正在执行的任务，请等待完成或先 /cancel 后再变更 MCP 设置');
            }
          } catch (error) {
            if (error instanceof CliError && ['HOST_UNAVAILABLE', 'NOT_FOUND'].includes(error.code)) {
              // Safe to proceed when Host is stopped or run is absent.
            } else if (error instanceof Error && error.message.includes('正在执行的任务')) {
              throw error;
            } else if (!(error instanceof CliError)) {
              throw error;
            }
          }
        }
        if (action === 'auth') {
          if (!hooks.promptMcpSecret || !hooks.restartHost)
            throw new UsageError('MCP 授权需要交互式终端，请运行 saturn mcp auth <name>。');
          const before = state.host?.status;
          const result = await authenticateMcpServer(state.workdir, args.slice(1), {
            prompt: hooks.promptMcpSecret,
            ...(before ? { before } : {}),
            restart: hooks.restartHost,
          });
          hooks.writeLine(result ? formatMcpServerStatus(result.server) : '已取消 MCP 授权。');
          return 'continue';
        }
        await setWorkspaceMcpTrust(state.workdir, trust);
        const nextStatus = hooks.restartHost ? await hooks.restartHost() : undefined;
        const info = await listMcpServersInfo(state.workdir, nextStatus ?? state.host?.status);
        const lines = [
          trust
            ? `已信任当前工作区 (${state.workdir}) 的 .mcp.json${hooks.restartHost ? '，Host 已重新加载。' : '（下次启动 Host 时生效）。'}`
            : `已撤销当前工作区 (${state.workdir}) 的 .mcp.json 信任${hooks.restartHost ? '，Host 已重新加载。' : '。'}`,
        ];
        for (const srv of info.servers) lines.push('  - ' + formatMcpServerStatus(srv));
        hooks.writeLine(lines.join('\n'));
        return 'continue';
      }

      const host = state.host ?? (await Promise.resolve(hooks.ensureConnected()).catch(() => undefined));
      const info = await listMcpServersInfo(state.workdir, host?.status);

      if (action === 'show' || action === 'get') {
        if (!target) throw new Error('Usage: /mcp show <name>');
        const srv = info.servers.find((item) => item.id === target);
        if (!srv) throw new Error(`MCP server "${target}" not found.`);
        const text = [
          `MCP ${srv.id} [${srv.scope}] (${srv.config.transport})`,
          `  status: ${srv.status}${srv.status === 'ready' && srv.toolCount !== undefined ? ` (${srv.toolCount} tools)` : ''}`,
          `  source: ${srv.source}`,
          `  config: ${JSON.stringify(srv.config)}`,
          ...(srv.error ? [`  error:  ${srv.error}`] : []),
        ].join('\n');
        return presentReadOnly(hooks, `MCP · ${srv.id}`, async () => text);
      }

      if (action === 'list' || action === 'status') {
        if (!info.servers.length && !info.mcpJsonError) {
          return presentReadOnly(
            hooks,
            'MCP',
            async () => 'MCP servers: (none configured). Use `saturn mcp add` or add `.mcp.json`.',
          );
        }
        const lines = ['MCP servers:'];
        let hasPendingTrust = false;
        for (const srv of info.servers) {
          if (srv.status === 'pending_trust') hasPendingTrust = true;
          lines.push('  - ' + formatMcpServerStatus(srv));
        }
        if (info.mcpJsonError) {
          lines.push(`  - [project] .mcp.json · error: ${info.mcpJsonError}`);
        }
        for (const warning of info.warnings ?? []) {
          lines.push(`  ! 警告：${warning}`);
        }
        if (hasPendingTrust) {
          lines.push('提示: 检测到未信任工作区的 .mcp.json 服务，输入 `/mcp trust` 可信任并启用它们。');
        }
        return presentReadOnly(hooks, 'MCP', async () => lines.join('\n'));
      }

      throw new Error('Usage: /mcp [list|status|trust|untrust|show <name>|auth <name> [--header NAME]]');
    }

    case '/update': {
      if (args.length) throw new Error('用法：/update');
      if (hooks.requestUpdate) await hooks.requestUpdate();
      else hooks.writeLine('运行 saturn update 检查并安装更新。');
      return 'continue';
    }

    case '/config': {
      const sub = (args[0] ?? 'show').toLowerCase();
      const usage = '用法：/config [show|check|init]，--force 仅用于 init。';
      if (sub === 'init') {
        if (args.length > 2 || (args.length === 2 && args[1] !== '--force')) throw new UsageError(usage);
        const result = await initUserConfig(args[1] === '--force');
        hooks.writeLine(renderConfigInit(result));
        return 'continue';
      }
      if (sub === 'show' || sub === 'check') {
        if (args.length > 1) throw new UsageError(usage);
        return presentReadOnly(hooks, sub === 'check' ? '配置检查' : '当前配置', async (signal) => {
          try {
            const { inspection, status, availableModes } = await inspectCliConfig(
              state.workdir,
              sub === 'check',
              signal,
            );
            return sub === 'check'
              ? renderConfigCheck(inspection, status, availableModes)
              : renderConfigSummary(inspection, status);
          } catch (error) {
            if (error instanceof CommandError) return `[Config] 配置检查失败 · ${error.detail}`;
            throw error;
          }
        });
      }
      const suggestion = closestCommand(sub, configActions);
      throw new UsageError(suggestion ? `你是想运行 /config ${suggestion} 吗？${usage}` : usage);
    }

    case '/hosts': {
      const { manageHosts, formatHosts } = await import('./hosts-cli.js');
      if (hooks.promptChoice && args.length === 1 && args[0] === 'stop') {
        const { hosts } = await manageHosts(['list'], state.workdir);
        const options = hosts
          .filter((h) => h.state === 'idle' && path.resolve(h.root) !== path.resolve(state.workdir))
          .map((h) => ({ id: String(h.pid), label: 'PID ' + h.pid, meta: h.root }));
        if (!options.length) {
          hooks.writeLine('没有可停止的空闲 Host。');
          return 'continue';
        }
        const picked = await hooks.promptChoice({ title: '选择空闲 Host', options });
        if (!picked || !(await confirmChange(hooks.promptChoice, '停止 Host · PID ' + picked + '？')))
          return 'continue';
        args.push(picked);
      }
      const report = await manageHosts(args, state.workdir);
      for (const line of formatHosts(report, true).split('\n')) hooks.writeLine(line);
      return 'continue';
    }
    case '/shutdown': {
      await stopHost(state.workdir, state.host);
      state.host = undefined;
      hooks.writeLine('Host stopped.');
      return 'continue';
    }

    default:
      hooks.writeLine(`Unknown command: ${command}. Type /help for available commands.`);
      return 'continue';
  }
}
