import { Sidebar, renderOverview, type SidebarItem } from './workspace-sidebar.js';
import { fileListEnabled, WorkspaceChanges, fileDiff, type ChangedFile } from './workspace-changes.js';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { Drafts, externalEdit, type Draft } from './drafts.js';
import type { FollowUps } from './follow-ups.js';
import { PassThrough } from 'node:stream';
import { DEFAULT_MODE_REF } from '@saturn-universe/protocol';
import type {
  AgentContextMetrics,
  HostSandboxStatus,
  PermissionMode,
  RunProgressLiveAgent,
  RunProgressPage,
  TodoItem,
  TodoStatus,
} from '@saturn-universe/protocol';
import {
  isSlashDraft,
  locateCursor,
  nextCharOffset,
  normalizeCursorOffset,
  offsetAtColumn,
  paletteSelection,
  prevCharOffset,
  prevWordOffset,
  resolvePaletteAction,
  resolvePaletteState,
  ComposerLayout,
  composerDisplayText,
  composerTabWidth,
} from './composer.js';
import type { ChoicePrompt, PaletteState, SlashCommandContext, SlashCommandHint } from './composer.js';
import {
  createTerminalPainter,
  displayGraphemes,
  linkifyTerminalUrls,
  padEndDisplay,
  segmentGraphemes,
  stringDisplayWidth,
  stripAnsi,
  terminalColorEnabled,
  terminalHyperlink,
  terminalHyperlinkTarget,
  truncateDisplay,
  truncateDisplayPath,
  truncateMiddle,
  wrapTextByWidth,
} from './terminal-text.js';
import type { TerminalPainter as Painter } from './terminal-text.js';
import { configApprovalLines, renderCompactSaturnLogo, renderSaturnLogo } from './renderer.js';
import type { ConversationEntry, PendingApprovalView, ToolActivity } from './renderer.js';
import {
  confirmChange,
  isImmediateSlashCommand,
  isOperatorResponseCommand,
  isReconciliationCommand,
  MORE_RESUME_SESSIONS,
  SLASH_COMMAND_HINTS,
} from './slash-commands.js';
import type { LoadResumeSessions, ResumeSessionSelection } from './slash-commands.js';
import { pausePrompt } from './reconcile-command.js';
import { hasSlashMenu, isSubmenu, slashMenu } from './tui-slash-menu.js';
import { createTerminalInput } from './terminal-input.js';
import { decodeKeySequence } from './terminal-keys.js';
import { parseMarkdown, renderParsedMarkdown } from './markdown.js';
import type { MarkdownRowPosition } from './markdown.js';
import { formatDuration, spinnerFrameMs } from './duration.js';
import { copySelection, selectRows } from './terminal-selection.js';
import type { SelectionRow } from './terminal-selection.js';
import { formatTokenCompact } from './usage.js';
import { openBoardUrl } from './board-url.js';
import {
  basicTheme,
  compileTheme,
  roleCode,
  roleText,
  tintRow,
  usesTermiusWinpty,
  resetWindowColors,
  type CompiledTheme,
} from './tui-theme.js';
import { themeError } from './theme-library.js';
import { ThemeSession } from './theme-session.js';
import {
  createProviderWizardSession,
  renderProviderWizardOverlay,
  type ProviderWizardController,
  type ProviderWizardDeps,
  type ProviderWizardResult,
  type ProviderWizardView,
} from './tui-provider-wizard.js';

export type HostPhase = 'connecting' | 'ready' | 'attached' | 'error';

export type TuiFocusArea = 'composer' | 'sidebar';

interface SidebarNavigation {
  readonly memberIds: readonly string[];
  readonly selectedIndex: number;
}
interface TargetPosition {
  readonly row: number;
  readonly colStart: number;
  readonly colEnd: number;
}
type BoardTarget = TargetPosition & { readonly boardUrl: string; readonly memberId?: never };
export type SidebarTarget = SidebarItem;

export type OrbitalEntryKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'planner'
  | 'team'
  | 'tool'
  | 'ledger'
  | 'skill'
  | 'web'
  | 'approval'
  | 'error'
  | 'system';

export interface OrbitalEntry extends ConversationEntry {
  readonly kind: OrbitalEntryKind;
}

export interface ThinkingPhase {
  readonly label: string;
  readonly startedAt: number;
  readonly tone?: 'thinking' | 'planner' | 'tool' | 'team';
}

export interface OrbitalSatellite {
  readonly id: string;
  readonly role: 'main' | 'worker';
  readonly status: string;
  readonly task?: string | undefined;
  readonly parentMemberId?: string | undefined;
  readonly depth?: number | undefined;
  readonly lastSteered?: { readonly by: string; readonly at: number };
}

const TERMINAL_SATELLITE_STATUSES = new Set(['completed', 'failed', 'interrupted', 'cancelled']);

function isTerminalSatelliteStatus(status: string): boolean {
  return TERMINAL_SATELLITE_STATUSES.has(status);
}

function sectionTitle(name: string, value: string, width: number, p: Painter, focused = false) {
  const rule = '─'.repeat(Math.max(0, width - stringDisplayWidth(name + value) - (value ? 2 : 1)));
  return ` ${focused ? p.brightCyan(name) : p.whiteBold(name)} ${p.dim(rule)}${value ? ' ' + p.dim(value) : ''}`;
}

const satelliteLabels: Record<string, string> = {
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
  waiting_children: '等待子任务',
  thinking: '思考中',
  tool: '调用中',
  approval: '待审批',
  idle: '空闲',
  active: '执行中',
  queued: '排队中',
  watching: '观察中',
  delegating: '分派中',
};

function satelliteHeaderLines(visibleCount: number, satellites: readonly OrbitalSatellite[], width: number) {
  const counts = new Map<string, number>();
  for (const sat of satellites) {
    if (sat.role === 'worker' && isTerminalSatelliteStatus(sat.status))
      counts.set(sat.status, (counts.get(sat.status) ?? 0) + 1);
  }
  const groups = [...TERMINAL_SATELLITE_STATUSES]
    .filter((status) => counts.has(status))
    .map((status) => `${counts.get(status)} ${satelliteLabels[status]}`);
  const summary = groups.join(' · ');
  const heading = `${visibleCount}${summary ? ' · ' + summary : ''}`;
  if (stringDisplayWidth(heading) + 10 <= width) return [heading];
  const rows = [String(visibleCount)];
  let row = '';
  for (const group of groups) {
    if (row && stringDisplayWidth(row + ' · ' + group) > width) {
      rows.push(row);
      row = '';
    }
    row += (row ? ' · ' : '') + group;
  }
  if (row) rows.push(row);
  return rows;
}

function satelliteTree(satellites: readonly OrbitalSatellite[], includeFinished = false) {
  const roots = satellites.filter((sat) => sat.role === 'main').map((sat) => ({ sat, branch: '' }));
  const allWorkers = satellites.filter((sat) => sat.role === 'worker');
  const activeWorkerIds = new Set(
    allWorkers.filter((sat) => !isTerminalSatelliteStatus(sat.status)).map(({ id }) => id),
  );
  // Keep a parent worker visible if any of its child helpers is still active.
  for (let changed = true; changed; ) {
    changed = false;
    for (const sat of allWorkers) {
      if (
        sat.parentMemberId &&
        sat.parentMemberId !== sat.id &&
        activeWorkerIds.has(sat.id) &&
        allWorkers.some((parent) => parent.id === sat.parentMemberId) &&
        !activeWorkerIds.has(sat.parentMemberId)
      ) {
        activeWorkerIds.add(sat.parentMemberId);
        changed = true;
      }
    }
  }
  const workers = allWorkers.filter((sat) => activeWorkerIds.has(sat.id));
  const parents = new Set(workers.map(({ id }) => id));
  const isChild = (sat: OrbitalSatellite) =>
    sat.depth !== 1 && sat.parentMemberId !== sat.id && parents.has(sat.parentMemberId ?? '');
  const top = workers.filter((sat) => !isChild(sat));
  const shown = new Set(top.map(({ id }) => id));
  const children = new Map<string, OrbitalSatellite[]>();
  for (const sat of workers) {
    const parent = sat.parentMemberId;
    if (!shown.has(sat.id) && parent && shown.has(parent)) {
      const siblings = children.get(parent) ?? [];
      siblings.push(sat);
      children.set(parent, siblings);
    } else if (!shown.has(sat.id)) {
      top.push(sat);
    }
  }
  return [
    ...roots,
    ...top.flatMap((sat, index) => {
      const end = index === top.length - 1;
      const siblings = children.get(sat.id) ?? [];
      return [
        { sat, branch: end ? '└─ ' : '├─ ' },
        ...siblings.map((child, i) => ({
          sat: child,
          branch: `${end ? '   ' : '│  '}${i === siblings.length - 1 ? '└─' : '├─'} `,
        })),
      ];
    }),
    ...(includeFinished
      ? allWorkers.filter((sat) => !activeWorkerIds.has(sat.id)).map((sat) => ({ sat, branch: '' }))
      : []),
  ];
}

export interface OrbitalViewModel extends SlashCommandContext {
  readonly sidebar?: Sidebar;
  readonly changedFiles?: readonly ChangedFile[];
  readonly selectedFile?: string | undefined;
  readonly workdir: string;
  readonly winpty?: boolean;
  readonly hyperlinks?: boolean | undefined;
  readonly hostPhase: HostPhase;
  readonly connectingSince?: number | undefined;
  readonly archivePreviewReady?: boolean | undefined;
  readonly startupDraft?: string | undefined;
  readonly startupSelection?: string | undefined;
  readonly hostError?: string | undefined;
  readonly spinnerFrame?: number | undefined;
  readonly welcomeFrame?: number | undefined;
  readonly logoDotAspect?: number | undefined;
  readonly profileLabel: string;
  readonly contextWindow?: number | undefined;
  readonly usage?: AgentContextMetrics | undefined;
  readonly stepCount?: number | undefined;
  readonly mainTurn?: { readonly ordinal: number; readonly status: string } | undefined;
  readonly latestRunStatus?: string | undefined;
  readonly credReady: boolean;
  readonly warning?: string | undefined;
  readonly permissionMode?: PermissionMode;
  readonly workspaceTools: boolean;
  readonly collaboration?:
    | {
        readonly kind: 'host';
        readonly address: string;
        readonly members: readonly { readonly name: string; readonly role: string }[];
      }
    | {
        readonly kind: 'remote';
        readonly member: string;
        readonly role: string;
        readonly scope: string;
        readonly pendingApprovals?: number;
      }
    | undefined;
  readonly sandbox?: HostSandboxStatus | undefined;
  readonly sessionId?: string | undefined;
  readonly teamMember?: string | undefined;
  readonly runCount: number;
  readonly turnCount: number;
  readonly todos: readonly TodoItem[];
  readonly inboxCount: number;
  readonly activeRun: boolean;
  readonly detaching?: boolean | undefined;
  readonly pauseReason?: string | undefined;
  readonly reconciliationPending?: boolean;
  readonly completionGuardReason?: string | undefined;
  readonly thinking?: ThinkingPhase | undefined;
  readonly nowMs?: number | undefined;
  readonly runStartedAt?: number | undefined;
  readonly satellites: readonly OrbitalSatellite[];
  readonly liveAgents?: RunProgressPage['liveAgents'];
  readonly entries: readonly OrbitalEntry[];
  readonly scrollOffset: number;
  readonly newFeedOutput?: boolean;
  readonly showSidebar: boolean;
  readonly pluginHints?: readonly SlashCommandHint[] | undefined;
  readonly compactView?: boolean;
  readonly sidebarPinnedOff?: boolean;
  readonly showDetails?: boolean;
  readonly focusArea?: TuiFocusArea | undefined;
  readonly focusedSatelliteId?: string | undefined;
  readonly buffer: string;
  readonly cursor: number;
  readonly composerScrollOffset?: number | undefined;
  readonly queuedCount?: number | undefined;
  readonly queuedPrompt?: { readonly text: string; readonly count: number } | undefined;
  readonly queueFeedback?:
    | 'pending'
    | 'checking'
    | 'accepted'
    | 'returned'
    | 'withdrawn'
    | 'history'
    | 'unknown'
    | undefined;
  readonly sideQuestion?: SideQuestion | undefined;
  readonly paletteDismissed?: boolean | undefined;
  readonly paletteState?: PaletteState | undefined;
  readonly paletteIndex?: number | undefined;
  readonly approvalPrompt?: PendingApprovalView | undefined;
  readonly operatorRequests?: readonly OrbitalEntry[] | undefined;
  readonly choicePicker?: ChoicePicker | undefined;
  readonly secretPrompt?:
    | { readonly label: string; readonly plain?: string; readonly maskLength: number }
    | undefined;
  readonly providerWizard?: ProviderWizardView | undefined;
  readonly statusHint?: string | undefined;
  readonly updateNotice?: string | undefined;
  readonly reconnecting?: boolean;
  readonly pendingSatellite?: string | undefined;
  readonly color?: boolean | undefined;
}

interface ChoicePicker extends ChoicePrompt {
  readonly selectedIndex: number;
  readonly loading?: true;
}

interface SideQuestion {
  readonly title: string;
  readonly page?: boolean;
  readonly question?: string | undefined;
  readonly loadingLabel?: string | undefined;
  readonly result?: string;
  readonly scroll: number;
}

export interface ComposerRegion {
  readonly topRow: number;
  readonly bottomRow: number;
  readonly colStart: number;
  readonly colEnd: number;
  readonly scrollOffset: number;
  readonly maxScroll: number;
  readonly rows: readonly SelectionRow[];
}

export interface OrbitalFrame {
  readonly sideQuestionMaxScroll?: number;
  readonly choiceTargets?: readonly { readonly id: string; readonly row: number; readonly colEnd: number }[];
  readonly lines: string[];
  readonly cursorRow: number;
  readonly cursorCol: number;
  readonly cursorVisible?: boolean | undefined;
  readonly selectionRows: readonly SelectionRow[];
  readonly allSelectionRows: readonly SelectionRow[];
  readonly feedStartIndex: number;
  readonly latestTarget?: { readonly row: number; readonly colStart: number; readonly colEnd: number };
  readonly composerRegion: ComposerRegion;
  readonly sidebarTargets: readonly SidebarTarget[];
  readonly sidebarNavigation?: SidebarNavigation | undefined;
  readonly viewport: {
    readonly columns: number;
    readonly rows: number;
    readonly offset: number;
    readonly maxOffset: number;
    readonly anchor?: FeedAnchor;
  };
}

interface FeedAnchor {
  readonly entry: number;
  readonly line: number;
  readonly part?: number | undefined;
  readonly logicalLine?: number | undefined;
  readonly offset?: number | undefined;
  readonly tableCell?: number | undefined;
}

export type OrbitalTelemetryPatch = Omit<
  Partial<OrbitalViewModel>,
  'entries' | 'buffer' | 'cursor' | 'paletteDismissed' | 'paletteState' | 'paletteIndex' | 'showDetails'
>;

export interface OrbitalTuiOptions {
  readonly themeEnv?: NodeJS.ProcessEnv;
  readonly hints: readonly SlashCommandHint[];
  readonly initialModel: Omit<
    OrbitalViewModel,
    | 'entries'
    | 'scrollOffset'
    | 'buffer'
    | 'cursor'
    | 'paletteDismissed'
    | 'paletteState'
    | 'paletteIndex'
    | 'showDetails'
  >;
}

export interface OrbitalTimeline {
  setEntry(entry: OrbitalEntry, key?: string, beforeKey?: string): void;
  rekeyEntry(from: string, to: string): void;
  removeEntry(key: string): void;
}

type SteerHandler = (
  text: string,
  signal: AbortSignal,
) => Promise<boolean | 'unknown' | (() => Promise<boolean>)>;

export interface OrbitalTui extends OrbitalTimeline {
  showWorkspaceDiff?(): void;
  enter(): void;
  leave(): void | Promise<void>;
  appendEntry(kind: OrbitalEntryKind, text: string): void;
  selectTimeline(key: string): void;
  timelineFor(key: string): OrbitalTimeline;
  resetTimelines(): void;
  restartWelcomeAnimation(): void;
  clearEntries(): void;
  showHistoryPreview(entries: readonly OrbitalEntry[]): void;
  prependHistory(entries: readonly (OrbitalEntry & { readonly key: string })[]): void;
  onOlderHistory(fn: () => void): void;
  updateTelemetry(patch: OrbitalTelemetryPatch): void;
  waitForSubmission(): Promise<string | null>;
  restoreInput(text: string): boolean;
  promptApproval(pending: PendingApprovalView, signal?: AbortSignal): Promise<'y' | 'n' | 'd' | null>;
  promptChoice(prompt: ChoicePrompt): Promise<string | null>;
  promptSecret(label: string, visible?: boolean): Promise<string | null>;
  openProviderWizard(deps: ProviderWizardDeps): Promise<ProviderWizardResult>;
  promptResumeSession?(load: LoadResumeSessions): Promise<ResumeSessionSelection>;
  onDetach(fn: () => void): void;
  onExit(fn: () => void): void;
  onInterrupt?(fn: () => void): void;
  onImmediateSubmission(fn: (value: string) => boolean | void): void;
  onSteer(fn: SteerHandler): void;
  steeringConsumed?(text: string): void;
  useFollowUps?(queue: FollowUps | undefined): void;
  showSideQuestion(question: string, ask: (signal: AbortSignal) => Promise<string>): void;
  showInfoOverlay(title: string, load: (signal: AbortSignal) => Promise<string>, subtitle?: string): void;
  closeSideQuestion(): void;
  onNavigation?(fn: (value: string) => boolean): void;
  onSelectSatellite?(fn: (memberId: string) => void): void;
  renderNow(): void;
}

const SPINNER_FRAMES = ['◐', '◓', '◑', '◒'] as const;
const THINKING_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const welcomeFrameMs = 250;
// The 30-cell Braille block is the only moving part of a welcome row.
const planetRow = /^( *)(\u2800(?:[\u2800-\u28ff]|\x1b\[[0-9;]+m)*)(.*)$/;
const mouseHandoffMs = 25;

function fitCell(text: string, width: number): string {
  const used = stringDisplayWidth(text);
  return used <= width ? text + ' '.repeat(width - used) : padEndDisplay(truncateDisplay(text, width), width);
}

function paintTerminalRow(line: string): string {
  const content = line.replace(/ +$/, '');
  if (content.length === line.length) return line;
  const lastCsi = content.lastIndexOf('\x1b[');
  // Erase only unstyled padding. Spaces painted under a background or reverse video are significant.
  return lastCsi < 0 || content.startsWith('\x1b[0m', lastCsi) ? content + '\x1b[K' : line;
}

// In a CJK WinPTY console these decorations consume two cells before
// reaching the terminal. Only substitute UI labels, never conversation or input.
function winptyLabel(text: string): string {
  return text
    .replaceAll('◎', '◉')
    .replaceAll('·', '∙')
    .replaceAll('○', '◦')
    .replaceAll('…', '~')
    .replaceAll('▲', '^')
    .replaceAll('▼', 'v');
}

function renderDockMetadata(model: OrbitalViewModel, cols: number, p: Painter): string[] {
  const isMain = (model.teamMember ?? 'main') === 'main';
  const contextWindow = model.usage?.contextWindow ?? (isMain ? model.contextWindow : undefined);
  const {
    lastInputTokens: lastInput,
    lastOutputTokens: lastOutput,
    lastCachedInputTokens: lastCached,
    outputTokensPerSec: tps,
  } = model.usage ?? {};
  const used = lastInput === undefined ? undefined : lastInput + (lastOutput ?? 0);
  const context =
    used !== undefined && contextWindow !== undefined && contextWindow > 0
      ? {
          pct: Math.min(999, Math.max(0, Math.round((used / contextWindow) * 100))),
          tokens: `${formatTokenCompact(used)}/${formatTokenCompact(contextWindow)}`,
        }
      : undefined;
  const ctxPct = context?.pct;
  const tpsVal = tps !== undefined && tps > 0 ? Math.round(tps) : undefined;
  const cachePct =
    lastInput !== undefined && lastInput > 0 && lastCached !== undefined
      ? Math.min(100, Math.max(0, Math.round((lastCached / lastInput) * 100)))
      : undefined;
  const ctxColor = ctxPct === undefined ? p.dim : ctxPct >= 85 ? p.red : ctxPct >= 60 ? p.yellow : p.cyan;
  const cacheColor = cachePct === undefined || cachePct < 40 ? p.dim : cachePct >= 75 ? p.green : p.yellow;

  function bar(cells: number, pct: number, paint: (text: string) => string) {
    const filled = Math.min(cells, Math.round((pct / 100) * cells));
    return `${filled ? paint('▓'.repeat(filled)) : ''}${filled < cells ? p.dim('░'.repeat(cells - filled)) : ''}`;
  }

  function telemetryString(ctxCells: number, showTokens: boolean, includeCache = true): string {
    const ctx = ctxPct === undefined ? p.dim('--') : ctxColor(`${ctxPct}%`);
    const detail = showTokens && context ? ` ${p.dim(context.tokens)}` : '';
    const ctxPart =
      ctxCells > 0 ? `CTX ${bar(ctxCells, ctxPct ?? 0, ctxColor)} ${ctx}${detail}` : `CTX ${ctx}`;
    const speed = tpsVal === undefined ? p.dim('--') : p.gold(String(tpsVal));
    const tpsPart = tpsVal === undefined ? `TPS ${speed}` : `${speed} ${p.dim('t/s')}`;
    const cache = cachePct === undefined ? p.dim('--') : cacheColor(`${cachePct}%`);
    const cachePart = `CACHE ${cache}`;
    return includeCache
      ? `${ctxPart} ${p.dim('·')} ${tpsPart} ${p.dim('·')} ${cachePart}`
      : `${ctxPart} ${p.dim('·')} ${tpsPart}`;
  }

  const rawModel = terminalText(model.modelId || model.profileLabel)
    .replace(/\s+/g, ' ')
    .trim();
  const hasModel = Boolean(rawModel && rawModel !== '—');
  const effort =
    model.modelId && model.reasoningEffort
      ? ` · ${terminalText(model.reasoningEffort).replace(/\s+/g, ' ').trim()}`
      : '';
  const modelPlain = hasModel ? `${rawModel}${effort}` : '';
  const waitingForProfile = model.hostPhase === 'connecting' && !hasModel;
  const leftLabel = hasModel
    ? model.credReady
      ? modelPlain
      : `⚠ ${modelPlain}`
    : !model.credReady && !waitingForProfile
      ? '⚠ 未配置 Provider · /provider'
      : '';
  const styleLeft = (text: string) => (!text ? '' : model.credReady ? p.cyan(text) : p.yellow(text));

  if (model.compactView && !model.showDetails && leftLabel) {
    const right = [
      ctxPct !== undefined ? 'CTX ' + ctxPct + '%' : '',
      model.activeRun && tpsVal ? tpsVal + ' t/s' : '',
      cols >= 64 ? 'Ctrl+P 命令' : '',
    ]
      .filter(Boolean)
      .join('   ');
    const gap = cols - stringDisplayWidth(leftLabel) - stringDisplayWidth(right);
    if (gap >= 2) return [styleLeft(leftLabel) + ' '.repeat(gap) + p.dim(right)];
  }
  const full = telemetryString(8, true);
  if (leftLabel) {
    const room = cols - stringDisplayWidth(leftLabel) - stringDisplayWidth(full) - 2;
    if (room >= 0) {
      const keys = [
        ...(model.entries.length ? [`Ctrl+O ${model.showDetails ? '摘要' : '详情'}`] : []),
        ...(cols >= 100 ? ['Ctrl+B 侧栏'] : []),
        '/ 命令',
      ];
      while (keys.length && stringDisplayWidth(keys.join('  ')) + 2 > room) keys.pop();
      const hint = keys.join('  ');
      const gap = ' '.repeat(room - stringDisplayWidth(hint));
      return [`${styleLeft(leftLabel)}  ${full}${gap}${hint ? p.dim(hint) : ''}`];
    }
  }

  const candidates = [
    full,
    telemetryString(8, false),
    telemetryString(5, false),
    telemetryString(0, false),
    telemetryString(0, false, false),
  ];
  if (leftLabel) {
    const leftW = stringDisplayWidth(leftLabel);
    for (const right of candidates) {
      const rightW = stringDisplayWidth(right);
      if (leftW + 2 + rightW <= cols) {
        return [fitCell(`${styleLeft(leftLabel)}  ${right}`, cols)];
      }
    }
    const right = candidates[2]!;
    const rightW = stringDisplayWidth(right);
    if (cols - rightW - 2 >= 12) {
      const fittedLeft = truncateMiddle(leftLabel, cols - rightW - 2);
      const gap = cols - stringDisplayWidth(fittedLeft) - rightW;
      return [fitCell(`${styleLeft(fittedLeft)}${' '.repeat(gap)}${right}`, cols)];
    }
  }

  const warnPrefix = model.credReady || waitingForProfile ? '' : `${p.yellow('⚠')} `;
  const fallbackBudget = Math.max(4, cols - (warnPrefix ? 2 : 0));
  for (const right of candidates) {
    if (stringDisplayWidth(right) <= fallbackBudget) return [fitCell(`${warnPrefix}${right}`, cols)];
  }
  return [fitCell(`${warnPrefix}${truncateDisplay(candidates.at(-1)!, fallbackBudget)}`, cols)];
}

function formatCoordinatorIdleLabel(activeWorkers: number): string {
  return activeWorkers === 1
    ? 'Coordinator Idle · 1 Worker Active'
    : `Coordinator Idle · ${activeWorkers} Workers Active`;
}

function renderActivityLine(model: OrbitalViewModel, cols: number, p: Painter): string {
  if (model.reconnecting)
    return fitCell(p.yellow(' 连接中断 · 正在重连 · 任务状态待确认 · 草稿已保留'), cols);
  if (model.detaching) return fitCell(p.yellow(' 正在分离…'), cols);
  if (model.activeRun && model.completionGuardReason) {
    const reason = terminalText(model.completionGuardReason).replace(/\s+/g, ' ').trim();
    return fitCell(p.yellow(` 等待完成条件 · ${reason}`), cols);
  }
  const frame = Math.max(0, Math.floor(model.spinnerFrame ?? 0));
  const spinner = THINKING_SPINNER[frame % THINKING_SPINNER.length]!;
  const now = model.nowMs ?? Date.now();
  const active = Object.entries(model.liveAgents ?? {})
    .filter(
      ([memberId, agent]) =>
        agent.phase && agent.phase !== 'idle' && (!model.teamMember || model.teamMember === memberId),
    )
    .sort(([, a], [, b]) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
  const [liveMemberId, live] = active[0] ?? [];
  const mainSatellite = model.satellites.find((sat) => sat.role === 'main');
  const activeWorkerCount = model.satellites.filter(
    (sat) =>
      sat.role === 'worker' &&
      [
        'running',
        'running:ro',
        'queued',
        'waiting',
        'waiting_approval',
        'delegating',
        'waiting_children',
        'launching',
        'thinking',
        'tool',
      ].includes(sat.status),
  ).length;
  const mainPhase = model.liveAgents?.main?.phase;
  const coordinatorIdle =
    Boolean(model.activeRun) &&
    !model.teamMember &&
    activeWorkerCount > 0 &&
    (!mainPhase || mainPhase === 'idle') &&
    (mainSatellite?.status === 'idle' ||
      mainSatellite?.status === 'waiting' ||
      mainSatellite?.status === 'watching');
  const tone = coordinatorIdle
    ? 'team'
    : live?.phase === 'tool' || live?.phase === 'waiting_approval'
      ? 'tool'
      : live && liveMemberId !== 'main'
        ? 'team'
        : (model.thinking?.tone ?? 'thinking');
  const startedAt = model.runStartedAt ?? model.thinking?.startedAt;
  const runElapsed = startedAt !== undefined ? formatDuration(Math.max(0, now - startedAt)) : undefined;
  const baseLabel = coordinatorIdle
    ? [formatCoordinatorIdleLabel(activeWorkerCount), runElapsed].filter(Boolean).join(' · ')
    : live
      ? `${liveMemberId} · ${agentStatus(live, now)}`
      : [model.thinking?.label ?? 'Saturn Orbiting', runElapsed].filter(Boolean).join(' · ');

  const queueLabel =
    !model.queuedPrompt && (model.queuedCount ?? 0) > 0 ? `排队 ${model.queuedCount}` : undefined;
  const label = [baseLabel, queueLabel].filter(Boolean).join(' · ');

  const spinnerColor =
    tone === 'planner' ? p.magenta : tone === 'tool' ? p.yellow : tone === 'team' ? p.cyan : p.brightCyan;
  const baseToneColor = tone === 'planner' ? p.magenta : tone === 'tool' ? p.yellow : p.cyan;

  const leftRaw = ` ${spinnerColor(spinner)} ${baseToneColor(label)}`;
  const leftW = stringDisplayWidth(leftRaw);
  const rightPlain = live && runElapsed ? runElapsed : undefined;

  if (rightPlain) {
    const rightW = stringDisplayWidth(rightPlain);
    if (leftW + rightW + 2 <= cols) {
      const gap = cols - leftW - rightW;
      return fitCell(`${leftRaw}${' '.repeat(gap)}${p.dim(rightPlain)}`, cols);
    }
  }
  return fitCell(leftRaw, cols);
}

function renderBoardLine(url: string, cols: number, indent: string, hyperlinks: boolean, p: Painter) {
  const target = hyperlinks ? terminalHyperlinkTarget(url) : undefined;
  const prefix = indent + 'Board: ';
  const budget = Math.max(0, cols - prefix.length);
  let label = terminalText(url).replace(/\s+/g, ' ').trim();
  if (target && stringDisplayWidth(label) > budget) label = new URL(target).host;
  const text = p.cyan(prefix + truncateDisplay(label, budget));
  return {
    text: target ? terminalHyperlink(text, target, 'board') : text,
    target,
    width: stringDisplayWidth(text),
  };
}

function renderDockStatus(model: OrbitalViewModel, cols: number, p: Painter, hideBoard = false) {
  const lines: string[] = [];
  let connectionRow: number | undefined;
  let board: BoardTarget | undefined;
  if (model.activeRun && model.reconciliationPending)
    lines.push(fitCell(p.yellow('/reconcile · 工具操作结果待核对'), cols));
  if (model.startupDraft) {
    const summary = terminalText(model.startupDraft.slice(0, 128)).replace(/\s+/g, ' ').trim();
    lines.push(fitCell(p.cyan((cols >= 60 ? '↑ 编辑 · ' : '') + 'Esc 撤回 · 启动后发送 · ' + summary), cols));
  }
  if (!model.activeRun && !model.thinking && (model.queuedCount ?? 0) > 0) {
    lines.push(fitCell(p.dim(`排队 ${model.queuedCount} 条消息等待发送`), cols));
  }
  if (
    model.teamMember &&
    (!model.compactView ||
      cols < 48 ||
      model.buffer.includes('\n') ||
      stringDisplayWidth(model.buffer) > cols - 8)
  )
    lines.push(fitCell(p.cyan('成员 ' + terminalText(model.teamMember) + ' · Esc 返回 main'), cols));
  if (model.boardUrl && !hideBoard && (!model.compactView || model.showDetails)) {
    const { text, target, width } = renderBoardLine(model.boardUrl, cols, '', Boolean(model.hyperlinks), p);
    if (target) board = { row: lines.length + 1, colStart: 1, colEnd: width, boardUrl: target };
    lines.push(fitCell(text, cols));
  }
  if (!hideBoard) {
    const narrowParts: string[] = [];
    if (model.todos.length > 0) {
      const done = model.todos.filter((item) => item.status === 'completed').length;
      narrowParts.push(`任务进度 ${done}/${model.todos.length}`);
    }
    const activeWorkers = model.satellites.filter(
      (sat) => sat.role === 'worker' && !isTerminalSatelliteStatus(sat.status),
    ).length;
    if (activeWorkers > 0) {
      narrowParts.push(`智能体 ${activeWorkers} 活跃`);
    }
    if (model.collaboration) {
      narrowParts.push(
        model.collaboration.kind === 'remote'
          ? `远程 ${terminalText(model.collaboration.member)} (${model.collaboration.role})`
          : `协作在线 ${model.collaboration.members.length} 人`,
      );
    }
    if (narrowParts.length > 0) {
      lines.push(fitCell(p.dim(narrowParts.join(' · ')), cols));
    }
  }
  if (model.pauseReason && !model.activeRun && !model.approvalPrompt) {
    const { label, action } = pausePrompt(model.pauseReason);
    lines.push(fitCell(p.yellow(`已暂停 · ${label}`), cols));
    for (const part of action.split(' · ')) lines.push(fitCell(p.yellow(part), cols));
  }
  if (model.hostPhase === 'connecting') {
    connectionRow = lines.length;
    const spinner = SPINNER_FRAMES[(model.spinnerFrame ?? 0) % SPINNER_FRAMES.length]!;
    const elapsed =
      model.connectingSince === undefined ? 0 : (model.nowMs ?? Date.now()) - model.connectingSince;
    const label = `${spinner} Linking Orbit${elapsed >= 1000 ? ' · ' + formatDuration(elapsed) : ''}`;
    const hint = model.archivePreviewReady
      ? ' · 后台重建索引 · 可输入 · /resume 预览'
      : ' · 可输入 /resume 预览会话';
    lines.push(
      fitCell(
        p.cyan(label) +
          ((model.archivePreviewReady || elapsed >= 3000) && stringDisplayWidth(label + hint) <= cols
            ? p.dim(hint)
            : ''),
        cols,
      ),
    );
  } else if (model.hostPhase === 'error') {
    lines.push(fitCell(p.red(`✕ ${terminalText(model.hostError ?? 'Host connection error')}`), cols));
  }
  if (model.statusHint) {
    lines.push(fitCell(p.yellow(terminalText(model.statusHint)), cols));
  }
  return { lines, connectionRow, board };
}

function todoStatusPriority(status: TodoStatus): number {
  switch (status) {
    case 'in_progress':
      return 0;
    case 'pending':
      return 1;
    case 'completed':
      return 2;
    case 'cancelled':
      return 3;
  }
}

function formatTodoLine(item: TodoItem, width: number, p: Painter): string {
  const text = truncateDisplay(terminalText(item.content), Math.max(4, width - 4));
  switch (item.status) {
    case 'completed':
      return `  ${p.green('✓')} ${p.dim(text)}`;
    case 'in_progress':
      return `  ${p.gold('▸')} ${p.gold(text)}`;
    case 'pending':
      return `  ${p.dim('○')} ${text}`;
    case 'cancelled':
      return `  ${p.dim('✕')} ${p.dim(text)}`;
  }
}

function agentStatus(agent: RunProgressLiveAgent, now: number): string {
  const elapsed = Date.parse(agent.requestStartedAt ?? '');
  const duration = Number.isFinite(elapsed) ? ` ${formatDuration(now - elapsed)}` : '';
  const retry =
    agent.retryAttempt === undefined
      ? ''
      : `retry ${agent.retryAttempt}${agent.retryMaxAttempts === undefined ? '' : `/${agent.retryMaxAttempts}`}`;
  switch (agent.phase) {
    case 'compacting':
      return [
        (agent.activityStage
          ? {
              pruning: '正在裁剪工具结果',
              retaining: '正在本地整理上下文',
              waiting: '等待后台摘要',
              queued: '摘要等待配额',
              summary: '正在生成摘要',
              backoff: '摘要等待重试',
            }[agent.activityStage]
          : '正在整理上下文') + duration,
        retry,
      ]
        .filter(Boolean)
        .join(' · ');
    case 'thinking':
      return [(agent.activityStage === 'queued' ? '等待模型配额' : 'thinking') + duration, retry]
        .filter(Boolean)
        .join(' · ');
    case 'streaming':
      return [`streaming${duration}`, retry].filter(Boolean).join(' · ');
    case 'retrying':
      return retry || 'retrying';
    case 'tool': {
      const tool = agent.currentTool ?? 'tool';
      return agent.stepCount === undefined ? tool : `${tool} · step ${agent.stepCount}`;
    }
    case 'waiting_approval':
      return 'awaiting approval';
    case 'idle':
    case undefined:
      return 'idle';
  }
}

function satelliteStatus(
  sat: OrbitalSatellite,
  live: RunProgressLiveAgent | undefined,
  frame: number,
  p: Painter,
) {
  const spinner = THINKING_SPINNER[frame % THINKING_SPINNER.length]!;
  switch (sat.status) {
    case 'completed':
      return { glyph: p.green('✓'), label: sat.status };
    case 'failed':
    case 'interrupted':
      return { glyph: p.red('✕'), label: sat.status };
    case 'waiting_children':
      return { glyph: p.dim('·'), label: sat.status };
  }
  const phase =
    sat.status === 'waiting_approval' || sat.status === 'awaiting approval'
      ? 'waiting_approval'
      : live?.phase && live.phase !== 'idle'
        ? live.phase
        : sat.status;
  switch (phase) {
    case 'compacting':
      return { glyph: p.brightCyan(spinner), label: '整理上下文', running: true };
    case 'running':
    case 'running:ro':
    case 'launching':
    case 'thinking':
    case 'streaming':
    case 'retrying':
      return { glyph: p.brightCyan(spinner), label: 'thinking', running: true };
    case 'tool':
      return { glyph: p.yellow(spinner), label: 'tool', running: true };
    case 'waiting_approval':
      return { glyph: p.magenta(frame % 8 < 4 ? '◉' : '○'), label: 'approval' };
    case 'waiting':
      return { glyph: p.dim('·'), label: 'queued' };
    default:
      return { glyph: p.dim('·'), label: phase };
  }
}

function splitWorkspacePath(workdir: string): { readonly name: string; readonly parent?: string } {
  const cleaned = workdir.replace(/[\\/]+$/, '');
  if (!cleaned) return { name: workdir || '.' };
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx < 0) return { name: cleaned };
  const name = cleaned.slice(idx + 1);
  const parent = cleaned.slice(0, idx) || cleaned.slice(0, 1);
  return name ? { name, parent } : { name: cleaned };
}

function renderSidebarLines(
  model: OrbitalViewModel,
  tree: ReturnType<typeof satelliteTree>,
  width: number,
  height: number,
  p: Painter,
  colStart: number,
): {
  readonly lines: string[];
  readonly targets: SidebarTarget[];
  readonly navigation?: SidebarNavigation;
  readonly animated: boolean;
} {
  const lines: string[] = [];
  let animated = false;
  const targets: SidebarTarget[] = [];
  const inner = Math.max(8, width - 2);
  const colEnd = colStart + width - 1;
  const viewedMember = model.teamMember ?? 'main';
  const board = model.boardUrl
    ? renderBoardLine(model.boardUrl, width, '  ', Boolean(model.hyperlinks), p)
    : undefined;

  lines.push(sectionTitle('工作区', '', inner, p));
  const workdir = terminalText(model.workdir).replace(/\s+/g, ' ').trim();
  const ws = splitWorkspacePath(workdir);
  lines.push(`  ${p.cyan(truncateDisplay(ws.name, Math.max(4, width - 3)))}`);
  if (ws.parent) {
    lines.push(`  ${p.dim(truncateDisplayPath(ws.parent, Math.max(4, width - 3)))}`);
  }
  const turn = model.mainTurn;
  const paused =
    turn?.status === 'paused' ? (model.pauseReason === 'approval' ? '（待审批）' : '（已暂停）') : '';
  const steps = model.stepCount ?? (model.sessionId ? '—' : 0);
  lines.push(`  ${p.dim('轮次')} ${turn?.ordinal ?? '—'}${paused}  ${p.dim('步数')} ${steps}`);
  if (model.sandbox && model.sandbox.backend !== 'host') {
    const sb = model.sandbox;
    const stateLabel = sb.fallbackActive
      ? p.yellow(`⚠ ${sb.backend}→host (unsafe fallback)`)
      : sb.state === 'ready'
        ? sb.backend === 'native'
          ? p.green('Native')
          : p.green(`${sb.backend} · ${sb.activeContainers} container${sb.activeContainers === 1 ? '' : 's'}`)
        : p.red(`${sb.backend} (${sb.state})`);
    lines.push(`  ${p.dim('Sandbox')} ${stateLabel}`);
  }
  if (board && !model.collaboration) {
    lines.push(board.text);
  }
  if (model.latestRunStatus && !model.activeRun) {
    const labels: Record<string, string> = {
      created: '待执行',
      running: '执行中',
      paused: '已暂停',
      cancelling: '取消中',
      completed: '已完成',
      failed: '已失败',
      cancelled: '已取消',
    };
    lines.push(`  ${p.dim('最近运行')} ${labels[model.latestRunStatus] ?? '—'}`);
  }
  lines.push('');

  const sats = tree.map(({ sat }) => sat);
  const selectedIndex = Math.max(
    0,
    sats.findIndex(({ id }) => id === model.focusedSatelliteId),
  );
  const satHeader = satelliteHeaderLines(sats.length, model.satellites, inner);
  const satReserve = Math.max(3, sats.length + satHeader.length);
  if (model.collaboration && lines.length < height - 2) {
    const collaboration = model.collaboration;
    const rows = [sectionTitle('协作', '', inner, p)];
    if (collaboration.kind === 'remote') {
      rows.push(`  ${p.cyan(terminalText(collaboration.member))} · ${collaboration.role}`);
      rows.push(`  ${p.dim('授权范围')} ${collaboration.scope}`);
      if (collaboration.role === 'lead')
        rows.push(`  ${p.dim('待审批')} ${collaboration.pendingApprovals ?? 0}`);
    } else {
      rows.push(`  ${p.green('在线')} ${terminalText(collaboration.address)}`);
      const { members } = collaboration;
      for (const member of members.slice(0, 3)) rows.push(`  ${terminalText(member.name)} · ${member.role}`);
      if (members.length > 3) rows.push(`  ${p.dim('+' + (members.length - 3) + ' 人')}`);
    }
    if (board) rows.splice(2, 0, board.text);
    lines.push(...rows.slice(0, Math.max(0, height - lines.length - 2)));
    if (lines.length < height - 2) lines.push('');
  }
  const todos = model.todos;
  const doneCount = todos.filter((item) => item.status === 'completed').length;

  if (todos.length > 0 && lines.length < height - satReserve) {
    lines.push(sectionTitle('任务进度', `${doneCount}/${todos.length}`, inner, p));
    const itemBudget = Math.max(0, height - satReserve - 1 - lines.length);
    if (itemBudget > 0) {
      if (todos.length <= itemBudget) {
        for (const item of todos) {
          lines.push(truncateDisplay(formatTodoLine(item, width, p), width));
        }
      } else {
        const showCount = Math.max(0, itemBudget - 1);
        const selectedIndices = todos
          .map((item, index) => ({ index, priority: todoStatusPriority(item.status) }))
          .sort((a, b) => a.priority - b.priority || a.index - b.index)
          .slice(0, showCount)
          .map((entry) => entry.index)
          .sort((a, b) => a - b);
        for (const idx of selectedIndices) {
          lines.push(truncateDisplay(formatTodoLine(todos[idx]!, width, p), width));
        }
        const clipped = todos.length - selectedIndices.length;
        if (clipped > 0) {
          lines.push(`  ${p.dim(`+${clipped} 项...`)}`);
        }
      }
    }
    if (lines.length < height - satReserve) {
      lines.push('');
    }
  }

  if (lines.length < height) {
    const sidebarFocused = model.focusArea === 'sidebar' && sats.length > 0 && lines.length + 1 < height;
    lines.push(sectionTitle('智能体', satHeader[0]!, inner, p, sidebarFocused));
    for (const line of satHeader.slice(1, Math.max(1, height - lines.length))) lines.push(`  ${p.dim(line)}`);
    const now = model.nowMs ?? Date.now();
    const frame = Math.max(0, Math.floor(model.spinnerFrame ?? 0));
    const states = sats.map((sat) => satelliteStatus(sat, model.liveAgents?.[sat.id], frame, p));
    const rootStatus =
      model.activeRun || sats.some((sat, index) => sat.role === 'worker' && states[index]!.running)
        ? 'active'
        : 'idle';
    const rowCount = height - lines.length;
    const start = sidebarFocused ? Math.max(0, selectedIndex - rowCount + 1) : 0;
    for (let index = start; index < Math.min(start + rowCount, tree.length); index++) {
      const { sat, branch } = tree[index]!;
      const isFocusedItem = sidebarFocused && index === selectedIndex;
      const isActiveView = sat.id === viewedMember;
      const isRoot = sat.role === 'main';
      const { glyph, label, running } = states[index]!;
      animated ||= !isRoot && (Boolean(running) || label === 'approval');
      const state = isRoot ? rootStatus : label;
      const baseStatus = Object.hasOwn(satelliteLabels, state)
        ? satelliteLabels[state]!
        : terminalText(state).replace(/\s+/g, ' ');
      const steer =
        model.collaboration?.kind === 'host' && sat.lastSteered && now - sat.lastSteered.at < 300_000
          ? ' @' + truncateDisplay(terminalText(sat.lastSteered.by).replace(/\s+/g, ' '), 10)
          : '';
      const status = truncateDisplay(baseStatus + steer, inner - 8);
      const statusWidth = stringDisplayWidth(status);
      const marked =
        sat.id === model.pendingSatellite ||
        (isFocusedItem && !p.colored) ||
        (model.winpty && isActiveView && tree.length > 1);
      const indent = marked ? '▸' : ' ';
      const prefix = `${indent}${branch ? p.dim(branch.trimEnd()) + ' ' : ''}${isRoot ? p.gold('◎') : glyph} `;
      const contentWidth = width - statusWidth - 2;
      const id = truncateDisplay(
        terminalText(sat.id).replace(/\s+/g, ' '),
        contentWidth - stringDisplayWidth(prefix),
      );
      const styledId = isActiveView
        ? roleText('sidebar.active_foreground', id, p.colored)
        : isFocusedItem
          ? p.whiteBold(id)
          : id;
      const left = `${prefix}${styledId}`;
      const live = model.liveAgents?.[sat.id];
      const liveActivity =
        label === 'tool'
          ? live?.currentTool
          : label === 'thinking' && live?.phase && live.phase !== 'idle'
            ? agentStatus(live, now).replace(/^(?:thinking|streaming)\b\s*(?:·\s*)?/, '')
            : undefined;
      const activity = isRoot
        ? ''
        : terminalText(liveActivity || sat.task || '')
            .replace(/\s+/g, ' ')
            .trim();
      const withActivity =
        activity && stringDisplayWidth(left) + 1 + stringDisplayWidth(activity) <= contentWidth
          ? `${left} ${p.dim(activity)}`
          : left;
      const paintStatus =
        state === 'completed'
          ? p.green
          : state === 'failed' || state === 'interrupted'
            ? p.red
            : state === 'active' || state === 'approval'
              ? p.gold
              : !isRoot && running
                ? p.cyan
                : p.dim;
      const content = fitCell(withActivity, contentWidth);
      const satLine = `${model.winpty ? winptyLabel(content) : content}  ${paintStatus(status)}`;
      targets.push({ row: lines.length + 1, colStart, colEnd, memberId: sat.id });
      lines.push(
        isFocusedItem && p.colored
          ? `\x1b[7m${satLine.replaceAll('\x1b[0m', '\x1b[0;7m')}\x1b[0m`
          : isActiveView && p.colored
            ? tintRow(satLine, 'member')
            : satLine,
      );
    }
  }

  if (board?.target) {
    const index = lines.indexOf(board.text);
    if (index >= 0 && index < height)
      targets.push({ row: index + 1, colStart, colEnd: colStart + board.width - 1, boardUrl: board.target });
  }
  const out: string[] = [];
  for (let i = 0; i < height; i++) {
    out.push(fitCell(lines[i] ?? '', width));
  }
  return {
    lines: out,
    targets,
    animated,
    ...(targets.some((target) => target.memberId !== undefined)
      ? { navigation: { memberIds: sats.map(({ id }) => id), selectedIndex } }
      : {}),
  };
}

function choiceViewport(index: number, count: number, visibleCount: number) {
  return Math.max(0, Math.min(index - Math.floor(visibleCount / 2), count - visibleCount));
}

function choiceHeader(title: string, width: number, index: number, count: number, p: Painter) {
  const arrows = `${index > 0 ? '▲' : ''}${index + 1 < count ? '▼' : ''}`;
  const counter = count ? ` ${index + 1}/${count}${arrows ? ' ' + arrows : ''} ` : '';
  const titleText = truncateDisplay(title, Math.max(0, width - 2 - stringDisplayWidth(counter)));
  const fill = Math.max(0, width - 2 - stringDisplayWidth(titleText + counter));
  return p.cyan(`╭${titleText}${'─'.repeat(fill)}${counter}╮`);
}

function renderPaletteOverlay(
  palette: PaletteState,
  paletteIndex: number,
  leftWidth: number,
  p: Painter,
  maxRows: number,
): string[] {
  const boxWidth = Math.min(leftWidth, Math.max(Math.min(leftWidth, 34), Math.min(74, leftWidth - 2)));
  const innerWidth = Math.max(4, boxWidth - 4);
  const { index: selectedIndex, count } = paletteSelection(palette, paletteIndex);
  const visibleCount = Math.min(7, Math.max(1, maxRows - 2));
  const start = choiceViewport(selectedIndex, count, visibleCount);

  if (palette.kind === 'args') {
    const rawHeader = palette.currentLabel
      ? `─ ${palette.command} · 当前: ${palette.currentLabel} `
      : `─ ${palette.command} `;
    const topBorder = choiceHeader(rawHeader, boxWidth, selectedIndex, count, p);

    const botBorder = p.cyan(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`);

    const rows: string[] = [topBorder];
    const options = palette.options.slice(start, start + visibleCount);
    if (!options.length) {
      const emptyMsg = palette.partial ? `无匹配参数 (${palette.partial})` : '输入参数值...';
      rows.push(`${p.cyan('│')} ${fitCell(p.dim(emptyMsg), innerWidth)} ${p.cyan('│')}`);
    } else {
      const valColWidth = Math.min(20, Math.max(10, ...options.map((opt) => stringDisplayWidth(opt.value))));
      for (let i = 0; i < options.length; i++) {
        const opt = options[i]!;
        const selected = i + start === selectedIndex;
        const valCol = padEndDisplay(truncateDisplay(opt.value, valColWidth), valColWidth);
        const currentTagPlain = opt.current ? '● 当前' : '';
        const currentTagW = stringDisplayWidth(currentTagPlain);
        const leftFixedW = 2 + valColWidth + 1;
        const canShowTag = currentTagW > 0 && innerWidth - leftFixedW - currentTagW - 1 >= 4;
        const summaryBudget = Math.max(4, innerWidth - leftFixedW - (canShowTag ? currentTagW + 1 : 0));
        const summary = truncateDisplay(opt.summary, summaryBudget);
        const leftPart = selected
          ? `${p.brightCyan('▸ ')}${p.whiteBold(valCol)} ${summary}`
          : `  ${p.cyan(valCol)} ${p.dim(summary)}`;
        const leftW = stringDisplayWidth(leftPart);
        const content = canShowTag
          ? `${leftPart}${' '.repeat(Math.max(1, innerWidth - leftW - currentTagW))}${p.green(currentTagPlain)}`
          : leftPart;
        rows.push(`${p.cyan('│')} ${fitCell(content, innerWidth)} ${p.cyan('│')}`);
      }
    }
    rows.push(botBorder);
    return rows;
  }

  const items = palette.items.slice(start, start + visibleCount);
  // Keep distinct commands legible and columns stable while scrolling.
  const commandWidth = Math.min(
    Math.max(1, innerWidth - 3),
    20,
    Math.max(11, ...palette.items.map((item) => stringDisplayWidth(item.command))),
  );
  const topBorder = choiceHeader(`─ Commands (${palette.token}) `, boxWidth, selectedIndex, count, p);

  const botBorder = p.cyan(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`);

  const rows: string[] = [topBorder];
  if (!items.length) {
    rows.push(`${p.cyan('│')} ${fitCell(p.dim('无匹配命令'), innerWidth)} ${p.cyan('│')}`);
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const selected = i + start === selectedIndex;
      const cmdCol = padEndDisplay(truncateDisplay(item.command, commandWidth), commandWidth);
      const badgeVal = item.currentBadge;
      const leftFixedW = 2 + commandWidth + 1;
      let badgePlain = '';
      let canShowBadge = false;
      if (badgeVal) {
        const rawBadge = `[当前: ${badgeVal}]`;
        const maxBadgeW = Math.max(8, Math.floor(innerWidth * 0.4));
        badgePlain =
          stringDisplayWidth(rawBadge) > maxBadgeW
            ? `[当前: ${truncateMiddle(badgeVal, Math.max(3, maxBadgeW - 8))}]`
            : rawBadge;
        const badgeW = stringDisplayWidth(badgePlain);
        canShowBadge = innerWidth - leftFixedW - badgeW - 1 >= 6;
      }
      const badgeW = canShowBadge ? stringDisplayWidth(badgePlain) : 0;
      const summaryBudget = Math.max(4, innerWidth - leftFixedW - (canShowBadge ? badgeW + 1 : 0));
      const summary = truncateDisplay(item.summary, summaryBudget);
      const leftPart = selected
        ? `${p.brightCyan('▸ ')}${p.bold(p.brightCyan(cmdCol))} ${summary}`
        : `  ${p.cyan(cmdCol)} ${p.dim(summary)}`;
      const leftW = stringDisplayWidth(leftPart);
      const content = canShowBadge
        ? `${leftPart}${' '.repeat(Math.max(1, innerWidth - leftW - badgeW))}${p.dim(badgePlain)}`
        : leftPart;
      rows.push(`${p.cyan('│')} ${fitCell(content, innerWidth)} ${p.cyan('│')}`);
    }
  }
  rows.push(botBorder);
  return rows;
}

function formatPickerTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function renderChoiceOverlay(picker: ChoicePicker, leftWidth: number, p: Painter, maxRows: number) {
  if (
    picker.page ||
    picker.title === '执行记录' ||
    picker.title.startsWith('从哪条消息') ||
    picker.title === '确认会话分支'
  ) {
    const w = leftWidth - 4;
    const subtitle = terminalText(picker.subtitle ?? '');
    const rows = picker.page
      ? wrapTextByWidth(subtitle, w).slice(0, Math.max(1, maxRows - 7))
      : [truncateDisplay(subtitle, w)];
    const lines = [
      '  ' + p.gold(truncateDisplay(terminalText(picker.title), w)),
      '',
      ...rows.map((text) => '  ' + p.dim(text)),
      '',
    ];
    const targets: { id: string; row: number; colEnd: number }[] = [];
    const limit = Math.max(1, maxRows - lines.length - 2);
    const start = choiceViewport(picker.selectedIndex, picker.options.length, limit);
    for (const [i, item] of picker.options.slice(start, start + limit).entries()) {
      const active = start + i === picker.selectedIndex;
      const tail = p.dim(
        picker.page
          ? truncateMiddle(terminalText(item.meta ?? ''), Math.floor(w / 2))
          : truncateDisplay(terminalText(item.meta ?? ''), Math.floor(w / 3)),
      );
      const label = truncateDisplay(terminalText(item.label), w - 3 - stringDisplayWidth(tail));
      const line = fitCell(active ? p.gold('▸ ' + label) : '  ' + label, w - stringDisplayWidth(tail)) + tail;
      lines.push('  ' + (active && p.colored ? tintRow(line, 'member') : line));
      targets.push({ row: lines.length, id: item.id, colEnd: leftWidth });
    }
    while (lines.length < maxRows - 1) lines.push('');
    lines.push('  ' + p.dim('↑ ↓ 选择   Enter 查看   Esc 返回'));
    return { lines: lines.slice(0, maxRows), targets };
  }
  const boxWidth = Math.min(leftWidth, Math.max(Math.min(leftWidth, 44), Math.min(82, leftWidth - 2)));
  const innerWidth = boxWidth - 4;
  const { options, selectedIndex, subtitle, details, title } = picker;
  const rows = [choiceHeader(`─ ${terminalText(title)} `, boxWidth, selectedIndex, options.length, p)];
  const row = (text: string) => `${p.cyan('│')} ${fitCell(text, innerWidth)} ${p.cyan('│')}`;
  if (picker.loading && maxRows >= 3) rows.push(row(p.dim('正在加载…')));
  else if (subtitle && maxRows >= 4) rows.push(row(p.dim(terminalText(subtitle))));
  const detailBudget = Math.max(0, maxRows - rows.length - 1 - options.length);
  if (details && detailBudget && innerWidth > 0) {
    const detailLines = details.flatMap((text) => wrapTextByWidth(terminalText(text), innerWidth));
    for (const line of detailLines.slice(0, detailBudget)) rows.push(row(p.dim(line)));
  }
  const visibleCount = Math.min(10, Math.max(1, maxRows - rows.length - 1));
  const start = choiceViewport(selectedIndex, options.length, visibleCount);
  const targets: { id: string; row: number; colEnd: number }[] = [];
  for (const [index, option] of options.slice(start, start + visibleCount).entries()) {
    const selected = index + start === selectedIndex;
    const current = option.current ? '● 当前' : '';
    const currentWidth = stringDisplayWidth(current);
    const meta = truncateDisplay(terminalText(option.meta ?? ''), Math.floor(innerWidth / 2) - currentWidth);
    const right = [meta && p.dim(meta), current && p.green(current)].filter(Boolean).join('  ');
    const rightWidth = stringDisplayWidth(right);
    const labelWidth = innerWidth - 2 - (rightWidth ? rightWidth + 1 : 0);
    const label = truncateDisplay(terminalText(option.label), labelWidth);
    const left = selected ? p.brightCyan('▸ ') + p.whiteBold(label) : '  ' + label;
    rows.push(row(right ? fitCell(left, innerWidth - rightWidth) + right : left));
    targets.push({ id: option.id, row: rows.length, colEnd: boxWidth });
  }
  const botBorder = p.cyan(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`);

  rows.push(botBorder);
  return { lines: rows, targets };
}

function renderSecretOverlay(
  prompt: NonNullable<OrbitalViewModel['secretPrompt']>,
  cols: number,
  p: Painter,
) {
  const width = Math.min(82, cols);
  const inner = width - 4;
  const mask =
    prompt.plain !== undefined
      ? truncateMiddle(terminalText(prompt.plain) + '▏', inner - 2)
      : '•'.repeat(Math.min(prompt.maskLength, inner - 2));
  return [
    choiceHeader(`─ ${terminalText(prompt.label).trim()} `, width, 0, 0, p),
    `${p.cyan('│')} ${fitCell('› ' + mask, inner)} ${p.cyan('│')}`,
    p.cyan(`╰${'─'.repeat(Math.max(0, width - 2))}╯`),
  ];
}

function renderSideQuestionOverlay(
  question: SideQuestion,
  cols: number,
  maxRows: number,
  frame: number,
  p: Painter,
) {
  if (question.page) {
    const inner = Math.max(1, cols - 4);
    const body = wrapTextByWidth(terminalText(question.result ?? question.loadingLabel ?? '加载中…'), inner);
    const maxScroll = Math.max(0, body.length - Math.max(1, maxRows - 3));
    const start = Math.min(question.scroll, maxScroll);
    const title = truncateDisplay(terminalText(question.title), inner);
    const lines = [
      '  ' + p.gold(title),
      '',
      ...body
        .slice(start, start + Math.max(1, maxRows - 3))
        .map(
          (line) =>
            '  ' +
            (line.startsWith('+')
              ? p.green
              : line.startsWith('-')
                ? p.red
                : line.startsWith('@@')
                  ? p.cyan
                  : p.white)(line),
        ),
    ];
    while (lines.length < maxRows - 1) lines.push('');
    lines.push(
      '  ' +
        p.dim(
          (maxScroll ? '↑ ↓ 滚动   ' : '') +
            (question.title.startsWith('工作区改动') ? '← → 文件   ' : '') +
            'Esc 返回',
        ),
    );
    return { lines: lines.slice(0, maxRows), maxScroll };
  }
  const width = Math.min(82, cols);
  const inner = width - 4;
  const border = (left: string, title: string, right: string) => {
    const label = truncateDisplay(title, width - 2);
    return p.cyan(left + label + '─'.repeat(Math.max(0, width - 2 - stringDisplayWidth(label))) + right);
  };
  const visibleCount = Math.max(1, maxRows - 2);
  const prompt = question.question
    ? wrapTextByWidth(terminalText(question.question), inner).map((line) => p.dim(line))
    : [];
  const content =
    question.result === undefined
      ? [
          ...prompt.slice(0, Math.max(0, visibleCount - 1)),
          p.cyan(
            `${THINKING_SPINNER[frame % THINKING_SPINNER.length]} ${question.loadingLabel ?? '正在加载…'}`,
          ),
        ]
      : [...prompt, ...wrapTextByWidth(terminalText(question.result), inner)];
  const maxScroll = Math.max(0, content.length - visibleCount);
  const start = Math.min(question.scroll, maxScroll);
  const scrollIndicator = maxScroll > 0 ? ` ${start > 0 ? '▲' : ''}${start < maxScroll ? '▼' : ''} ` : '';
  const topTitle = `─ ${terminalText(question.title)} `;
  const topTitleTrunc = truncateDisplay(
    topTitle,
    Math.max(0, width - 2 - stringDisplayWidth(scrollIndicator)),
  );
  const topFill = Math.max(0, width - 2 - stringDisplayWidth(topTitleTrunc + scrollIndicator));
  const lines = [
    p.cyan(`╭${topTitleTrunc}${'─'.repeat(topFill)}${scrollIndicator}╮`),
    ...content
      .slice(start, start + visibleCount)
      .map((line) => p.cyan('│') + ' ' + fitCell(line, inner) + ' ' + p.cyan('│')),
    border('╰', '', '╯'),
  ];
  return { lines: lines.slice(0, maxRows), maxScroll };
}

function renderApprovalOverlay(
  pending: PendingApprovalView,
  leftWidth: number,
  p: Painter,
  showDetails = false,
  maxRows = 9,
): string[] {
  const boxWidth = Math.min(leftWidth, Math.max(Math.min(leftWidth, 40), Math.min(76, leftWidth - 2)));
  const innerWidth = Math.max(6, boxWidth - 4);
  const member = pending.memberId ? ` [${terminalText(pending.memberId)}]` : '';
  const titleText = `─ Approval Required${truncateDisplay(member, Math.max(0, innerWidth - 20))} `;
  const topFill = Math.max(0, boxWidth - 2 - stringDisplayWidth(titleText));
  const rows = [p.yellow(`╭${titleText}${'─'.repeat(topFill)}╮`)];

  const [program, workdir, ...args] = pending.resources;
  const configLines = configApprovalLines(pending);
  const resources =
    pending.toolName === 'run_process' && program && workdir
      ? [`程序 ${program}`, `目录 ${workdir}`, ...(args.length ? [`参数 ${JSON.stringify(args)}`] : [])]
      : pending.resources.length
        ? [`目标 ${pending.resources.join(', ')}`]
        : [];
  const detailLines = [
    ...(configLines ?? [`Tool: ${pending.toolName}`, ...resources]),
    ...(showDetails ? [`ID: ${pending.approvalId}  Call: ${pending.toolCallId}`, pending.reason] : []),
  ]
    .filter(Boolean)
    .slice(0, Math.max(0, maxRows - 3))
    .map((line) => terminalText(line).replace(/\n/g, ' '));
  detailLines.push(`${p.bold('[y]')} 批准 / ${p.bold('[n]')} 拒绝 / ${p.bold('[d]')} 暂缓`);
  for (const line of detailLines) rows.push(`${p.yellow('│')} ${fitCell(line, innerWidth)} ${p.yellow('│')}`);
  rows.push(p.yellow(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`));
  return rows;
}

const parsedMarkdown = new WeakMap<OrbitalEntry, ReturnType<typeof parseMarkdown>>();
function parseEntryMarkdown(entry: OrbitalEntry, text: string) {
  let parsed = parsedMarkdown.get(entry);
  if (!parsed) {
    parsed = parseMarkdown(text);
    parsedMarkdown.set(entry, parsed);
  }
  return parsed;
}
const entryLinkIds = new WeakMap<OrbitalEntry, string>();
let nextEntryLinkId = 0;

function entryLinkId(entry: OrbitalEntry): string {
  let id = entryLinkIds.get(entry);
  if (id === undefined) {
    id = `entry-${++nextEntryLinkId}`;
    entryLinkIds.set(entry, id);
  }
  return id;
}

type ToolSummaryStyle = 'cyan' | 'light' | 'dim' | 'green';

function formatToolSummaryLines(plain: string, maxWidth: number, p: Painter, soft: Set<number>): string[] {
  const normalized = plain.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  if (!p.colored) return wrapTextByWidth(normalized, maxWidth, soft);

  const paintRun = (style: ToolSummaryStyle, text: string) => p[style](text);

  const tokenizeParagraph = (paragraph: string): { text: string; style: ToolSummaryStyle }[] => {
    const runs: { text: string; style: ToolSummaryStyle }[] = [];
    let body = paragraph;
    const lead = body[0];
    if (lead === '✓' || lead === '›' || lead === '⊕' || lead === '◎' || lead === '•') {
      runs.push({ text: lead, style: lead === '✓' ? 'green' : lead === '•' ? 'dim' : 'cyan' });
      body = body.slice(1);
    }
    const action = body.match(/^ (读取|更新|写入|运行) (?!\d+ (?:个文件|条命令))/);
    if (action) {
      runs.push({ text: action[0], style: 'light' });
      runs.push({ text: body.slice(action[0].length), style: action[1] === '运行' ? 'dim' : 'cyan' });
      return runs;
    }

    const tokenRegex = /·|（[^）]*）|\([^)]*\)/g;
    let cursor = 0;
    for (const match of body.matchAll(tokenRegex)) {
      const idx = match.index ?? 0;
      if (idx > cursor) runs.push({ text: body.slice(cursor, idx), style: 'light' });
      const token = match[0];
      if (token === '·') {
        runs.push({ text: token, style: 'dim' });
      } else {
        const open = token[0]!;
        const close = token[token.length - 1]!;
        const inner = token.slice(1, -1);
        runs.push({ text: open, style: 'dim' });
        for (const part of inner.split(/(,\s*|\s+等$)/)) {
          if (!part) continue;
          runs.push({
            text: part,
            style: part.startsWith(',') || part.endsWith('等') ? 'dim' : 'cyan',
          });
        }
        runs.push({ text: close, style: 'dim' });
      }
      cursor = idx + token.length;
    }
    if (cursor < body.length) runs.push({ text: body.slice(cursor), style: 'light' });
    return runs;
  };

  const out: string[] = [];
  for (const paragraph of normalized.split('\n')) {
    if (!paragraph.length) {
      out.push('');
      continue;
    }
    const paraSoft = new Set<number>();
    const wrapped = wrapTextByWidth(paragraph, maxWidth, paraSoft);
    for (const rel of paraSoft) soft.add(out.length + rel);

    const runs = tokenizeParagraph(paragraph);
    let runIndex = 0;
    let runOffset = 0;
    for (const line of wrapped) {
      let remaining = line.length;
      let styled = '';
      while (remaining > 0 && runIndex < runs.length) {
        const run = runs[runIndex]!;
        const avail = run.text.length - runOffset;
        const take = Math.min(remaining, avail);
        if (take > 0) styled += paintRun(run.style, run.text.slice(runOffset, runOffset + take));
        remaining -= take;
        runOffset += take;
        if (runOffset >= run.text.length) {
          runIndex++;
          runOffset = 0;
        }
      }
      out.push(styled);
    }
  }
  return out;
}

const thinkingPreviewRows = 5;
const thinkingLayouts = new WeakMap<
  OrbitalEntry,
  { width: number; expanded: boolean; body: string[]; soft: number[]; fold?: string }
>();

function thinkingLayout(entry: OrbitalEntry, width: number, expanded: boolean) {
  const cached = thinkingLayouts.get(entry);
  if (cached?.width === width && cached.expanded === expanded) return cached;

  let text = terminalText(entry.text);
  let clipped = false;
  if (entry.streaming && !expanded) {
    // Keep one overflow row. Also bound a single newline-free paragraph, allowing room
    // for multi-unit graphemes. Expansion always uses the original text.
    let end = text.length;
    for (let row = 0; row <= thinkingPreviewRows && end > 0; row++) {
      end = text.lastIndexOf('\n', end - 1);
      if (end < 0) break;
      if (row === thinkingPreviewRows) {
        text = text.slice(end + 1);
        clipped = true;
      }
    }
    const budget = (thinkingPreviewRows + 1) * width * 4;
    const cut = Math.floor((text.length - budget) / width) * width;
    if (cut > 0) {
      const segment = segmentGraphemes(text).containing(cut)!;
      text = text.slice(segment.index);
      clipped ||= segment.index > 0;
    }
  }

  const wraps = new Set<number>();
  const lines = wrapTextByWidth(text, width, wraps);
  const collapsed = !expanded && (clipped || lines.length > thinkingPreviewRows);
  const visible = thinkingPreviewRows - 1;
  const start = collapsed && entry.streaming ? Math.max(0, lines.length - visible) : 0;
  const body = collapsed ? lines.slice(start, start + visible) : lines;
  const soft = [...wraps]
    .filter((row) => row >= start && row < start + body.length)
    .map((row) => row - start + (collapsed && entry.streaming ? 2 : 1));
  const fold = clipped ? '较早内容' : `+${lines.length - body.length} 行`;
  const layout = { width, expanded, body, soft, ...(collapsed ? { fold } : {}) };
  thinkingLayouts.set(entry, layout);
  return layout;
}

const userPrefix = '┃ 你 ';
const userIndent = stringDisplayWidth(userPrefix);
const userContinuation = '┃' + ' '.repeat(userIndent - 1);

function toolRow(text: string, entry: OrbitalEntry, width: number, p: Painter) {
  const { durationMs, patchStats } = entry;
  const timing =
    durationMs === undefined
      ? ''
      : p.dim(
          durationMs < 1000
            ? durationMs + 'ms'
            : durationMs < 60_000
              ? (durationMs / 1000).toFixed(1) + 's'
              : formatDuration(durationMs),
        );
  const counts = patchStats ? p.green('+' + patchStats.added) + ' ' + p.red('−' + patchStats.removed) : '';
  const room = width - stringDisplayWidth(text) - 1;
  const both = counts && timing ? counts + '  ' + timing : counts || timing;
  const meta = stringDisplayWidth(both) + 2 <= room ? both : counts;
  const gap = room - stringDisplayWidth(meta);
  return meta && gap >= 2 ? text + ' '.repeat(gap) + meta : text;
}

function formatEntryLines(
  entry: OrbitalEntry,
  leftWidth: number,
  p: Painter,
  soft: Set<number>,
  showDetails = false,
  spinnerFrame = 0,
  namespace?: string,
  positions?: MarkdownRowPosition[],
): string[] {
  if (entry.kind === 'thinking') {
    const layout = thinkingLayout(entry, Math.max(4, leftWidth - 2), showDetails);
    for (const row of layout.soft) soft.add(row);
    const header = entry.streaming
      ? `${THINKING_SPINNER[Math.max(0, Math.floor(spinnerFrame)) % THINKING_SPINNER.length]} Thinking…`
      : '✦ Thinking';
    const body = layout.body.map((line) => `${p.dim('│ ')}${p.thinkingItalic(line)}`);
    if (layout.fold) {
      const fold = p.dim(`│ … ${layout.fold}`);
      if (entry.streaming) body.unshift(fold);
      else body.push(fold);
    }
    return [p.magenta(header), ...body];
  }
  const plain = terminalText(entry.text);
  const out: string[] = [];

  switch (entry.kind) {
    case 'user': {
      const text = namespace ? linkifyTerminalUrls(plain, namespace) : plain;
      const wrapped = wrapTextByWidth(text, Math.max(4, leftWidth - userIndent), soft);
      return wrapped.map(
        (line, index) =>
          roleText('timeline.user_accent', index ? userContinuation : userPrefix, p.colored) + line,
      );
    }
    case 'assistant': {
      const markdownWraps = new Set<number>();
      const lines = [
        roleText('timeline.assistant', '✦ Saturn', p.colored),
        ...renderParsedMarkdown(
          parseEntryMarkdown(entry, plain),
          Math.max(4, leftWidth - 2),
          p.colored,
          markdownWraps,
          namespace,
          positions,
          roleCode('timeline.code'),
        ).map((line) => `  ${line}`),
      ];
      for (const index of markdownWraps) soft.add(index + 1);
      return lines;
    }
    case 'planner': {
      const text = plain.startsWith('[Planner]') ? plain : `[Planner] ${plain}`;
      const wrapped = wrapTextByWidth(text, Math.max(4, leftWidth - 2), soft);
      for (let i = 0; i < wrapped.length; i++) {
        const line = wrapped[i]!;
        if (i === 0 && line.startsWith('[Planner]')) {
          out.push(`${p.magenta('[Planner]')}${line.slice('[Planner]'.length)}`);
        } else {
          out.push(line);
        }
      }
      return out;
    }
    case 'team': {
      let header = entry.header ? terminalText(entry.header) : undefined;
      let body = plain;
      if (!header) {
        const arrowMatch = body.match(/^(?:\[Team\]\s*)?([^\n·]+→[^\n·]+?)\s*·\s*([\s\S]*)$/);
        if (arrowMatch) {
          header = arrowMatch[1]!.trim();
          body = arrowMatch[2]!;
        } else if (body.startsWith('[Team]')) {
          const firstNl = body.indexOf('\n');
          if (firstNl >= 0) {
            header = body.slice('[Team]'.length, firstNl).trim();
            body = body.slice(firstNl + 1);
          } else {
            body = body.slice('[Team]'.length).trim();
          }
        }
      }
      const markdownWraps = new Set<number>();
      const heading = header ? p.cyan(`◎ Team · ${header}`) : p.cyan('◎ Team');
      const renderedBody = body.trim()
        ? renderParsedMarkdown(
            parseEntryMarkdown(entry, body),
            Math.max(4, leftWidth - 2),
            p.colored,
            markdownWraps,
            namespace,
            positions,
          ).map((line) => `  ${line}`)
        : [];
      const lines = [heading, ...renderedBody];
      for (const index of markdownWraps) soft.add(index + 1);
      return lines;
    }
    case 'ledger':
    case 'skill':
    case 'web': {
      const status = plain.replace(/\s+/g, ' ').trim();
      const width = Math.max(1, leftWidth - 2);
      const line = stringDisplayWidth(status) <= width ? status : truncateDisplay(status, width - 1) + '…';
      const paint =
        entry.kind === 'ledger'
          ? p.cyan
          : entry.kind === 'skill'
            ? p.gold
            : entry.tone === 'error'
              ? p.red
              : entry.tone === 'muted'
                ? p.dim
                : p.green;
      return [paint('│ ' + line)];
    }
    case 'tool': {
      if (!entry.tone && /^[✓›•⊕◎]/.test(plain)) {
        return formatToolSummaryLines(plain, Math.max(4, leftWidth - 2), p, soft);
      }
      const wrapped = wrapTextByWidth(plain, Math.max(4, leftWidth - 2), soft);
      for (let i = 0; i < wrapped.length; i++) {
        const line = wrapped[i]!;
        if (entry.tone === 'error') {
          out.push(p.red(line));
        } else if (entry.tone === 'warn') {
          out.push(i === 0 ? p.yellow(line) : p.dim(line));
        } else {
          const tagMatch = line.match(/^(\[Tool[^\]]*\])(.*)$/);
          if (i === 0 && tagMatch) {
            out.push(`${p.yellow(tagMatch[1]!)}${tagMatch[2]!}`);
          } else {
            out.push(p.dim(line));
          }
        }
      }
      return out;
    }
    case 'approval': {
      const wrapped = wrapTextByWidth(plain, Math.max(4, leftWidth - 2), soft);
      for (const line of wrapped) {
        out.push(p.yellow(line));
      }
      return out;
    }
    case 'error': {
      const wrapped = wrapTextByWidth(plain, Math.max(4, leftWidth - 2), soft);
      for (const line of wrapped) {
        out.push(p.red(line));
      }
      return out;
    }
    case 'system': {
      const text = namespace ? linkifyTerminalUrls(plain, namespace) : plain;
      const wrapped = wrapTextByWidth(text, Math.max(4, leftWidth - 2), soft);
      for (const line of wrapped) {
        const tagMatch = line.match(/^(\[[A-Za-z]+\])(.*)$/);
        if (tagMatch) {
          out.push(`${p.cyan(tagMatch[1]!)}${tagMatch[2]!}`);
        } else {
          out.push(p.dim(line));
        }
      }
      return out;
    }
  }
}

function renderLandingPane(model: OrbitalViewModel, leftWidth: number, height: number, p: Painter): string[] {
  if (height <= 0) return [];
  const logo =
    leftWidth < 70
      ? renderCompactSaturnLogo(p.colored, Boolean(model.theme))
      : renderSaturnLogo(
          model.welcomeFrame ?? model.spinnerFrame ?? 0,
          p.colored,
          model.theme,
          model.winpty,
          model.logoDotAspect,
          Boolean(model.theme),
        );
  // Both logo variants already pad every row to the same width.
  const logoWidth = stringDisplayWidth(logo[0]!);
  const space = Math.max(0, leftWidth - logoWidth);
  const left = ' '.repeat(Math.floor(space / 2));
  const right = ' '.repeat(Math.ceil(space / 2));
  const centeredBlock = logo.map((line) =>
    logoWidth > leftWidth ? truncateDisplay(line, leftWidth) : left + line + right,
  );
  if (model.warning) {
    const warning = truncateDisplay(p.yellow(`⚠ ${model.warning}`), leftWidth);
    const warnPad = Math.max(0, Math.floor((leftWidth - stringDisplayWidth(warning)) / 2));
    centeredBlock.push(fitCell(`${' '.repeat(warnPad)}${warning}`, leftWidth));
  }

  const topPad = Math.max(0, Math.floor((height - centeredBlock.length) / 2));
  const out = Array<string>(height).fill(' '.repeat(leftWidth));
  for (let i = 0; i < centeredBlock.length && topPad + i < height; i++) out[topPad + i] = centeredBlock[i]!;
  return out;
}

function cleanDraftText(text: string): string {
  return stripAnsi(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

function terminalText(text: string): string {
  return composerDisplayText(cleanDraftText(text));
}

type FeedRow = FeedAnchor & {
  readonly text: string;
  readonly selection: SelectionRow;
  readonly cells?: MarkdownRowPosition['cells'];
  fitted?: string;
};

interface FeedBlock {
  readonly entries: { entry: OrbitalEntry; index: number; part: number }[];
  readonly separated: boolean;
  animated: boolean;
  generation: number;
  frame: number;
  rows?: FeedRow[] | undefined;
}

const wrappedFeedEntries = new WeakMap<
  OrbitalEntry,
  {
    columns: number;
    colored: boolean;
    details: boolean;
    hyperlinks: boolean;
    frame: number;
    lines: string[];
    soft: ReadonlySet<number>;
    positions?: MarkdownRowPosition[] | undefined;
  }
>();

const feedBlockSize = 16;
const feedReflowBudgetMs = 4;

class FeedLayout {
  readonly blocks: FeedBlock[] = [];
  dirtyFrom = 0;
  private frame = 0;
  private width = 0;
  private painter = createTerminalPainter(false);
  private hyperlinks = false;
  private details = false;
  private generation = 0;
  private nextBlock = 0;
  private reflowChanged = false;
  private pending?: ReturnType<typeof setImmediate> | undefined;

  constructor(private readonly requestRender?: () => void) {}

  invalidate(index: number) {
    this.dirtyFrom = Math.min(this.dirtyFrom, index);
    this.cancelReflow();
  }

  cancelReflow() {
    if (this.pending) clearImmediate(this.pending);
    this.pending = undefined;
  }

  update(model: OrbitalViewModel, width: number, painter: Painter) {
    if (this.details !== Boolean(model.showDetails)) this.invalidate(0);
    if (
      this.width !== width ||
      this.painter.colored !== painter.colored ||
      this.hyperlinks !== Boolean(model.hyperlinks) ||
      this.details !== Boolean(model.showDetails)
    ) {
      this.cancelReflow();
      this.generation++;
      this.nextBlock = 0;
      this.reflowChanged = false;
    }
    this.width = width;
    this.painter = painter;
    this.hyperlinks = Boolean(model.hyperlinks);
    this.details = Boolean(model.showDetails);
    this.frame = Math.max(0, Math.floor(model.spinnerFrame ?? 0));
    if (Number.isFinite(this.dirtyFrom)) updateFeedEntries(model, this);
    if (!this.requestRender) for (const block of this.blocks) this.ensure(block);
  }

  truncate(index: number) {
    let block = this.blocks.length;
    while (block > 0 && this.blocks[block - 1]!.entries.at(-1)!.index >= index) block--;
    if (block < this.blocks.length) index = this.blocks[block]!.entries[0]!.index;
    this.blocks.length = block;
    this.nextBlock = Math.min(this.nextBlock, block);
    return index;
  }

  append(entry: OrbitalEntry, index: number) {
    let block = this.blocks.at(-1);
    const previous = block?.entries.at(-1);
    if (!block || (previous?.index !== index && block.entries.length >= feedBlockSize)) {
      block = {
        entries: [],
        separated: Boolean(previous),
        generation: -1,
        frame: -1,
        animated: false,
      };
      this.blocks.push(block);
    }
    block.entries.push({ entry, index, part: previous?.index === index ? previous.part + 1 : 0 });
    block.animated ||= entry.kind === 'thinking' && Boolean(entry.streaming);
    block.generation = -1;
    this.nextBlock = Math.min(this.nextBlock, this.blocks.length - 1);
  }

  ensure(block: FeedBlock) {
    if (block.generation === this.generation && (!block.animated || block.frame === this.frame))
      return block.rows!;
    const rows: FeedRow[] = [];
    const columns = this.width;
    for (const { entry, index, part } of block.entries) {
      if (part === 0 && (block.separated || rows.length))
        rows.push({
          entry: index,
          part,
          line: -1,
          text: '',
          selection: { text: '', indent: 0, soft: false, columns },
        });
      const { lines, soft, positions } = this.formatEntry(entry);
      let logicalLine = -1;
      let offset = 0;
      for (const [line, text] of lines.entries()) {
        const isContinuation = soft.has(line);
        if (!isContinuation) {
          logicalLine++;
          offset = 0;
        }
        const indent =
          entry.kind === 'user'
            ? userIndent
            : (entry.kind === 'assistant' || entry.kind === 'team' || entry.kind === 'thinking') && line > 0
              ? 2
              : 0;
        // The user label contains a double-cell CJK character.
        const plain = stripAnsi(text).slice(entry.kind === 'user' && !line ? userPrefix.length : indent);
        const position = positions?.[line - 1];
        rows.push({
          entry: index,
          part,
          line,
          logicalLine: position ? position.line + 1 : logicalLine,
          offset: position?.offset ?? offset,
          ...(position?.cells ? { cells: position.cells } : {}),
          // Timing and patch counts belong to the display, not the copyable payload.
          text:
            !this.details &&
            !line &&
            lines.length === 1 &&
            (entry.patchStats || entry.durationMs !== undefined)
              ? toolRow(text, entry, columns, this.painter)
              : text,
          selection: { text: plain, indent, soft: isContinuation, columns },
        });
        offset += plain.length;
      }
    }
    block.rows = rows;
    block.generation = this.generation;
    block.frame = this.frame;
    return rows;
  }

  private formatEntry(entry: OrbitalEntry) {
    const frame = entry.kind === 'thinking' && entry.streaming ? this.frame : 0;
    const { width: columns, painter, details, hyperlinks } = this;
    const cached = wrappedFeedEntries.get(entry);
    if (
      cached?.columns === columns &&
      cached.colored === painter.colored &&
      cached.details === details &&
      cached.hyperlinks === hyperlinks &&
      cached.frame === frame
    )
      return cached;
    const soft = new Set<number>();
    const positions =
      entry.kind === 'assistant' || entry.kind === 'team' ? ([] as MarkdownRowPosition[]) : undefined;
    const lines = formatEntryLines(
      entry,
      columns,
      painter,
      soft,
      details,
      frame,
      hyperlinks ? entryLinkId(entry) : undefined,
      positions,
    );
    const formatted = {
      columns,
      colored: painter.colored,
      details,
      hyperlinks,
      frame,
      lines,
      soft,
      positions,
    };
    wrappedFeedEntries.set(entry, formatted);
    return formatted;
  }

  reflow() {
    const requestRender = this.requestRender;
    if (!requestRender || this.pending || this.nextBlock >= this.blocks.length) return;
    this.pending = setImmediate(() => {
      this.pending = undefined;
      if (Number.isFinite(this.dirtyFrom)) return;
      const until = performance.now() + feedReflowBudgetMs;
      do {
        const block = this.blocks[this.nextBlock++]!;
        const oldCount = block.rows?.length ?? block.entries.length * 2;
        const newCount = this.ensure(block).length;
        this.reflowChanged ||= newCount !== oldCount;
      } while (this.nextBlock < this.blocks.length && performance.now() < until);
      if (this.nextBlock < this.blocks.length) this.reflow();
      else if (this.reflowChanged) {
        this.reflowChanged = false;
        requestRender();
      }
    });
  }
}

function updateFeedEntries(model: OrbitalViewModel, layout: FeedLayout) {
  let start = Math.min(layout.dirtyFrom, model.entries.length);
  // A tail edit can change the preceding collapsed activity group, even across invisible entries.
  while (start > 0 && !model.showDetails) {
    const previous = model.entries[start - 1]!;
    if (!previous.activity && previous.text) break;
    start--;
  }
  start = layout.truncate(start);
  const counts = new Map<ToolActivity, number>();
  const readFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  const commandLabels: string[] = [];
  const processLabels: string[] = [];
  const mcpCalls = new Map<string, Map<string, number>>();
  const teamControls: string[] = [];
  const namedOtherTools = new Map<string, number>();
  const teamReporters: string[] = [];
  let activityStart = 0;
  let hasActivity = false;
  let readMs: number | undefined = 0;
  let write: OrbitalEntry | undefined;
  let command: OrbitalEntry | undefined;
  const append = (entry: OrbitalEntry, index: number) => layout.append(entry, index);
  function flushActivities() {
    if (!hasActivity) return;
    const listCount = counts.get('list_dir') ?? 0;
    const readCount = counts.get('read_file') ?? 0;
    const searchCount =
      (counts.get('search_files') ?? 0) + (counts.get('grep') ?? 0) + (counts.get('glob') ?? 0);
    const cmdOk = counts.get('command') ?? 0;
    const cmdFailed = counts.get('command_failed') ?? 0;
    const cmdTotal = cmdOk + cmdFailed;
    const editCount = counts.get('edit_file') ?? 0;
    const writeOnlyCount = counts.get('write_file') ?? 0;
    const writeCount = editCount + writeOnlyCount;
    const otherCount = counts.get('tool_other') ?? 0;
    const todoCount = counts.get('todo') ?? 0;
    const teamPlanCount = counts.get('team_plan') ?? 0;
    let emitted = false;

    // Tier 1 (略): merge read-only exploration into one compact line
    const exploreParts: string[] = [];
    if (listCount === 0 && searchCount === 0 && readFiles.size > 0 && readFiles.size <= 2 && readCount <= 2) {
      exploreParts.push(`读取 ${[...readFiles].join(', ')}`);
    } else {
      if (listCount > 0) exploreParts.push(`查看了 ${listCount} 个目录`);
      if (readCount > 0) exploreParts.push(`读取了 ${readCount} 个文件`);
      if (searchCount > 0) exploreParts.push(`搜索了 ${searchCount} 次`);
    }
    if (exploreParts.length > 0) {
      append(
        {
          kind: 'tool',
          text: `✓ ${exploreParts.join(' · ')}`,
          ...(readMs !== undefined ? { durationMs: readMs } : {}),
        },
        activityStart,
      );
      emitted = true;
    }

    // Tier 2 (详): high-value mutations, commands, processes, MCP, team, named plugin tools
    if (mcpCalls.size > 0) {
      for (const [server, tools] of mcpCalls) {
        const items = [...tools.entries()].map(([tool, count]) => (count > 1 ? `${tool} ×${count}` : tool));
        const preview = items.length <= 3 ? items.join(', ') : `${items.slice(0, 3).join(', ')} 等`;
        append({ kind: 'tool', text: `⊕ MCP · ${server}: ${preview}` }, activityStart);
        emitted = true;
      }
    }

    if (writeCount > 0) {
      const metrics =
        writeCount === 1
          ? {
              ...(write?.patchStats ? { patchStats: write.patchStats } : {}),
              ...(write?.durationMs !== undefined ? { durationMs: write.durationMs } : {}),
            }
          : {};
      if (modifiedFiles.size === 1 && editCount === 0 && writeOnlyCount > 0) {
        append({ kind: 'tool', text: `✓ 写入 ${[...modifiedFiles][0]}`, ...metrics }, activityStart);
      } else if (modifiedFiles.size > 0) {
        const names = [...modifiedFiles];
        const text =
          names.length <= 3
            ? `✓ 更新 ${names.join(', ')}`
            : `✓ 更新 ${names.length} 个文件（${names.slice(0, 3).join(', ')} 等）`;
        append({ kind: 'tool', text, ...metrics }, activityStart);
      } else {
        append({ kind: 'tool', text: `✓ 更新 ${writeCount} 个文件`, ...metrics }, activityStart);
      }
      emitted = true;
    }

    if (cmdTotal > 0) {
      const uniqueCmds = [...new Set(commandLabels)];
      let text: string;
      if (uniqueCmds.length > 0 && uniqueCmds.length <= 2 && cmdTotal <= 2) {
        text = `运行 ${uniqueCmds.join(', ')}${cmdFailed > 0 ? ` · ${cmdFailed} 非零` : ''}`;
      } else if (uniqueCmds.length > 0) {
        const preview = uniqueCmds.slice(0, 2).join(', ');
        text = `运行 ${cmdTotal} 条命令（${preview} 等）${cmdFailed > 0 ? ` · ${cmdFailed} 非零` : ''}`;
      } else {
        text = cmdFailed > 0 ? `运行 ${cmdTotal} 条命令（${cmdFailed} 非零）` : `运行 ${cmdTotal} 条命令`;
      }
      append(
        {
          kind: 'tool',
          text: (cmdFailed ? '› ' : '✓ ') + text,
          ...(cmdFailed ? { tone: 'warn' as const } : {}),
          ...(cmdTotal === 1 && command?.durationMs !== undefined ? { durationMs: command.durationMs } : {}),
        },
        activityStart,
      );
      emitted = true;
    }

    if (processLabels.length > 0) {
      const unique = [...new Set(processLabels)];
      const preview = unique.length <= 3 ? unique.join(', ') : `${unique.slice(0, 3).join(', ')} 等`;
      append({ kind: 'tool', text: `› 进程 · ${preview}` }, activityStart);
      emitted = true;
    }

    if (namedOtherTools.size > 0) {
      const items = [...namedOtherTools.entries()].map(([name, count]) =>
        count > 1 ? `${name} ×${count}` : name,
      );
      const preview = items.length <= 3 ? items.join(', ') : `${items.slice(0, 3).join(', ')} 等`;
      append({ kind: 'tool', text: `› ${preview}` }, activityStart);
      emitted = true;
    } else if (otherCount > 0) {
      append({ kind: 'tool', text: `› 工具调用 ${otherCount} 次` }, activityStart);
      emitted = true;
    }

    if (teamControls.length > 0) {
      const unique = [...new Set(teamControls)];
      const preview = unique.length <= 3 ? unique.join(' · ') : `${unique.slice(0, 3).join(' · ')} 等`;
      append({ kind: 'tool', text: `◎ 调度 · ${preview}` }, activityStart);
      emitted = true;
    }

    if (teamReporters.length > 0) {
      const uniqueMembers = [...new Set(teamReporters)];
      const names =
        uniqueMembers.length <= 4 ? uniqueMembers.join(' · ') : `${uniqueMembers.slice(0, 4).join(' · ')} 等`;
      append(
        {
          kind: 'system',
          text: `◎ 团队 · 已收到 ${teamReporters.length} 份卫星汇报（${names}）`,
        },
        activityStart,
      );
      emitted = true;
    } else if (teamPlanCount > 0) {
      append({ kind: 'system', text: '◎ 团队 · 已启动卫星团队协作' }, activityStart);
      emitted = true;
    }

    if (!emitted && todoCount > 0) {
      append({ kind: 'tool', text: `• 已更新待办 ${todoCount} 次` }, activityStart);
    }

    counts.clear();
    readMs = 0;
    write = command = undefined;
    readFiles.clear();
    modifiedFiles.clear();
    commandLabels.length = 0;
    processLabels.length = 0;
    mcpCalls.clear();
    teamControls.length = 0;
    namedOtherTools.clear();
    teamReporters.length = 0;
    hasActivity = false;
  }
  for (let index = start; index < model.entries.length; index++) {
    const entry = model.entries[index]!;
    if (!model.showDetails && entry.activity) {
      if (!hasActivity) activityStart = index;
      hasActivity = true;
      counts.set(entry.activity, (counts.get(entry.activity) ?? 0) + 1);
      switch (entry.activity) {
        case 'read_file':
        case 'list_dir':
        case 'search_files':
        case 'glob':
        case 'grep':
          readMs =
            readMs !== undefined && entry.durationMs !== undefined ? readMs + entry.durationMs : undefined;
          break;
        case 'write_file':
        case 'edit_file':
          write = entry;
          break;
        case 'command':
        case 'command_failed':
          command = entry;
          break;
      }
      if (entry.activity === 'read_file' && entry.activityLabel) {
        readFiles.add(entry.activityLabel);
      } else if ((entry.activity === 'write_file' || entry.activity === 'edit_file') && entry.activityLabel) {
        modifiedFiles.add(entry.activityLabel);
      } else if (
        (entry.activity === 'command' || entry.activity === 'command_failed') &&
        entry.activityLabel
      ) {
        commandLabels.push(entry.activityLabel);
      } else if (entry.activity === 'process' && entry.activityLabel) {
        processLabels.push(entry.activityLabel);
      } else if (entry.activity === 'mcp' && entry.activityLabel) {
        const sep = entry.activityLabel.indexOf(': ');
        const server = sep > 0 ? entry.activityLabel.slice(0, sep) : 'mcp';
        const tool = sep > 0 ? entry.activityLabel.slice(sep + 2) : entry.activityLabel;
        const tools = mcpCalls.get(server) ?? new Map<string, number>();
        tools.set(tool, (tools.get(tool) ?? 0) + 1);
        mcpCalls.set(server, tools);
      } else if (entry.activity === 'team_control' && entry.activityLabel) {
        teamControls.push(entry.activityLabel);
      } else if (entry.activity === 'tool_other' && entry.activityLabel) {
        namedOtherTools.set(entry.activityLabel, (namedOtherTools.get(entry.activityLabel) ?? 0) + 1);
      } else if (entry.activity === 'team_report') {
        teamReporters.push(entry.activityLabel || 'satellite');
      }
      continue;
    }
    if (model.compactView && !model.showDetails && entry.kind === 'thinking' && !entry.streaming) {
      flushActivities();
      append({ kind: 'system', text: '✦ Thinking · 已收起', tone: 'muted' }, index);
      continue;
    }
    const text = model.showDetails ? (entry.detail ?? entry.text) : entry.text;
    if (!text) continue;
    flushActivities();
    const kind =
      model.showDetails &&
      entry.detail &&
      (entry.kind === 'ledger' || entry.kind === 'skill' || entry.kind === 'web')
        ? 'tool'
        : entry.kind;
    append(text === entry.text && kind === entry.kind ? entry : { ...entry, kind, text }, index);
  }
  flushActivities();
  layout.dirtyFrom = Infinity;
}

class FeedRows {
  private readonly blocks: { rows: FeedRow[] | undefined; end: number }[] = [];
  readonly length: number;

  constructor(blocks: readonly FeedBlock[]) {
    let end = 0;
    for (const { rows, entries } of blocks) {
      // Stale rows provide a scroll estimate until that block is reflowed. They never enter the viewport.
      end += rows?.length ?? entries.length * 2;
      this.blocks.push({ rows, end });
    }
    this.length = end;
  }

  start(block: number) {
    return this.blocks[block - 1]?.end ?? 0;
  }

  locate(index: number) {
    let left = 0;
    let right = this.blocks.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (this.blocks[middle]!.end > index) right = middle;
      else left = middle + 1;
    }
    return { block: left, index: index - this.start(left) };
  }

  at(index: number) {
    if (index < 0 || index >= this.length) return undefined;
    const location = this.locate(index);
    return this.blocks[location.block]?.rows?.[location.index];
  }

  blockRows(block: number) {
    return this.blocks[block]?.rows;
  }

  selection(
    start: number,
    end: number,
    columns: number,
    badgeRow = -1,
    badgeColumns = 0,
    completeBlock?: (block: number) => readonly FeedRow[],
  ) {
    const rows: SelectionRow[] = [];
    if (start >= end) return rows;
    const location = this.locate(start);
    for (let block = location.block; block < this.blocks.length && start < end; block++) {
      const current = this.blocks[block]!;
      const blockStart = this.start(block);
      // Selection endpoints are always laid out. An explicit copy can span unseen blocks in between.
      if (!current.rows && completeBlock && blockStart === start && current.end <= end) {
        for (const row of completeBlock(block)) rows.push(row.selection);
        start = current.end;
        continue;
      }
      for (; start < end && start < current.end; start++) {
        const row = current.rows?.[start - blockStart]?.selection ?? {
          text: '',
          indent: 0,
          soft: false,
          columns,
        };
        rows.push(start === badgeRow ? { ...row, columns: badgeColumns } : row);
      }
    }
    return rows;
  }
}

function feedBlockAt(blocks: readonly FeedBlock[], entry: number) {
  let left = 0;
  let right = blocks.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (blocks[middle]!.entries.at(-1)!.index >= entry) right = middle;
    else left = middle + 1;
  }
  return left;
}

function feedRowAt(rows: readonly FeedRow[], anchor: FeedAnchor) {
  let found = -1;
  for (const [index, row] of rows.entries()) {
    if (row.entry < anchor.entry || (row.entry === anchor.entry && (row.part ?? 0) < (anchor.part ?? 0)))
      continue;
    if (row.entry > anchor.entry || (row.part ?? 0) > (anchor.part ?? 0)) return found < 0 ? index : found;
    if (anchor.logicalLine === undefined || row.logicalLine === undefined) {
      if (row.line >= anchor.line) return index;
    } else if (row.logicalLine === anchor.logicalLine) {
      const target = anchor.offset ?? 0;
      if (anchor.tableCell !== undefined) {
        const cell = row.cells?.find(({ cell }) => cell === anchor.tableCell);
        if (cell && cell.offset <= target && target < cell.offset + cell.end - cell.start) return index;
        if (found < 0 || (cell && cell.offset <= target)) found = index;
      } else {
        if ((row.offset ?? 0) > target) return found < 0 ? index : found;
        found = index;
      }
    } else if (row.logicalLine > anchor.logicalLine) return found < 0 ? index : found;
  }
  return found < 0 ? Math.max(0, rows.length - 1) : found;
}

function feedAnchor(row: FeedRow): FeedAnchor {
  const { entry, line, part, logicalLine, offset } = row;
  const cell = row.cells?.[0];
  return cell
    ? { entry, line, part, logicalLine, offset: cell.offset, tableCell: cell.cell }
    : { entry, line, part, logicalLine, offset };
}

interface FeedSelectionPoint {
  readonly anchor: FeedAnchor;
  readonly cell: number;
}

function feedSelectionPoint(x: number, row: FeedRow): FeedSelectionPoint {
  const anchor = feedAnchor(row);
  let column = row.selection.indent + 1;
  if (x < column || !row.selection.text) return { anchor, cell: x - column };
  let last = 0;
  let lastColumn = column;
  for (const { index, width } of displayGraphemes(row.selection.text)) {
    last = index;
    lastColumn = column;
    if (x < column + width) break;
    column += width;
  }
  const cell = row.cells?.find(({ start, end }) => start <= last && last < end);
  const offset = cell ? cell.offset + last - cell.start : (row.offset ?? 0) + last;
  return { anchor: { ...anchor, offset, tableCell: cell?.cell }, cell: x - lastColumn };
}

function feedSelectionColumn(point: FeedSelectionPoint, row: FeedRow) {
  const cell = row.cells?.find(({ cell }) => cell === point.anchor.tableCell);
  const offset = (point.anchor.offset ?? 0) + (cell ? cell.start - cell.offset : -(row.offset ?? 0));
  let column = row.selection.indent + 1;
  if (offset > 0) {
    for (const { index, width } of displayGraphemes(row.selection.text)) {
      if (index >= offset) break;
      column += width;
    }
  }
  return Math.max(1, Math.min(row.selection.columns, column + point.cell));
}

function renderFeedPane(
  model: OrbitalViewModel,
  leftWidth: number,
  height: number,
  p: Painter,
  layout: FeedLayout,
  anchor?: FeedAnchor,
  selectionPoints?: readonly FeedSelectionPoint[],
) {
  layout.update(model, leftWidth, p);
  const { blocks } = layout;
  const estimate = new FeedRows(blocks);
  const estimatedStart = Math.max(0, estimate.length - height - model.scrollOffset);
  let { block, index } = estimate.locate(estimatedStart);
  const anchorBlock = anchor ? blocks[feedBlockAt(blocks, anchor.entry)] : undefined;
  const visible: FeedRow[] = [];
  let followTail = !anchorBlock && model.scrollOffset === 0;
  let preserveAnchor = false;
  if (height > 0 && blocks.length) {
    if (anchor && anchorBlock) {
      block = feedBlockAt(blocks, anchor.entry);
      const rows = layout.ensure(anchorBlock);
      index = feedRowAt(rows, anchor);
      const row = rows[index];
      preserveAnchor =
        row !== undefined &&
        row.entry === anchor.entry &&
        row.part === anchor.part &&
        row.logicalLine === anchor.logicalLine;
    } else if (!followTail) {
      block = Math.min(block, blocks.length - 1);
      index = Math.min(index, Math.max(0, layout.ensure(blocks[block]!).length - 1));
    }
    if (!followTail) {
      for (let i = block; i < blocks.length && visible.length < height; i++) {
        const rows = layout.ensure(blocks[i]!);
        const start = i === block ? index : 0;
        visible.push(...rows.slice(start, start + height - visible.length));
      }
      followTail = visible.length < height;
    }
    if (followTail) {
      visible.length = 0;
      block = blocks.length - 1;
      const fromBottom: FeedRow[][] = [];
      let remaining = height;
      for (; block >= 0; block--) {
        const rows = layout.ensure(blocks[block]!);
        index = Math.max(0, rows.length - remaining);
        fromBottom.push(rows.slice(index));
        remaining -= rows.length - index;
        if (remaining <= 0 || block === 0) break;
      }
      for (const rows of fromBottom.reverse()) visible.push(...rows);
    }
    for (const point of selectionPoints ?? []) {
      const selectedBlock = blocks[feedBlockAt(blocks, point.anchor.entry)];
      if (selectedBlock) layout.ensure(selectedBlock);
    }
  }
  const feedRows = new FeedRows(blocks);
  const maxScroll = Math.max(0, feedRows.length - height);
  const startIndex =
    height === 0 ? Math.max(0, maxScroll - model.scrollOffset) : feedRows.start(block) + index;
  const endIndex = startIndex + visible.length;
  const clampedScroll = height === 0 ? maxScroll - startIndex : Math.max(0, feedRows.length - endIndex);

  const out: string[] = [];
  for (let i = 0; i < height; i++) {
    const row = visible[i];
    if (!row) {
      out.push(' '.repeat(leftWidth));
      continue;
    }
    if (row.fitted === undefined) {
      const fitted = fitCell(row.text, leftWidth);
      row.fitted =
        p.colored && row.line >= 0 && model.entries[row.entry]?.kind === 'user'
          ? tintRow(fitted, 'user')
          : fitted;
    }
    out.push(row.fitted);
  }
  let latestTarget: OrbitalFrame['latestTarget'];
  if (clampedScroll > 0 && out.length > 0) {
    const label = truncateDisplay(
      model.newFeedOutput ? ' ↓ 有新输出 · 回到最新 ' : ` ↓ 回到最新 (${clampedScroll}行) `,
      leftWidth,
    );
    const badge = model.newFeedOutput ? p.cyan(label) : p.dim(label);
    const badgeW = stringDisplayWidth(badge);
    const row = out.length - 1;
    const columns = leftWidth - badgeW;
    out[row] = (columns ? fitCell(truncateDisplay(out[row]!, columns), columns) : '') + badge;
    latestTarget = { row: row + 1, colStart: columns + 1, colEnd: leftWidth };
  }
  const first = visible[0];
  const selectionRows = (start: number, end: number, forCopy = false) =>
    feedRows.selection(
      start,
      end,
      leftWidth,
      latestTarget ? endIndex - 1 : -1,
      (latestTarget?.colStart ?? 1) - 1,
      forCopy ? (block) => layout.ensure(blocks[block]!) : undefined,
    );
  layout.reflow();
  return {
    lines: out,
    animated: visible.some(({ entry, line }) => {
      const item = model.entries[entry];
      return line === 0 && item?.kind === 'thinking' && item.streaming;
    }),
    selectionRows: selectionRows(startIndex, endIndex),
    feedRows,
    readSelectionRows: selectionRows,
    resolvePoint(point: FeedSelectionPoint) {
      const block = feedBlockAt(blocks, point.anchor.entry);
      const rows = feedRows.blockRows(block);
      if (!rows?.length) return undefined;
      const index = feedRowAt(rows, point.anchor);
      const row = rows[index]!;
      return { absRow: feedRows.start(block) + index + 1, x: feedSelectionColumn(point, row) };
    },
    feedStartIndex: startIndex,
    offset: clampedScroll,
    maxOffset: maxScroll,
    ...(latestTarget ? { latestTarget } : {}),
    ...(first ? { anchor: !followTail && preserveAnchor ? anchor! : feedAnchor(first) } : {}),
  };
}

// Keep the transcript and cursor stationary as messages enter and leave the queue.
function renderComposerFooter(
  model: OrbitalViewModel,
  cols: number,
  p: Painter,
  border: (text: string) => string,
) {
  const queue = model.queuedPrompt;
  const feedback = model.queueFeedback;
  if ((!model.activeRun && !model.thinking) || (!queue && !feedback))
    return border('╰' + '─'.repeat(cols - 2) + '╯');

  const inputBusy =
    model.approvalPrompt ||
    model.startupSelection ||
    model.choicePicker ||
    model.secretPrompt ||
    model.sideQuestion ||
    model.providerWizard;
  let action = '';
  if (feedback === 'pending') action = p.cyan(model.winpty ? '插队中...' : '插队中…');
  else if (feedback === 'checking') action = p.cyan('等待确认');
  else if (feedback === 'withdrawn') action = p.cyan('已撤回');
  else if (feedback === 'history') action = p.cyan(cols >= 30 ? '已撤回 · ↑ 找回' : '↑ 找回');
  else if (feedback === 'unknown') action = p.yellow('送达未确认');
  else if (feedback === 'accepted') action = p.green('✓ 已插队');
  else if (feedback === 'returned') action = p.yellow('已放回队列');
  else if (model.teamMember) action = p.dim('/queue');
  else if (!inputBusy && !model.buffer)
    action = p.dim(cols >= 60 ? '↑ 编辑  Esc 撤回' : cols < 25 ? '↑ 编辑' : 'Esc 撤回');
  else if (!inputBusy && !isSlashDraft(model.buffer)) action = p.dim('Esc 撤回');

  // Reserve both corners and at least one rule between the preview and the action.
  const space = cols - 2 - (action ? stringDisplayWidth(action) + 3 : 0);
  let left = '';
  if (queue && space >= 8) {
    let label = queue.count > 1 ? '待发 ' + queue.count : '待发';
    if (stringDisplayWidth(label) > space - 4) label = '待发';
    // Omit a fragment that would crowd the shortcut on narrow terminals.
    const budget = Math.min(48, space - stringDisplayWidth(label) - 8);
    let preview = '';
    if (budget >= 10) {
      const plain = terminalText(queue.text.slice(0, 256)).replace(/\s+/g, ' ').trim();
      const clipped = queue.text.length > 256 || stringDisplayWidth(plain) > budget;
      preview = clipped ? truncateDisplay(plain, budget - 1) + (model.winpty ? '~' : '…') : plain;
    }
    left = border('─ ') + p.cyan(label) + (preview ? '  ' + p.dim(preview) : '') + ' ';
  }
  const rule = border('─'.repeat(space - stringDisplayWidth(left)));
  return border('╰') + left + rule + (action ? ' ' + action + border(' ─') : '') + border('╯');
}

function renderInputDock(
  model: OrbitalViewModel,
  cols: number,
  maxDockLines: number,
  p: Painter,
  layout: ComposerLayout,
  followCursor: boolean,
  hideBoard = false,
): {
  lines: string[];
  cursorInputRowOffset: number;
  cursorCol: number;
  cursorVisible: boolean;
  composerTopOffset: number;
  composerBottomOffset: number;
  composerColStart: number;
  composerColEnd: number;
  composerScrollOffset: number;
  composerMaxScroll: number;
  composerRows: () => SelectionRow[];
  board: BoardTarget | undefined;
  animatedActivity: boolean;
  animatedConnection: boolean;
} {
  const modeRef = model.activeMode?.ref ?? model.modeRef;
  const sandboxBadge =
    model.sandbox && model.sandbox.backend !== 'host'
      ? model.sandbox.fallbackActive
        ? `⚠ sandbox:${model.sandbox.backend}→host`
        : `sandbox:${model.sandbox.backend}${model.sandbox.activeContainers > 0 ? `(${model.sandbox.activeContainers})` : ''}`
      : undefined;
  const compact = model.compactView && !model.showDetails;
  const suffixBadges = [
    !compact || model.sandbox?.fallbackActive ? sandboxBadge : undefined,
    compact && model.permissionMode === 'strict' ? undefined : model.permissionMode,
  ]
    .filter(Boolean)
    .join(' · ');
  const borderColor = (text: string) => roleText('composer.border', text, p.colored);
  const promptColor = (text: string) => roleText('composer.prompt', text, p.colored);

  const innerWidth = Math.max(4, cols - 8);
  const showActivity =
    maxDockLines >= 4 && (model.detaching || ((model.activeRun || model.thinking) && !model.approvalPrompt));
  const headerLines = showActivity ? [renderActivityLine(model, cols, p)] : [];
  const framed = maxDockLines >= 3;
  const borderRows = framed ? 2 : 0;
  const inputTop = headerLines.length + (framed ? 1 : 0);
  // On a short terminal keep a real input row before reserving space for badges and status.
  const optionalRows = Math.max(0, maxDockLines - headerLines.length - borderRows - 1);
  const metadata = optionalRows ? renderDockMetadata(model, cols, p) : [];
  if (metadata[0]) {
    if (model.winpty) metadata[0] = winptyLabel(metadata[0]);
    if (p.colored) metadata[0] = tintRow(metadata[0], 'footer');
  }
  const dockStatus = renderDockStatus(model, cols, p, hideBoard);
  const status = dockStatus.lines.slice(0, optionalRows - metadata.length);
  const maxInputLines = Math.max(
    1,
    Math.min(
      maxDockLines >= 14 ? 6 : 4,
      maxDockLines - borderRows - headerLines.length - metadata.length - status.length,
    ),
  );
  const inputLines: string[] = [];

  let cursorInputRowOffset = inputTop;
  let cursorCol = Math.min(cols - 1, 6);
  let cursorVisible = true;
  let composerScrollOffset = 0;
  let composerMaxScroll = 0;
  let composerRows = (): SelectionRow[] => [];
  let visibleInputCount = 1;
  // Keep the border fixed even if WinPTY gives a typed symbol an extra cell.
  const rightEdge = (model.winpty ? `\x1b[${cols}G` : '') + borderColor('│');

  if (!model.buffer.length) {
    const action = model.activeRun || model.thinking ? '补充要求' : '输入任务';
    let placeholder = action + '，或输入 / 查看命令';
    let available = innerWidth - stringDisplayWidth(placeholder);
    if (available < 0) {
      placeholder = action + ' · / 命令';
      if (stringDisplayWidth(placeholder) > innerWidth) placeholder = '任务 / 命令';
      available = innerWidth - stringDisplayWidth(placeholder);
    }
    const enter =
      available >= 22 && model.activeRun && !model.approvalPrompt
        ? 'Enter 补充  Tab 待发'
        : available >= 9 && !model.approvalPrompt && !model.queuedPrompt
          ? 'Enter ↵'
          : '';
    const pad = ' '.repeat(Math.max(0, available - stringDisplayWidth(enter)));
    inputLines.push(
      `${borderColor('│')}   ${promptColor('❯')} ${roleText('composer.placeholder', placeholder + pad + enter, p.colored)} ${rightEdge}`,
    );
  } else {
    const visualLines = layout.rows(model.buffer, innerWidth);
    const active = locateCursor(visualLines, model.cursor);
    composerMaxScroll = Math.max(0, visualLines.length - maxInputLines);
    const defaultWindowStart = Math.max(0, Math.min(active.row - maxInputLines + 1, composerMaxScroll));
    composerScrollOffset =
      model.composerScrollOffset !== undefined
        ? Math.max(0, Math.min(model.composerScrollOffset, composerMaxScroll))
        : defaultWindowStart;
    if (followCursor) {
      // Use this frame's viewport, not the previous frame's height (including after a resize).
      composerScrollOffset = Math.max(defaultWindowStart, Math.min(composerScrollOffset, active.row));
    }
    const windowEnd = Math.min(visualLines.length, composerScrollOffset + maxInputLines);
    visibleInputCount = Math.max(1, windowEnd - composerScrollOffset);
    for (let i = composerScrollOffset; i < windowEnd; i++) {
      const vline = visualLines[i]!;
      const lead = i === 0 ? promptColor('  ❯') : '   ';
      const content = padEndDisplay(truncateDisplay(composerDisplayText(vline.text), innerWidth), innerWidth);
      inputLines.push(`${borderColor('│')} ${lead} ${content} ${rightEdge}`);
    }
    // Selection is rare; ordinary typing and animated frames only need the visible rows.
    let selectedRows: SelectionRow[] | undefined;
    composerRows = () =>
      (selectedRows ??= visualLines.map((vline, i) => ({
        text: vline.text,
        indent: 6,
        soft: i > 0 && vline.startOffset === visualLines[i - 1]!.endOffset,
        columns: 6 + innerWidth,
        tabWidth: composerTabWidth,
      })));
    cursorVisible = active.row >= composerScrollOffset && active.row < windowEnd;
    cursorInputRowOffset =
      inputTop + Math.max(0, Math.min(visibleInputCount - 1, active.row - composerScrollOffset));
    cursorCol = Math.min(cols - 2, 6 + active.col);
  }

  const scrollTag =
    model.compactView &&
    model.teamMember &&
    cols >= 48 &&
    !model.buffer.includes('\n') &&
    stringDisplayWidth(model.buffer) <= cols - 8
      ? ' Esc 返回 main ─'
      : composerMaxScroll > 0
        ? ` ${composerScrollOffset > 0 ? '▲' : ''}${composerScrollOffset < composerMaxScroll ? '▼' : ''} `
        : '';
  const titleBudget = Math.max(0, cols - 2 - stringDisplayWidth(scrollTag));
  const member = terminalText(model.teamMember || 'main').replace(/\s+/g, ' ');
  const suffix = suffixBadges ? ` · ${suffixBadges}` : '';
  const budget = Math.max(1, titleBudget - stringDisplayWidth('─ ◎  ' + suffix));
  const name = truncateMiddle(member, budget);
  const remaining = budget - stringDisplayWidth(name) - 3;
  const fullMode =
    model.activeMode && modeRef !== DEFAULT_MODE_REF
      ? terminalText(`${model.activeMode.displayName} (${modeRef})`).replace(/\s+/g, ' ')
      : '';
  const modeBadge = fullMode && stringDisplayWidth(fullMode) <= remaining ? fullMode : modeRef;
  const mode = modeBadge && remaining >= 4 ? ' · ' + truncateMiddle(terminalText(modeBadge), remaining) : '';
  const titleText = truncateDisplay(`─ ◎ ${name}${mode}${suffix} `, titleBudget);
  const topFill = Math.max(0, cols - 2 - stringDisplayWidth(titleText) - stringDisplayWidth(scrollTag));
  const title = `╭${titleText}${'─'.repeat(topFill)}${scrollTag}╮`;
  const topBorder = borderColor(model.winpty ? winptyLabel(title) : title);
  const lines: string[] = [...headerLines, ...(framed ? [topBorder] : []), ...inputLines];
  if (framed) lines.push(renderComposerFooter(model, cols, p, borderColor));

  const board =
    dockStatus.board && dockStatus.board.row <= status.length
      ? { ...dockStatus.board, row: lines.length + metadata.length + dockStatus.board.row }
      : undefined;
  lines.push(...metadata, ...status);
  if (model.updateNotice && lines.length < maxDockLines)
    lines.push(p.dim(fitCell('↑ v' + model.updateNotice + ' · /update', cols)));

  return {
    lines,
    cursorInputRowOffset,
    cursorCol,
    cursorVisible,
    composerTopOffset: inputTop,
    composerBottomOffset: inputTop + visibleInputCount - 1,
    composerColStart: 7,
    composerColEnd: 6 + innerWidth,
    composerScrollOffset,
    composerMaxScroll,
    composerRows,
    board,
    animatedActivity: Boolean(
      showActivity && !model.detaching && !(model.activeRun && model.completionGuardReason),
    ),
    animatedConnection: dockStatus.connectionRow !== undefined && dockStatus.connectionRow < status.length,
  };
}

export function renderOrbitalFrame(
  model: OrbitalViewModel,
  cols: number,
  rows: number,
  anchor?: FeedAnchor,
): OrbitalFrame {
  const {
    feedRows,
    readSelectionRows,
    resolveFeedPoint: _resolveFeedPoint,
    ...frame
  } = renderFrame(model, cols, rows, new FeedLayout(), anchor);
  const painter = model.theme
    ? compileTheme(model.theme, model.winpty ? 'ansi16' : 'truecolor').paint
    : basicTheme;
  const lines = terminalColorEnabled(model.color) ? frame.lines.map(painter) : frame.lines;
  return { ...frame, lines, allSelectionRows: readSelectionRows(0, feedRows.length) };
}

interface FrameAnimation {
  readonly welcome: boolean;
  readonly connection: boolean;
  readonly activity: boolean;
  readonly overlay: boolean;
}

function renderFrame(
  model: OrbitalViewModel,
  cols: number,
  rows: number,
  feedLayout: FeedLayout,
  anchor?: FeedAnchor,
  selectionPoints?: readonly FeedSelectionPoint[],
  composerLayout = new ComposerLayout(),
  followComposerCursor = false,
) {
  const safeCols = Math.max(20, Math.floor(cols));
  const safeRows = Math.max(1, Math.floor(rows));
  const p = createTerminalPainter(terminalColorEnabled(model.color));

  const wide =
    safeCols >= 100 &&
    (model.showSidebar ||
      (model.compactView &&
        (model.satellites.length > 1 || Boolean(model.changedFiles?.length)) &&
        !model.sidebarPinnedOff));
  const modal = model.providerWizard || model.secretPrompt || model.choicePicker;
  const choiceRows = model.choicePicker ? Math.min(5, model.choicePicker.options.length + 3) : 0;
  const maxDockLines = Math.max(1, safeRows - (modal ? Math.max(3, choiceRows) : 1));
  const dock = renderInputDock(model, safeCols, maxDockLines, p, composerLayout, followComposerCursor, wide);
  const bodyHeight = safeRows - dock.lines.length;

  const narrowOverview =
    !wide && model.sidebar?.focus && !model.collaboration && !modal && !model.approvalPrompt;
  const tree =
    wide || narrowOverview
      ? satelliteTree(model.satellites, Boolean(model.sidebar && !model.collaboration))
      : [];
  const liveWorkers = model.activeRun && model.liveAgents && tree.length > 1;
  const rightWidth = wide ? Math.max(liveWorkers ? 36 : 28, Math.floor(safeCols * 0.28)) : 0;
  const leftWidth = wide ? Math.max(10, safeCols - rightWidth - 1) : safeCols;

  const palette = model.paletteDismissed
    ? undefined
    : (model.paletteState ?? resolvePaletteState(model.buffer, SLASH_COMMAND_HINTS, model));

  const sideQuestion = model.sideQuestion
    ? renderSideQuestionOverlay(model.sideQuestion, leftWidth, bodyHeight, model.spinnerFrame ?? 0, p)
    : undefined;
  const overlays: string[] = [];
  const choices =
    model.choicePicker && !model.secretPrompt && !model.providerWizard
      ? renderChoiceOverlay(model.choicePicker, leftWidth, p, bodyHeight)
      : undefined;
  if (model.providerWizard) {
    overlays.push(
      ...renderProviderWizardOverlay(model.providerWizard, leftWidth, bodyHeight, model.spinnerFrame ?? 0, p),
    );
  } else if (model.secretPrompt) {
    overlays.push(...renderSecretOverlay(model.secretPrompt, leftWidth, p));
  } else if (choices) {
    overlays.push(...choices.lines);
  } else if (sideQuestion) {
    overlays.push(...sideQuestion.lines);
  } else if (model.approvalPrompt) {
    overlays.push(
      ...renderApprovalOverlay(model.approvalPrompt, leftWidth, p, model.showDetails, bodyHeight),
    );
  }
  if (!modal && !sideQuestion && palette) {
    overlays.push(...renderPaletteOverlay(palette, model.paletteIndex ?? 0, leftWidth, p, bodyHeight));
  }
  const clippedOverlays = overlays.slice(Math.max(0, overlays.length - bodyHeight));
  const baseHeight = Math.max(0, bodyHeight - clippedOverlays.length);

  const feedModel = model.operatorRequests?.length
    ? { ...model, entries: [...model.entries, ...model.operatorRequests] }
    : model;
  const feed = renderFeedPane(feedModel, leftWidth, baseHeight, p, feedLayout, anchor, selectionPoints);
  const baseLeftRows = feedModel.entries.length
    ? feed.lines
    : renderLandingPane(model, leftWidth, baseHeight, p);
  const overlayRows = clippedOverlays.map((line) => fitCell(line, leftWidth));
  const leftRows =
    sideQuestion && !modal ? [...overlayRows, ...baseLeftRows] : [...baseLeftRows, ...overlayRows];

  const sidebar =
    (wide || narrowOverview) && model.sidebar && !model.collaboration
      ? renderOverview(
          model,
          tree,
          wide ? rightWidth : safeCols,
          bodyHeight,
          p,
          wide ? leftWidth + 2 : 1,
          (sat) => {
            const live = model.liveAgents?.[sat.id];
            const state = satelliteStatus(sat, live, model.spinnerFrame ?? 0, p).label;
            const label =
              model.pendingSatellite === sat.id
                ? '切换中'
                : sat.role === 'main'
                  ? model.activeRun
                    ? '执行中'
                    : '空闲'
                  : state === 'tool'
                    ? (live?.currentTool ?? '调用中')
                    : (satelliteLabels[state] ?? state);
            return { state, label };
          },
        )
      : wide
        ? renderSidebarLines(model, tree, rightWidth, bodyHeight, p, leftWidth + 2)
        : undefined;
  const rightRows = sidebar?.lines ?? [];
  const sidebarTargets = sidebar?.targets ?? [];
  if (dock.board) sidebarTargets.push({ ...dock.board, row: bodyHeight + dock.board.row });
  const bodyRows: string[] = [];
  // A wide ambiguous character in the feed must not push the sidebar off screen.
  const divider = wide
    ? (model.winpty ? `\x1b[${leftWidth + 1}G` : '') + roleText('sidebar.divider', '│', p.colored)
    : '';
  for (let i = 0; i < bodyHeight; i++) {
    const leftCell = leftRows[i]!;
    if (wide) {
      const rightCell = rightRows[i]!;
      bodyRows.push(`${leftCell}${divider}${rightCell}`);
    } else {
      bodyRows.push(narrowOverview ? rightRows[i]! : leftCell);
    }
  }

  // Both renderers already fit their rows. Avoid re-segmenting the completed frame.
  const allLines = [...bodyRows, ...dock.lines];
  const cursorRow = Math.max(0, Math.min(safeRows - 1, bodyHeight + dock.cursorInputRowOffset));
  const cursorCol = Math.max(0, Math.min(safeCols - 1, dock.cursorCol));

  return {
    lines: allLines.slice(0, safeRows),
    animation: {
      welcome: !feedModel.entries.length && leftWidth >= 70 && baseHeight > 0,
      connection: dock.animatedConnection,
      activity: dock.animatedActivity || feed.animated || Boolean(sidebar?.animated),
      overlay: clippedOverlays.length > 0,
    },
    cursorRow,
    cursorCol,
    cursorVisible: !model.sidebar?.focus && !modal && !sideQuestion && dock.cursorVisible,
    ...(sideQuestion ? { sideQuestionMaxScroll: sideQuestion.maxScroll } : {}),
    ...(choices
      ? {
          choiceTargets: choices.targets
            .map((target) => ({ ...target, row: bodyHeight - choices.lines.length + target.row }))
            .filter(({ row }) => row >= 1),
        }
      : {}),
    selectionRows: feed.selectionRows,
    feedRows: feed.feedRows,
    readSelectionRows: feed.readSelectionRows,
    resolveFeedPoint: feed.resolvePoint,
    feedStartIndex: feed.feedStartIndex,
    ...(feed.latestTarget && !clippedOverlays.length ? { latestTarget: feed.latestTarget } : {}),
    composerRegion: {
      topRow: bodyHeight + dock.composerTopOffset + 1,
      bottomRow: bodyHeight + dock.composerBottomOffset + 1,
      colStart: dock.composerColStart,
      colEnd: dock.composerColEnd,
      scrollOffset: dock.composerScrollOffset,
      maxScroll: dock.composerMaxScroll,
      get rows() {
        return dock.composerRows();
      },
    },
    sidebarTargets,
    sidebarNavigation: sidebar?.navigation,
    viewport: {
      columns: leftWidth,
      rows: baseHeight,
      offset: feed.offset,
      maxOffset: feed.maxOffset,
      ...(feed.anchor ? { anchor: feed.anchor } : {}),
    },
  } satisfies Omit<OrbitalFrame, 'allSelectionRows'> & {
    readonly animation: FrameAnimation;
    readonly feedRows: FeedRows;
    readonly readSelectionRows: typeof feed.readSelectionRows;
    readonly resolveFeedPoint: typeof feed.resolvePoint;
  };
}

export function createOrbitalTui(options: OrbitalTuiOptions): OrbitalTui {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const hints = () =>
    telemetry.pluginHints?.length ? [...options.hints, ...telemetry.pluginHints] : options.hints;
  const reducedMotion = process.env.SATURN_REDUCED_MOTION === '1';
  const winpty = options.initialModel.winpty ?? usesTermiusWinpty();
  const initial = options.initialModel;
  const themes = new ThemeSession(
    options.themeEnv ?? process.env,
    winpty,
    initial.modeRef ?? initial.activeMode?.ref,
    initial.theme,
  );
  // WinPTY erases the last column before writing the final glyph. Keep
  // borders and wide characters off that edge, including after a resize.
  const terminalColumns = () => Math.max(20, (stdout.columns ?? 100) - (winpty ? 1 : 0));
  const syncWindowColors = Boolean(
    stdin.isTTY &&
      stdout.isTTY &&
      process.env.WT_SESSION &&
      process.env.TERM !== 'dumb' &&
      !process.env.TMUX &&
      process.env.TERM_PROGRAM !== 'vscode',
  );
  let windowTheme: string | undefined;

  const shownReasoningAdjustments = new Set<string>();
  let telemetry: OrbitalTuiOptions['initialModel'] = {
    ...options.initialModel,
    hyperlinks: options.initialModel.hyperlinks ?? Boolean(stdout.isTTY && process.env.TERM !== 'dumb'),
  };
  interface TimelineFeed {
    draft?: Draft;
    edits?: Drafts;
    readonly entries: (OrbitalEntry & { readonly key?: string })[];
    historyPreview: readonly OrbitalEntry[];
    scrollOffset: number;
    newFeedOutput: boolean;
    scrollAnchor?: FeedAnchor | undefined;
  }
  const timelines = new Map<string, TimelineFeed>();
  function timelineFeed(key: string) {
    let timeline = timelines.get(key);
    if (!timeline) {
      timeline = { entries: [], historyPreview: [], scrollOffset: 0, newFeedOutput: false };
      timelines.set(key, timeline);
    }
    return timeline;
  }
  let feed = timelineFeed('main');
  let welcome: { readonly feed: TimelineFeed; readonly startedAt: number } | undefined;
  const feedLayout = new FeedLayout(queueRender);
  const composerLayout = new ComposerLayout();
  let viewport: OrbitalFrame['viewport'] | undefined;
  let lastFrame: ReturnType<typeof renderFrame> | undefined;
  let painted:
    | {
        readonly theme: CompiledTheme | undefined;
        readonly cols: number;
        readonly rows: number;
        readonly lines: readonly string[];
        readonly highlights: readonly (string | undefined)[];
        readonly cursor: string;
      }
    | undefined;
  type ScreenSelectionPoint = { x: number; absRow: number };
  type ActiveSelection = (
    | { target: 'feed'; start: FeedSelectionPoint; end: FeedSelectionPoint; copiedText?: string }
    | { target: 'composer'; start: ScreenSelectionPoint; end: ScreenSelectionPoint }
  ) & {
    dragging: boolean;
    pointerX: number;
    pointerY: number;
  };
  let selection: ActiveSelection | undefined;
  let dragScrollTimer: ReturnType<typeof setInterval> | undefined;
  let composerScrollOffset = 0;
  let copying = false;
  let showDetails = false;
  let focusArea: TuiFocusArea = 'composer';
  let focusedSatelliteId: string | undefined;
  let buffer = '';
  let cursor = 0;
  let paletteDismissed = false;
  let paletteIndex = 0;
  let paletteNavigated = false;
  let connectingSince = telemetry.hostPhase === 'connecting' ? Date.now() : undefined;
  let spinnerFrame = 0;
  let approvalPrompt: PendingApprovalView | undefined;
  let choicePicker: ChoicePicker | undefined;
  let secretPrompt:
    | {
        readonly label: string;
        value: string;
        visible: boolean;
        readonly resolve: (value: string | null) => void;
      }
    | undefined;
  let providerWizard: ProviderWizardController | undefined;
  let sideQuestion: SideQuestion | undefined;
  let sideRequest: AbortController | undefined;
  const sidebar = new Sidebar();
  const overview = () => Boolean(telemetry.compactView && !telemetry.collaboration);
  let changed: readonly ChangedFile[] = [];
  let selectedFile: string | undefined;
  let reviewing = false;
  function showFile(file: ChangedFile) {
    selectedFile = file.path;
    sidebar.follow = 'files';
    showInfoOverlayImpl('工作区改动 · ' + file.path, (signal) => fileDiff(telemetry.workdir, file, signal));
  }
  function openDiff() {
    if (reviewing) {
      closeSideQuestion();
      return;
    }
    sidebar.close();
    reviewing = true;
    showInfoOverlayImpl('工作区改动', async () => '正在读取 Git 变更…');
    changes.refresh();
  }
  function showChanges() {
    const ref = telemetry.modeRef ?? telemetry.activeMode?.ref;
    const mode = telemetry.availableModes?.find((m) => m.ref === ref) ?? telemetry.activeMode;
    return overview() && fileListEnabled(ref, mode, process.env.SATURN_DIFF_SIDEBAR);
  }
  const changes = new WorkspaceChanges(telemetry.workdir, (files, error) => {
    if (left) return;
    changed = files;
    if (reviewing && !selectedFile) {
      if (files[0]) showFile(files[0]);
      else showInfoOverlayImpl('工作区改动', async () => error ?? '工作区没有改动');
    }
    queueRender();
  });
  function sidebarAction(hit: SidebarItem | undefined) {
    if (!hit) return;
    selection = undefined;
    if (hit.boardUrl) {
      const url = hit.boardUrl;
      void openBoardUrl(url).then((opened) => {
        if (!opened && !left && !terminalRestored) triggerCopySelection(url);
      });
    } else if (hit.zone === 'workspace') sidebar.info = !sidebar.info;
    else if (hit.header && hit.zone) {
      if (sidebar.full === hit.zone) sidebar.close();
      else sidebar.open(hit.zone, true);
    } else if (hit.file) {
      const file = changed.find((item) => item.path === hit.file);
      if (file) {
        sidebar.close();
        reviewing = true;
        showFile(file);
      }
    } else if (hit.memberId) {
      sidebar.close();
      sidebar.follow = 'agents';
      closeSideQuestion();
      focusedSatelliteId = hit.memberId;
      selectSatelliteHandler?.(hit.memberId);
    } else if (hit.zone === 'todos' && !hit.filter) sidebar.close();
  }
  function onSidebarKey(name: string, text: string) {
    sidebarAction(sidebar.key(name, text));
    renderNow();
  }

  let statusHint: string | undefined = themes.warning;
  let previewingTheme = false;

  const history: string[] = [];
  let drafts = new Drafts();
  let remoteQueue: FollowUps | undefined;
  let queuePoll: ReturnType<typeof setInterval> | undefined;
  let receipt: { text: string; recall: () => Promise<boolean> } | undefined;
  let finder:
    | { prompt: ChoicePrompt; term: string; commands: boolean; fullText?: (id: string) => string }
    | undefined;
  let lastEscape = 0;
  function setDraft(draft: Draft) {
    drafts.remember(buffer, cursor);
    buffer = draft.text;
    cursor = draft.cursor;
    syncComposerScrollToCursor();
    resetPalette();
    renderNow();
  }
  function editOutside() {
    if (!stdin.isTTY || !stdout.isTTY) return;
    stdin.pause();
    stopMouseReporting();
    stdout.write('\x1b[?2004l\x1b[?25h\x1b[?1049l');
    try {
      stdin.setRawMode(false);
      const text = cleanDraftText(externalEdit(drafts.expand(buffer)));
      drafts.remember(buffer, cursor);
      buffer = text;
      cursor = text.length;
      resetPalette();
      syncComposerScrollToCursor();
    } catch (error) {
      statusHint = error instanceof Error ? error.message : '无法打开编辑器';
    } finally {
      stdin.setRawMode(true);
      mouseReporting = true;
      stdin.resume();
      painted = undefined;
      stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?1002h\x1b[?1006h');
      renderNow();
    }
  }
  function searchKey(str: string | undefined, key: readline.Key) {
    if (!finder || !choicePicker) return false;
    if (key.name === 'backspace')
      finder.term = finder.term.slice(0, prevCharOffset(finder.term, finder.term.length));
    else if (!key.ctrl && !key.meta && str && !/[\p{Cc}]/u.test(str)) finder.term += str;
    else return false;
    const terms = finder.term.toLowerCase().trim().split(/\s+/);
    const { fullText } = finder;
    const options = finder.prompt.options.filter((row) => {
      const value = (row.label + ' ' + (row.meta ?? '') + ' ' + (fullText?.(row.id) ?? '')).toLowerCase();
      return terms.every((term) => value.includes(term));
    });
    if (finder.commands) {
      const exact = '/' + finder.term.trim().toLowerCase().replace(/^\//, '');
      const match = options.findIndex((row) => row.id.toLowerCase() === exact);
      if (match > 0) options.unshift(...options.splice(match, 1));
    }
    choicePicker = {
      ...finder.prompt,
      subtitle: '❯ ' + finder.term + (options.length ? '' : '  无匹配'),
      options,
      selectedIndex: 0,
    };
    renderNow();
    return true;
  }
  const recentCommands: string[] = [];
  async function findItem(
    title: string,
    options: ChoicePrompt['options'],
    fullText?: (id: string) => string,
    commands = false,
  ) {
    if (choicePicker || !options.length) {
      statusHint = '暂无可选内容';
      renderNow();
      return null;
    }
    const prompt = { title, options, subtitle: '❯ 输入关键词过滤' };
    finder = { prompt, term: '', commands, ...(fullText ? { fullText } : {}) };
    return promptChoice(prompt);
  }
  async function openFinder(kind: string) {
    if (kind === 'r') {
      const lines = [...new Set([...history].reverse())];
      const id = await findItem(
        '输入历史',
        lines.map((text, i) => ({ id: String(i), label: text.replace(/\s+/g, ' ').slice(0, 240) })),
        (id) => lines[Number(id)]!,
      );
      if (id !== null && !left) {
        const text = lines[Number(id)]!;
        setDraft({ text, cursor: text.length });
      }
    } else if (kind === 'p') {
      const commands = [...hints()].sort(
        (a, b) => recentCommands.lastIndexOf(b.command) - recentCommands.lastIndexOf(a.command),
      );
      const command = await findItem(
        '命令',
        commands.map((h) => ({ id: h.command, label: h.command, meta: h.summary })),
        undefined,
        true,
      );
      if (!command || left) return;
      recentCommands.push(command);
      if (recentCommands.length > 25) recentCommands.shift();
      const hint = commands.find((h) => h.command === command)!;
      if (hint.takesArgs && !hint.submitWithoutArgs) {
        if (buffer) drafts.swap(buffer, cursor);
        applyPaletteEdit(command + ' ');
      } else dispatchCommand(command);
    } else if (kind === 't') {
      openDiff();
    } else {
      const entries = [...feed.historyPreview, ...feed.entries].reverse().filter((e) => e.text || e.detail);
      const id = await findItem(
        '执行记录',
        entries.map((e, i) => ({
          id: String(i),
          label: e.text.replace(/\s+/g, ' ').slice(0, 180) || e.kind,
          meta: e.kind,
        })),
        (id) => {
          const entry = entries[Number(id)]!;
          return entry.text + ' ' + (entry.detail ?? '');
        },
      );
      if (id !== null && !left) {
        const e = entries[Number(id)]!;
        showInfoOverlayImpl('执行记录 · ' + e.kind, async () => e.detail ?? e.text, undefined, '加载中…');
      }
    }
  }
  function dispatchCommand(value: string, fromPalette = false) {
    value = value.startsWith('/') ? value.trimEnd() : value;
    if (/^\/theme(?:\s|$)/i.test(value)) {
      runThemeCommand(value.slice('/theme'.length).trim());
      renderNow();
      return;
    }
    if (!value.startsWith('/')) {
      emitSubmission(value);
      return;
    }
    const command = value.split(/\s/, 1)[0]!.toLowerCase();
    const hint = options.hints.find((h) => h.command === command);
    const local = hint && SLASH_COMMAND_HINTS.includes(hint);
    if (local && hasSlashMenu(value)) {
      void slashMenu(value, hint, telemetry, promptChoice).then((action) => {
        if (!action || left) return;
        if (action.kind === 'submit') submitPicked(action.text);
        else if (action.kind === 'edit') {
          if (buffer) drafts.swap(buffer, cursor);
          applyPaletteEdit(action.text);
          statusHint = '填写团队任务后按 Enter 发送';
          renderNow();
        } else {
          statusHint = action.text;
          renderNow();
        }
      });
      return;
    }
    if (fromPalette && local) {
      submitPicked(value);
      return;
    }
    if (value === '/queue') {
      void manageQueue().catch(queueError);
      return;
    }
    if (value === '/diff') {
      openDiff();
      return;
    }
    if (value === '/search') {
      void openFinder('f');
      return;
    }
    emitSubmission(value);
  }
  function submitPicked(value: string) {
    if (
      (telemetry.activeRun || telemetry.thinking) &&
      !isImmediateSlashCommand(value, telemetry.activeRun) &&
      /^\/(?:skill|mcp|config|permissions|hosts)\b/i.test(value)
    ) {
      statusHint = '任务运行中仅可查看，请在任务结束后再修改';
      renderNow();
      return;
    }
    if (/^\/(?:mcp (?:un)?trust|config init|skill clear|hosts prune --yes)$/i.test(value)) {
      void confirmChange(promptChoice, '确认执行 ' + value + '？').then((confirmed) => {
        if (confirmed && !left && !telemetry.activeRun && !telemetry.thinking) emitSubmission(value);
      });
      return;
    }
    emitSubmission(value);
  }
  function queueError(error: unknown) {
    if (left) return;
    statusHint = '队列操作未确认 · ' + (error instanceof Error ? error.message : '请重新检查');
    renderNow();
  }
  async function manageQueue() {
    const q = remoteQueue;
    const startup = Boolean(telemetry.startupDraft || telemetry.startupSelection);
    if (!q && (startup || submissionQueue.some(isPrompt))) {
      const start = telemetry.startupSelection ? startupQueueStart : 0;
      const head = telemetry.startupDraft;
      const items = submissionQueue.slice(start);
      const options = items.flatMap((text, i) =>
        isPrompt(text) ? [{ id: String(i), label: text.replace(/\s+/g, ' ').slice(0, 160) }] : [],
      );
      if (head) options.unshift({ id: 'draft', label: head.replace(/\s+/g, ' ').slice(0, 160) });
      const id = await findItem(
        startup ? '启动后发送 · 选择消息取回编辑' : '待发消息 · 选择消息取回编辑',
        options,
      );
      if (
        !id ||
        left ||
        remoteQueue ||
        (startup && telemetry.hostPhase !== 'connecting') ||
        head !== telemetry.startupDraft
      )
        return;
      if (id === 'draft') {
        interruptHandler?.();
        return;
      }
      const index = Number(id);
      if (items[index] === submissionQueue[start + index] && typeof items[index] === 'string') {
        withdrawPrompt(submissionQueue.splice(start + index, 1)[0]!);
      }
      return;
    }
    if (!q) {
      statusHint = '当前会话尚未连接队列';
      renderNow();
      return;
    }
    const items = await q.refresh();
    if (q !== remoteQueue || left) return;
    const id = await findItem(
      '待发消息',
      items.map((m) => ({ id: m.id, label: m.text.replace(/\s+/g, ' ').slice(0, 180) })),
    );
    const row = items.find((m) => m.id === id);
    if (!row || left || q !== remoteQueue) return;
    const action = await promptChoice({
      title: '待发消息',
      options: [
        { id: 'edit', label: '取回编辑' },
        { id: 'top', label: '移到队首' },
        { id: 'drop', label: '移除消息' },
      ],
    });
    if (!action || left || q !== remoteQueue) return;
    if (action === 'top') await q.first(row.id);
    else if ((await q.remove(row.id)) && action === 'edit' && !left && q === remoteQueue)
      withdrawPrompt(row.text);
    queueRender();
  }
  function queueLater() {
    const text = drafts.expand(buffer);
    const q = remoteQueue;
    resetBuffer();
    if (!q) {
      emitSubmission(text);
      return;
    }
    rememberPrompt(text);
    const write = q.add({ id: randomUUID(), text });
    renderNow();
    void write
      .then(() => queueRender())
      .catch((error) => {
        if (!left && q === remoteQueue && !buffer) insertText(text);
        queueError(error);
      });
  }

  let historyIndex = 0;
  let draftBeforeHistory = '';

  let entered = false;
  let left = false;
  let terminalRestored = false;
  let mouseReporting = false;
  let exitRequested = false;
  let terminalHandoff: Promise<void> | undefined;
  let wasRaw = false;
  let restoreKeyboard = '';
  const terminalSignals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let spinTimer: ReturnType<typeof setInterval> | undefined;
  let frameInterval: number | undefined;
  let ctrlCTimer: ReturnType<typeof setTimeout> | undefined;
  let ctrlCArmed = false;
  let pendingRender: ReturnType<typeof setImmediate> | undefined;
  let followComposerCursor = false;
  let waitingForDrain = false;
  let renderAfterDrain = false;
  let detachHandler: (() => void) | undefined;
  let exitHandler: (() => void) | undefined;
  let interruptHandler: (() => void) | undefined;
  let immediateHandler: ((value: string) => boolean | void) | undefined;
  let steerHandler: SteerHandler | undefined;
  let navigationHandler: ((value: string) => boolean) | undefined;
  let selectSatelliteHandler: ((memberId: string) => void) | undefined;
  let olderHistoryHandler: (() => void) | undefined;
  let paste: string | undefined;

  const submissionQueue: (string | null)[] = [];
  let startupQueueStart = 0;
  const isPrompt = (value: string | null): value is string =>
    value !== null && value.trim().length > 0 && !value.trimStart().startsWith('/');
  let submissionWaiter: ((value: string | null) => void) | undefined;
  let steeringQueuedPrompt = false;
  const pendingSteers: AbortController[] = [];
  let steerResult: OrbitalViewModel['queueFeedback'];
  let steerTimer: ReturnType<typeof setTimeout> | undefined;

  function clearSteerResult() {
    clearTimeout(steerTimer);
    steerTimer = undefined;
    steerResult = undefined;
  }

  function showSteerResult(result: NonNullable<OrbitalViewModel['queueFeedback']>) {
    clearSteerResult();
    steerResult = result;
    steerTimer = setTimeout(() => {
      clearSteerResult();
      queueRender();
    }, 1800);
    steerTimer.unref();
  }

  let approvalWaiter: ((value: 'y' | 'n' | 'd' | null) => void) | undefined;
  let choiceWaiter: ((id: string | null) => void) | undefined;
  let resumePicker:
    | {
        readonly load: LoadResumeSessions;
        readonly abort: AbortController;
        readonly resolve: (result: ResumeSessionSelection) => void;
        readonly reject: (error: unknown) => void;
      }
    | undefined;

  const isPaletteVisible = (): boolean => !paletteDismissed && isSlashDraft(buffer);

  const getPaletteState = (): PaletteState | undefined =>
    paletteDismissed
      ? undefined
      : resolvePaletteState(
          buffer,
          hints(),
          /^\/theme\b/i.test(buffer)
            ? { ...telemetry, theme: themes.current.mode, themeId: themes.current.id, themeIds: themes.ids }
            : telemetry,
        );

  const buildViewModel = (): OrbitalViewModel => {
    const prompts = [
      ...submissionQueue.filter(isPrompt),
      ...(remoteQueue?.list().map((row) => row.text) ?? []),
    ];
    const showPreview =
      feed.historyPreview.length > 0 &&
      (telemetry.archivePreviewReady || feed.entries.every((entry) => entry.kind === 'system'));
    return {
      ...telemetry,
      ...(overview() ? { sidebar, changedFiles: showChanges() ? changed : [], selectedFile } : {}),
      theme: themes.current.mode,
      winpty,
      spinnerFrame,
      startupDraft:
        telemetry.startupDraft ??
        (telemetry.startupSelection ? submissionQueue.slice(startupQueueStart).find(isPrompt) : undefined),
      connectingSince,
      welcomeFrame:
        welcome?.feed === feed ? Math.floor((Date.now() - welcome.startedAt) / welcomeFrameMs) : 0,
      entries: showPreview ? [...feed.historyPreview, ...feed.entries] : feed.entries,
      ...(showPreview && (telemetry.archivePreviewReady || !telemetry.statusHint)
        ? {
            statusHint: telemetry.archivePreviewReady
              ? '归档对话节选 · 正在加载最新历史…'
              : '正在加载最新历史…',
          }
        : {}),
      scrollOffset: feed.scrollOffset,
      newFeedOutput: feed.newFeedOutput,
      showDetails,
      focusArea,
      focusedSatelliteId,
      buffer,
      cursor,
      composerScrollOffset,
      queuedCount: telemetry.queuedCount ?? prompts.length,
      queuedPrompt: prompts.length ? { text: prompts[0]!, count: prompts.length } : undefined,
      queueFeedback: pendingSteers.length
        ? pendingSteers.at(-1)!.signal.aborted
          ? 'checking'
          : 'pending'
        : steerResult,
      paletteDismissed,
      paletteState: getPaletteState(),
      paletteIndex,
      ...(approvalPrompt ? { approvalPrompt } : {}),
      ...(choicePicker ? { choicePicker } : {}),
      ...(secretPrompt
        ? {
            secretPrompt: {
              label: secretPrompt.label,
              ...(secretPrompt.visible ? { plain: secretPrompt.value } : {}),
              maskLength: Array.from(segmentGraphemes(secretPrompt.value)).length,
            },
          }
        : {}),
      ...(providerWizard ? { providerWizard: providerWizard.view() } : {}),
      ...(sideQuestion ? { sideQuestion } : {}),
      ...(statusHint ? { statusHint } : {}),
    };
  };

  const renderNow = () => {
    if (!entered || left || terminalRestored) return;
    if (pendingRender) {
      clearImmediate(pendingRender);
      pendingRender = undefined;
    }
    if (waitingForDrain) {
      renderAfterDrain = true;
      return;
    }
    const cols = terminalColumns();
    const rows = Math.max(1, stdout.rows ?? 30);
    const frame = renderFrame(
      buildViewModel(),
      cols,
      rows,
      feedLayout,
      feed.scrollOffset > 0 ? feed.scrollAnchor : undefined,
      selection?.target === 'feed' ? [selection.start, selection.end] : undefined,
      composerLayout,
      followComposerCursor,
    );
    followComposerCursor = false;
    if (focusArea === 'sidebar') {
      const navigation = frame.sidebarNavigation;
      if (navigation) focusedSatelliteId = navigation.memberIds[navigation.selectedIndex];
      else focusArea = 'composer';
    }
    sidebar.update(frame.sidebarTargets);
    viewport = frame.viewport;
    composerScrollOffset = frame.composerRegion.scrollOffset;
    if (viewport.rows > 0) {
      feed.scrollOffset = viewport.offset;
      feed.scrollAnchor = feed.scrollOffset > 0 ? viewport.anchor : undefined;
      if (!feed.scrollOffset) feed.newFeedOutput = false;
    }
    const highlights: (string | undefined)[] = [];
    const points = selection && selectionEndpoints(selection, frame);
    if (points) {
      const [first, last] = points;
      if (selection?.target === 'feed' && frame.selectionRows.length) {
        const top = frame.feedStartIndex + 1;
        const bottom = frame.feedStartIndex + frame.selectionRows.length;
        const highlight =
          first.absRow <= bottom && last.absRow >= top
            ? selectRows(
                frame.selectionRows,
                { x: first.absRow < top ? 1 : first.x, y: Math.max(1, first.absRow - top + 1) },
                { x: last.absRow > bottom ? Infinity : last.x, y: Math.min(bottom, last.absRow) - top + 1 },
              )
            : undefined;
        highlight?.parts.forEach(({ from, to, text }, index) => {
          const screenIdx = highlight.firstRow + index;
          if (from < 0 || to <= from) return;
          highlights[screenIdx] = `\x1b[${screenIdx + 1};${from + 1}H\x1b[7m${text}\x1b[0m`;
        });
      } else if (selection?.target === 'composer' && frame.composerRegion.rows.length > 0) {
        const cr = frame.composerRegion;
        const maxRow = cr.rows.length;
        const highlight = selectRows(
          cr.rows,
          { x: first.x, y: Math.max(1, Math.min(first.absRow, maxRow)) },
          { x: last.x, y: Math.max(1, Math.min(last.absRow, maxRow)) },
        );
        const visCount = cr.bottomRow - cr.topRow + 1;
        highlight.parts.forEach(({ from, to, text }, index) => {
          const relIdx = highlight.firstRow + index - cr.scrollOffset;
          if (relIdx < 0 || relIdx >= visCount || from < 0 || to <= from) return;
          const row = cr.topRow + relIdx;
          highlights[row - 1] = `\x1b[${row};${from + 1}H\x1b[7m${composerDisplayText(text)}\x1b[0m`;
        });
      }
    }
    const showCursorSeq =
      focusArea === 'sidebar' || frame.cursorVisible === false
        ? '\x1b[?25l'
        : `\x1b[${frame.cursorRow + 1};${frame.cursorCol + 1}H\x1b[?25h`;
    syncSpinner(frame.animation);
    const theme = terminalColorEnabled(telemetry.color) ? themes.current.palette : undefined;
    const previous =
      painted?.cols === cols && painted.rows === rows && painted.theme === theme ? painted : undefined;
    const body = frame.lines
      .map((line, index) => {
        const highlight = highlights[index];
        // Repaint the base whenever a highlight changes, including when a previously selected row is cleared.
        if (line === previous?.lines[index] && highlight === previous.highlights[index]) return '';
        if (previous && frame.animation.welcome && !highlight && !previous.highlights[index]) {
          const before = planetRow.exec(previous.lines[index] ?? '');
          const after = before && planetRow.exec(line);
          if (before && after && after[1] === before[1] && after[3] === before[3]) {
            return `\x1b[${index + 1};${after[1]!.length + 1}H${after[2]}`;
          }
        }
        const row = paintTerminalRow(line);
        const margin = winpty && !row.endsWith('\x1b[K') ? '\x1b[K' : '';
        return `\x1b[${index + 1};1H${row}${margin}${highlight ?? ''}`;
      })
      .join('');
    if (body) {
      let windowUpdate = '';
      if (syncWindowColors && windowTheme !== theme?.windowColors) {
        windowUpdate = theme?.windowColors ?? resetWindowColors;
        windowTheme = theme?.windowColors;
      }
      const output = theme ? theme.paint(body) : body;
      writeFrameOutput(`\x1b[?25l\x1b[?7l${windowUpdate}${output}\x1b[?7h${showCursorSeq}`);
    } else if (showCursorSeq !== previous?.cursor) writeFrameOutput(showCursorSeq);
    painted = { theme, cols, rows, lines: frame.lines, highlights, cursor: showCursorSeq };
    lastFrame = frame;
  };

  function onOutputDrain() {
    waitingForDrain = false;
    if (!renderAfterDrain) return;
    renderAfterDrain = false;
    renderNow();
  }

  function writeFrameOutput(text: string) {
    if (stdout.write(text) !== false || waitingForDrain) return;
    waitingForDrain = true;
    renderAfterDrain ||= spinTimer !== undefined;
    stopSpinner();
    stdout.once('drain', onOutputDrain);
  }

  function queueRender() {
    if (!entered || left || terminalRestored) return;
    if (waitingForDrain) {
      renderAfterDrain = true;
      return;
    }
    if (pendingRender) return;
    pendingRender = setImmediate(() => {
      pendingRender = undefined;
      renderNow();
    });
  }

  function setEntryIn(timeline: TimelineFeed, entry: OrbitalEntry, key?: string, beforeKey?: string) {
    const text = entry.text.replace(/\n+$/, '');
    if (!text && !entry.detail && !entry.activity) return;
    if (
      telemetry.activeRun &&
      entry.kind === 'tool' &&
      showChanges() &&
      !reviewing &&
      (entry.patchStats ||
        ['write_file', 'edit_file', 'command', 'process', 'mcp'].includes(entry.activity ?? ''))
    )
      changes.schedule();
    if (timeline === welcome?.feed) welcome = undefined;
    const { entries } = timeline;
    const next = { ...entry, text, ...(key ? { key } : {}) };
    const index = key ? entries.findIndex((item) => item.key === key) : -1;
    if (timeline.scrollOffset > 0 && text && text !== entries[index]?.text && !beforeKey)
      timeline.newFeedOutput = true;
    if (index >= 0) {
      const linkId = entryLinkIds.get(entries[index]!);
      if (linkId !== undefined) entryLinkIds.set(next, linkId);
      if (timeline === feed) feedLayout.invalidate(timeline.historyPreview.length ? 0 : index);
      entries[index] = next;
    } else {
      const before = beforeKey ? entries.findIndex((item) => item.key === beforeKey) : -1;
      if (timeline === feed)
        feedLayout.invalidate(timeline.historyPreview.length ? 0 : before < 0 ? entries.length : before);
      if (before < 0) entries.push(next);
      else {
        entries.splice(before, 0, next);
        shiftFeedPositions(timeline, before, 1);
      }
    }
    if (timeline === feed) queueRender();
  }

  function removeEntryFrom(timeline: TimelineFeed, key: string) {
    const index = timeline.entries.findIndex((entry) => entry.key === key);
    if (index < 0) return;
    if (timeline === feed) feedLayout.invalidate(timeline.historyPreview.length ? 0 : index);
    timeline.entries.splice(index, 1);
    shiftFeedPositions(timeline, index + 1, -1);
    if (timeline === feed) queueRender();
  }

  function shiftFeedPositions(timeline: TimelineFeed, from: number, delta: number) {
    const shift = (anchor: FeedAnchor) =>
      anchor.entry >= from ? { ...anchor, entry: anchor.entry + delta } : anchor;
    if (timeline.scrollAnchor) timeline.scrollAnchor = shift(timeline.scrollAnchor);
    if (timeline === feed && selection?.target === 'feed') {
      selection.start = { ...selection.start, anchor: shift(selection.start.anchor) };
      selection.end = { ...selection.end, anchor: shift(selection.end.anchor) };
    }
  }

  function rekeyEntryIn(timeline: TimelineFeed, from: string, to: string) {
    if (from === to) return;
    const { entries, scrollAnchor } = timeline;
    const index = entries.findIndex((entry) => entry.key === from);
    if (index < 0) return;
    const existing = entries.findIndex((entry) => entry.key === to);
    if (existing >= 0) {
      if (scrollAnchor?.entry === index) timeline.scrollAnchor = { ...scrollAnchor, entry: existing };
      removeEntryFrom(timeline, from);
      return;
    }
    entries[index] = { ...entries[index]!, key: to };
    if (timeline === feed) queueRender();
  }

  function showTimeline(timeline: TimelineFeed) {
    if (timeline === feed) return;
    feed.draft = { text: buffer, cursor };
    feed.edits = drafts;
    buffer = timeline.draft?.text ?? '';
    cursor = timeline.draft?.cursor ?? 0;
    drafts = timeline.edits ?? new Drafts();
    composerScrollOffset = 0;
    resetPalette();
    feed = timeline;
    feedLayout.invalidate(0);
    clearDragScroll();
    selection = undefined;
    viewport = undefined;
    queueRender();
  }

  function clearDragScroll() {
    if (dragScrollTimer) {
      clearInterval(dragScrollTimer);
      dragScrollTimer = undefined;
    }
  }

  function triggerCopySelection(text: string) {
    if (copying || !text.trim()) return;
    copying = true;
    void copySelection(text, (sequence) => {
      if (!left && !terminalRestored) writeFrameOutput(sequence);
    })
      .then(
        (result) => {
          statusHint = result === 'copied' ? '已复制' : result === 'sent' ? '已发送到终端' : '剪贴板不可用';
        },
        () => {
          statusHint = '剪贴板不可用';
        },
      )
      .finally(() => {
        copying = false;
        renderNow();
      });
  }

  function selectionEndpoints(sel: ActiveSelection, frame: ReturnType<typeof renderFrame>) {
    const start = sel.target === 'feed' ? frame.resolveFeedPoint(sel.start) : sel.start;
    const end = sel.target === 'feed' ? frame.resolveFeedPoint(sel.end) : sel.end;
    if (!start || !end || (start.absRow === end.absRow && start.x === end.x)) return undefined;
    return start.absRow < end.absRow || (start.absRow === end.absRow && start.x < end.x)
      ? ([start, end] as const)
      : ([end, start] as const);
  }

  function selectedText(sel: ActiveSelection, frame: ReturnType<typeof renderFrame>): string {
    if (sel.target === 'feed' && sel.copiedText !== undefined) return sel.copiedText;
    const points = selectionEndpoints(sel, frame);
    if (!points) return '';
    const [first, last] = points;
    if (sel.target === 'feed') {
      const rows = frame.readSelectionRows(first.absRow - 1, last.absRow, true);
      return selectRows(rows, { x: first.x, y: 1 }, { x: last.x, y: rows.length }).text;
    }
    const rows = frame.composerRegion.rows;
    if (!rows.length) return '';
    return selectRows(
      rows,
      { x: first.x, y: Math.max(1, Math.min(first.absRow, rows.length)) },
      { x: last.x, y: Math.max(1, Math.min(last.absRow, rows.length)) },
    ).text;
  }

  function updateFeedDragEnd(x: number, y: number, frame: ReturnType<typeof renderFrame>) {
    if (!selection || selection.target !== 'feed') return;
    const visRows = Math.max(1, frame.selectionRows.length);
    const clampedX = Math.max(1, Math.min(x, frame.viewport.columns));
    const clampedY = Math.max(1, Math.min(y, visRows));
    const row = frame.feedRows.at(frame.feedStartIndex + clampedY - 1);
    if (row) selection.end = feedSelectionPoint(clampedX, row);
  }

  function updateComposerDragEnd(x: number, y: number, frame: Pick<OrbitalFrame, 'composerRegion'>) {
    if (!selection || selection.target !== 'composer') return;
    const cr = frame.composerRegion;
    const maxRow = Math.max(1, cr.rows.length);
    const clampedX = Math.max(cr.colStart, Math.min(x, cr.colEnd));
    const clampedY = Math.max(cr.topRow, Math.min(y, cr.bottomRow));
    selection.end = {
      x: clampedX,
      absRow: Math.max(1, Math.min(maxRow, composerScrollOffset + (clampedY - cr.topRow) + 1)),
    };
  }

  function resetFeedScroll() {
    feed.scrollOffset = 0;
    feed.scrollAnchor = undefined;
    feed.newFeedOutput = false;
  }

  function scrollBy(delta: number) {
    if (!viewport?.rows) return;
    const offset = Math.max(0, Math.min(viewport.maxOffset, feed.scrollOffset + delta));
    if (delta > 0 && offset === viewport.maxOffset) {
      if (!feed.scrollOffset && viewport.maxOffset === 0) feed.scrollAnchor = viewport.anchor;
      olderHistoryHandler?.();
    }
    if (offset === feed.scrollOffset) return;
    if (offset === 0) resetFeedScroll();
    else {
      const row = lastFrame?.feedRows.at(lastFrame.feedStartIndex + feed.scrollOffset - offset);
      feed.scrollOffset = offset;
      feed.scrollAnchor = row ? feedAnchor(row) : undefined;
    }
    renderNow();
  }

  function syncDragEdgeScroll(y: number) {
    if (!selection || !selection.dragging || selection.target !== 'feed' || !viewport?.rows) {
      clearDragScroll();
      return;
    }
    const atTopEdge = y <= 1 && feed.scrollOffset < viewport.maxOffset;
    const atBottomEdge = y >= viewport.rows && feed.scrollOffset > 0;
    if (!atTopEdge && !atBottomEdge) {
      clearDragScroll();
      return;
    }
    if (dragScrollTimer) return;
    dragScrollTimer = setInterval(() => {
      if (!selection || !selection.dragging || selection.target !== 'feed' || !viewport?.rows) {
        clearDragScroll();
        return;
      }
      const px = selection.pointerX;
      const py = selection.pointerY;
      if (py <= 1 && feed.scrollOffset < viewport.maxOffset) {
        scrollBy(1);
        if (lastFrame) updateFeedDragEnd(px, 1, lastFrame);
        renderNow();
      } else if (py >= viewport.rows && feed.scrollOffset > 0) {
        scrollBy(-1);
        if (lastFrame) updateFeedDragEnd(px, lastFrame.viewport.rows, lastFrame);
        renderNow();
      } else {
        clearDragScroll();
      }
    }, 80);
    dragScrollTimer.unref();
  }

  const keyboardInput = new PassThrough();
  readline.emitKeypressEvents(keyboardInput);
  const terminalInput = createTerminalInput(
    (text) => {
      if (left || exitRequested) return;
      const decoded = decodeKeySequence(text);
      if (decoded) {
        if (!decoded.release) onKeypress(decoded.text, decoded.key);
        return;
      }
      // Readline can emit the suffix of an unrecognized CSI sub-parameter as typed text.
      if (text.startsWith('\x1b[') && (text.includes(':') || /;\d{2,}[A-Z~]$/.test(text))) return;
      keyboardInput.write(text);
    },
    ({ x, y, direction }) => {
      if (left || exitRequested) return;
      if (!choicePicker && !approvalPrompt && !secretPrompt && !providerWizard) {
        const hit = lastFrame?.sidebarTargets.find(
          (t) => t.zone && t.row === y && x >= t.colStart && x <= t.colEnd,
        );
        if (hit) {
          sidebar.scroll(hit, direction);
          renderNow();
          return;
        }
      }
      if (sideQuestion) {
        const scroll = Math.max(
          0,
          Math.min(lastFrame?.sideQuestionMaxScroll ?? 0, sideQuestion.scroll + direction * 3),
        );
        if (scroll !== sideQuestion.scroll) {
          sideQuestion = { ...sideQuestion, scroll };
          renderNow();
        }
        return;
      }
      if (choicePicker) {
        const next = Math.max(
          0,
          Math.min(choicePicker.options.length - 1, choicePicker.selectedIndex + direction),
        );
        if (next !== choicePicker.selectedIndex) {
          choicePicker = { ...choicePicker, selectedIndex: next };
          previewChoice();
          renderNow();
        }
        return;
      }
      if (secretPrompt || providerWizard) return;
      if (viewport && x >= 1 && x <= viewport.columns && y >= 1 && y <= viewport.rows) {
        scrollBy(-direction * 3);
        if (selection?.target === 'feed' && selection.dragging && lastFrame) {
          updateFeedDragEnd(selection.pointerX, selection.pointerY, lastFrame);
          renderNow();
        }
        return;
      }
      if (
        lastFrame &&
        lastFrame.composerRegion.maxScroll > 0 &&
        y >= lastFrame.composerRegion.topRow &&
        y <= lastFrame.composerRegion.bottomRow
      ) {
        const next = Math.max(
          0,
          Math.min(lastFrame.composerRegion.maxScroll, composerScrollOffset + direction),
        );
        if (next !== composerScrollOffset) {
          composerScrollOffset = next;
          if (selection?.target === 'composer' && selection.dragging) {
            updateComposerDragEnd(selection.pointerX, selection.pointerY, lastFrame);
          }
          renderNow();
        }
      }
    },
    ({ kind, x, y }) => {
      if (left || exitRequested) return;
      if (choicePicker) {
        if (kind === 'down') {
          const target = lastFrame?.choiceTargets?.find(
            ({ row, colEnd }) => row === y && x >= 1 && x <= colEnd,
          );
          if (target) selectChoice(target.id);
        }
        return;
      }
      if (
        (sideQuestion && !sideQuestion.page) ||
        approvalPrompt ||
        secretPrompt ||
        providerWizard ||
        isPaletteVisible()
      )
        return;
      if (kind === 'down') {
        clearDragScroll();
        const latest = lastFrame?.latestTarget;
        if (latest && y === latest.row && x >= latest.colStart && x <= latest.colEnd) {
          selection = undefined;
          resetFeedScroll();
          renderNow();
          return;
        }
        const hit = lastFrame?.sidebarTargets.find(
          (target) => target.row === y && x >= target.colStart && x <= target.colEnd,
        );
        if (hit) {
          sidebarAction(hit);
          queueRender();
          return;
        }
        if (sideQuestion || sidebar.focus) return;
        if (
          lastFrame &&
          y >= 1 &&
          y <= lastFrame.selectionRows.length &&
          x >= 1 &&
          x <= lastFrame.viewport.columns
        ) {
          const row = lastFrame.feedRows.at(lastFrame.feedStartIndex + y - 1);
          if (!row) return;
          const point = feedSelectionPoint(x, row);
          selection = {
            target: 'feed',
            start: point,
            end: point,
            dragging: true,
            pointerX: x,
            pointerY: y,
          };
          return;
        }
        if (
          lastFrame &&
          lastFrame.composerRegion.rows.length > 0 &&
          y >= lastFrame.composerRegion.topRow &&
          y <= lastFrame.composerRegion.bottomRow
        ) {
          const cr = lastFrame.composerRegion;
          const clampedX = Math.max(cr.colStart, Math.min(x, cr.colEnd));
          const absRow = Math.max(1, Math.min(cr.rows.length, composerScrollOffset + (y - cr.topRow) + 1));
          selection = {
            target: 'composer',
            start: { x: clampedX, absRow },
            end: { x: clampedX, absRow },
            dragging: true,
            pointerX: x,
            pointerY: y,
          };
          return;
        }
        if (selection) {
          selection = undefined;
          renderNow();
        }
        return;
      }
      if (!selection || !selection.dragging || !lastFrame) return;
      selection.pointerX = x;
      selection.pointerY = y;
      if (selection.target === 'feed') {
        updateFeedDragEnd(x, y, lastFrame);
      } else {
        const cr = lastFrame.composerRegion;
        if (y < cr.topRow && composerScrollOffset > 0) {
          composerScrollOffset = Math.max(0, composerScrollOffset - 1);
        } else if (y > cr.bottomRow && composerScrollOffset < cr.maxScroll) {
          composerScrollOffset = Math.min(cr.maxScroll, composerScrollOffset + 1);
        }
        updateComposerDragEnd(x, y, lastFrame);
      }
      if (kind === 'drag') {
        syncDragEdgeScroll(y);
        renderNow();
        return;
      }
      clearDragScroll();
      selection.dragging = false;
      if (!selectionEndpoints(selection, lastFrame)) {
        selection = undefined;
        renderNow();
        return;
      }
      const text = selectedText(selection, lastFrame);
      if (selection.target === 'feed') selection.copiedText = text;
      renderNow();
      triggerCopySelection(text);
    },
    ({ kind, y }) => {
      if (left || exitRequested) return;
      if (
        kind !== 'down' ||
        sideQuestion ||
        approvalPrompt ||
        choicePicker ||
        secretPrompt ||
        providerWizard ||
        isPaletteVisible()
      )
        return;
      clearDragScroll();
      if (selection && lastFrame) {
        const text = selectedText(selection, lastFrame);
        selection = undefined;
        if (text.trim()) {
          triggerCopySelection(text);
        } else {
          renderNow();
        }
        return;
      }
      if (
        lastFrame &&
        y >= lastFrame.composerRegion.topRow &&
        y <= lastFrame.composerRegion.bottomRow &&
        buffer.length > 0
      ) {
        triggerCopySelection(drafts.expand(buffer));
      }
    },
    () => onKeypress(undefined, { name: 'escape', sequence: '\x1b' }),
  );

  function stopMouseReporting() {
    if (!mouseReporting) return;
    mouseReporting = false;
    stdout.write('\x1b[?1002l\x1b[?1006l');
  }

  function restoreTerminal() {
    if (terminalRestored) return;
    terminalRestored = true;
    stopSpinner();
    feedLayout.cancelReflow();
    if (pendingRender) {
      clearImmediate(pendingRender);
      pendingRender = undefined;
    }
    stdout.off('drain', onOutputDrain);
    waitingForDrain = false;
    renderAfterDrain = false;
    const keyboard = restoreKeyboard;
    restoreKeyboard = '';
    try {
      stopMouseReporting();
    } finally {
      try {
        if (stdin.isTTY) stdin.setRawMode(wasRaw);
      } finally {
        // Control sequences must be submitted in order even when drawing is paused.
        const resetColors = windowTheme ? resetWindowColors : '';
        windowTheme = undefined;
        stdout.write(`${keyboard}\x1b[?7h\x1b[?2004l\x1b[?25h\x1b]8;;\x1b\\\x1b[0m\x1b[?1049l${resetColors}`);
      }
    }
  }

  function restoreOnSignal(signal: NodeJS.Signals) {
    process.off('exit', restoreTerminal);
    try {
      restoreTerminal();
    } finally {
      // The one-time listener is gone. Preserve the signal's normal exit status.
      process.kill(process.pid, signal);
    }
  }

  function stopSpinner() {
    if (spinTimer) clearInterval(spinTimer);
    spinTimer = undefined;
    frameInterval = undefined;
  }

  function syncSpinner(animation: FrameAnimation) {
    const welcomeMoving = animation.welcome && !animation.overlay && welcome?.feed === feed;
    const overlayMoving =
      animation.overlay &&
      (providerWizard?.isAnimating() || (sideQuestion && sideQuestion.result === undefined));
    const elapsedTimeVisible =
      animation.activity &&
      (telemetry.runStartedAt !== undefined ||
        telemetry.thinking !== undefined ||
        Object.values(telemetry.liveAgents ?? {}).some((agent) => agent.requestStartedAt !== undefined));
    const interval = reducedMotion
      ? elapsedTimeVisible || animation.connection
        ? 1_000
        : undefined
      : animation.activity || overlayMoving
        ? spinnerFrameMs
        : welcomeMoving || animation.connection
          ? welcomeFrameMs
          : undefined;
    if (interval === frameInterval) return;
    stopSpinner();
    if (interval === undefined) return;
    frameInterval = interval;
    spinTimer = setInterval(() => {
      if (!reducedMotion) spinnerFrame = (spinnerFrame + 1) % 1000000;
      renderNow();
    }, interval);
    spinTimer.unref();
  }

  function requestExit(): boolean {
    if (!exitHandler) return false;
    if (!exitRequested) {
      exitRequested = true;
      submissionQueue.length = 0;
      exitHandler();
    }
    return true;
  }

  const emitSubmission = (value: string | null) => {
    if (exitRequested) return;
    if (value !== null && /^\/(?:exit|quit)(?:\s|$)/i.test(value.trim()) && requestExit()) return;
    if (feed.scrollOffset > 0 && (isPrompt(value) || /^\s*\/steer(?:\s|$)/i.test(value ?? ''))) {
      resetFeedScroll();
      renderNow();
    }
    if (
      value !== null &&
      immediateHandler &&
      isImmediateSlashCommand(value, telemetry.activeRun) &&
      immediateHandler(value) !== false
    )
      return;
    if (value !== null) {
      if (value.trim()) rememberPrompt(value);
    }
    if (value !== null && navigationHandler?.(value)) return;
    if (submissionWaiter && !steeringQueuedPrompt) {
      const resolve = submissionWaiter;
      submissionWaiter = undefined;
      resolve(value);
    } else {
      submissionQueue.push(value);
      if (telemetry.hostPhase === 'connecting' || telemetry.startupSelection) queueRender();
      if (value?.trim() && (telemetry.activeRun || telemetry.thinking)) {
        if (!isPrompt(value)) statusHint = '命令已加入队列，当前任务暂停或结束后执行';
        renderNow();
      }
    }
  };

  let runGeneration = 0;
  function closeSideQuestion() {
    reviewing = false;
    selectedFile = undefined;
    if (!sideRequest && !sideQuestion) return;
    sideRequest?.abort();
    sideRequest = undefined;
    sideQuestion = undefined;
    renderNow();
  }

  function showInfoOverlayImpl(
    title: string,
    load: (signal: AbortSignal) => Promise<string>,
    subtitle?: string,
    loadingLabel?: string,
  ) {
    if (!title.startsWith('工作区改动')) {
      reviewing = false;
      selectedFile = undefined;
    }
    sideRequest?.abort();
    clearDragScroll();
    selection = undefined;
    const request = new AbortController();
    sideRequest = request;
    sideQuestion = {
      title,
      ...(/^(用量统计|工作区改动|执行记录|\/)/.test(title) ? { page: true } : {}),
      ...(subtitle ? { question: subtitle } : {}),
      ...(loadingLabel ? { loadingLabel } : {}),
      scroll: 0,
    };
    renderNow();
    void load(request.signal).then(
      (answer) => finish(answer),
      (error: unknown) => finish(error instanceof Error ? error.message : String(error)),
    );
    function finish(result: string) {
      if (sideRequest !== request || !sideQuestion) return;
      sideQuestion = { ...sideQuestion, result };
      renderNow();
    }
  }

  function rememberPrompt(text: string) {
    if (history.at(-1) !== text) {
      history.push(text);
      if (history.length > 200) history.shift();
    }
    historyIndex = history.length;
    draftBeforeHistory = '';
  }

  function withdrawPrompt(text: string) {
    if (!buffer) {
      showSteerResult('withdrawn');
      insertText(text);
    } else {
      rememberPrompt(text);
      showSteerResult('history');
      renderNow();
    }
  }

  function withdrawSteering() {
    const pending = pendingSteers.at(-1);
    if (pending) {
      // Once dispatched, keep waiting for the real receipt. An aborted
      // client wait would not tell us whether the Host accepted this text.
      pending.abort();
      renderNow();
      return true;
    }
    if ((!telemetry.activeRun && !telemetry.thinking) || telemetry.startupSelection) return false;
    const q = remoteQueue;
    const row = q?.list()[0];
    if (q && row && !submissionQueue.some(isPrompt)) {
      void q
        .remove(row.id)
        .then((ok) => {
          if (ok && q === remoteQueue && !left) withdrawPrompt(row.text);
          queueRender();
        })
        .catch(queueError);
      return true;
    }
    if (receipt && !submissionQueue.some(isPrompt)) {
      const current = receipt;
      receipt = undefined;
      const control = new AbortController();
      control.abort();
      pendingSteers.push(control);
      renderNow();
      void current
        .recall()
        .then((ok) => {
          if (left) return;
          if (ok) withdrawPrompt(current.text);
          else showSteerResult('accepted');
        })
        .catch(queueError)
        .finally(() => {
          pendingSteers.splice(pendingSteers.indexOf(control), 1);
          queueRender();
        });
      return true;
    }
    const index = submissionQueue.findIndex(isPrompt);
    if (index < 0) return false;
    withdrawPrompt(submissionQueue.splice(index, 1)[0]!);
    return true;
  }

  function steerSubmission() {
    if (!steerHandler || telemetry.startupSelection) return;
    const draft = drafts.expand(buffer);
    const queueIndex = draft.trim() ? -1 : submissionQueue.findIndex(isPrompt);
    if (queueIndex >= 0 && steeringQueuedPrompt) return;
    const text = draft.trim() ? draft : submissionQueue[queueIndex];
    if (!text) return;
    resetFeedScroll();
    const controller = new AbortController();
    pendingSteers.push(controller);
    if (queueIndex >= 0) {
      steeringQueuedPrompt = true;
      submissionQueue.splice(queueIndex, 1);
    } else resetBuffer();
    renderNow();
    void steerHandler(text, controller.signal)
      .catch(() => 'unknown' as const)
      .then((accepted) => {
        pendingSteers.splice(pendingSteers.indexOf(controller), 1);
        if (queueIndex >= 0) steeringQueuedPrompt = false;
        if (left) return;
        if (accepted === 'unknown') {
          // A lost acknowledgement must never turn into an automatic retry.
          rememberPrompt(text);
          showSteerResult('unknown');
        } else if (accepted) {
          rememberPrompt(text);
          if (typeof accepted === 'function' && telemetry.activeRun) receipt = { text, recall: accepted };
          if (!submissionWaiter && (telemetry.activeRun || telemetry.thinking)) showSteerResult('accepted');
        } else if (controller.signal.aborted || queueIndex < 0) {
          withdrawPrompt(text);
        } else {
          submissionQueue.splice(queueIndex, 0, text);
          if (!submissionWaiter && (telemetry.activeRun || telemetry.thinking)) showSteerResult('returned');
        }
        // A finished Run may already be waiting for the next submission.
        if (queueIndex >= 0 && submissionWaiter && submissionQueue.length > 0) {
          const resolve = submissionWaiter;
          submissionWaiter = undefined;
          resolve(submissionQueue.shift()!);
        }
        renderNow();
      });
  }

  const composerInnerWidth = () => Math.max(4, terminalColumns() - 8);
  const syncComposerScrollToCursor = () => {
    cursor = normalizeCursorOffset(buffer, cursor);
    followComposerCursor = true;
  };

  const moveCursorVertical = (direction: -1 | 1): boolean => {
    if (!buffer.length) return false;
    const visualLines = composerLayout.rows(buffer, composerInnerWidth());
    const active = locateCursor(visualLines, cursor);
    const targetRow = active.row + direction;
    if (targetRow < 0 || targetRow >= visualLines.length) return false;
    cursor = offsetAtColumn(visualLines[targetRow]!, active.col);
    syncComposerScrollToCursor();
    return true;
  };

  const resetPalette = () => {
    paletteDismissed = false;
    paletteIndex = 0;
    paletteNavigated = false;
  };

  const resetBuffer = () => {
    drafts.clearUndo();
    drafts.prune('');
    buffer = '';
    composerLayout.rows(buffer, composerInnerWidth());
    cursor = 0;
    composerScrollOffset = 0;
    resetPalette();
  };

  const applyPaletteEdit = (text: string) => {
    buffer = text;
    cursor = buffer.length;
    resetPalette();
    renderNow();
  };

  const disarmCtrlC = () => {
    ctrlCArmed = false;
    if (ctrlCTimer) {
      clearTimeout(ctrlCTimer);
      ctrlCTimer = undefined;
    }
  };

  const onResize = () => {
    const previous = painted;
    painted = undefined;
    clearDragScroll();
    if (selection?.target === 'composer') selection = undefined;
    followComposerCursor = true;
    // The terminal can ask for a redraw with no geometry change. Genuine resize bursts use the latest dimensions.
    if (previous?.cols === terminalColumns() && previous.rows === Math.max(1, stdout.rows ?? 30)) renderNow();
    else {
      feedLayout.cancelReflow();
      queueRender();
    }
  };

  const onKeypress = (str: string | undefined, key: readline.Key) => {
    if (!entered || left || exitRequested) return;
    if (key.name !== 'escape') lastEscape = 0;
    if (key.name === 'paste-start') {
      paste = '';
      return;
    }
    if (paste !== undefined) {
      if (key.name === 'paste-end') {
        const content = paste;
        paste = undefined;
        if (providerWizard) providerWizard.handlePaste(content);
        else if (secretPrompt) appendSecret(content);
        else if (sidebar.focus && !approvalPrompt && !choicePicker) {
          sidebar.type(sidebar.filter + content);
          renderNow();
        } else if (
          !sideQuestion &&
          !choicePicker &&
          (!approvalPrompt ||
            (telemetry.activeRun && isReconciliationCommand(content)) ||
            (telemetry.operatorRequests?.length &&
              (isSlashDraft(buffer) || isOperatorResponseCommand(content))))
        )
          insertText(drafts.fold(cleanDraftText(content)));
      } else if (str) paste += str;
      return;
    }
    clearDragScroll();
    const hadSelection = Boolean(selection);
    selection = undefined;
    if (!(key.ctrl && key.name === 'c')) {
      disarmCtrlC();
    }
    statusHint = undefined;
    clearSteerResult();

    if (providerWizard) {
      providerWizard.handleKey(str, key);
      return;
    }

    if (secretPrompt) {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        settleSecret(null);
      } else if (key.name === 'return' || key.name === 'enter') {
        settleSecret(secretPrompt.value);
      } else if (key.name === 'backspace') {
        secretPrompt.value = secretPrompt.value.slice(
          0,
          prevCharOffset(secretPrompt.value, secretPrompt.value.length),
        );
        queueRender();
      } else if (str && !key.ctrl && !key.meta) {
        appendSecret(str);
      }
      return;
    }

    if (choicePicker) {
      if (searchKey(str, key)) return;
      const { options, selectedIndex } = choicePicker;
      if ((key.name === 'up' || key.name === 'down') && options.length) {
        const direction = key.name === 'up' ? -1 : 1;
        choicePicker = {
          ...choicePicker,
          selectedIndex: (selectedIndex + direction + options.length) % options.length,
        };
        previewChoice();
        renderNow();
      } else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        settleChoice(null);
      } else if (key.name === 'return' || key.name === 'enter') {
        const selected = options[selectedIndex];
        if (key.ctrl) settleChoice(null);
        else if (selected) selectChoice(selected.id);
      }
      return;
    }

    if (sidebar.focus && !approvalWaiter) {
      if (key.ctrl && key.name === 'b') {
        sidebar.close();
        renderNow();
        return;
      }
      if (!key.ctrl) {
        onSidebarKey(key.name ?? '', key.meta ? '' : (str ?? ''));
        return;
      }
    }
    if (sideQuestion) {
      if (reviewing && key.ctrl && key.name === 't') {
        closeSideQuestion();
        return;
      }
      if (
        reviewing &&
        (key.name === 'left' || key.name === 'right' || key.name === 'home' || key.name === 'end')
      ) {
        const pos = changed.findIndex((f) => f.path === selectedFile);
        const next =
          key.name === 'home'
            ? 0
            : key.name === 'end'
              ? changed.length - 1
              : pos + (key.name === 'right' ? 1 : -1);
        const file = changed[next];
        if (file) showFile(file);
        return;
      }
      if (key.name === 'escape' || key.name === 'return' || key.name === 'enter' || str === 'q') {
        closeSideQuestion();
        return;
      }
      if (key.name === 'space') {
        const maxScroll = lastFrame?.sideQuestionMaxScroll ?? 0;
        if (sideQuestion.scroll < maxScroll) {
          sideQuestion = { ...sideQuestion, scroll: Math.min(maxScroll, sideQuestion.scroll + 6) };
          renderNow();
        } else {
          closeSideQuestion();
        }
        return;
      }
      if (str === 'c' || (key.ctrl && key.name === 'y')) {
        if (sideQuestion.result) triggerCopySelection(sideQuestion.result);
        return;
      }
      if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
        const delta = key.name === 'up' ? -1 : key.name === 'down' ? 1 : key.name === 'pageup' ? -6 : 6;
        const scroll = Math.max(
          0,
          Math.min(lastFrame?.sideQuestionMaxScroll ?? 0, sideQuestion.scroll + delta),
        );
        sideQuestion = { ...sideQuestion, scroll };
        renderNow();
        return;
      }
      if (!(key.ctrl && ['c', 'b', 't', 'o'].includes(key.name ?? ''))) return;
    }

    if (!approvalWaiter && key.ctrl && key.name === 'c' && telemetry.activeRun && detachHandler) {
      disarmCtrlC();
      detachHandler();
      return;
    }

    if (approvalWaiter) {
      if (key.ctrl && key.name === 'c') {
        const resolve = approvalWaiter;
        approvalWaiter = undefined;
        approvalPrompt = undefined;
        renderNow();
        resolve(null);
        return;
      }
      const ch = (str ?? '').trim().toLowerCase();
      if (!isSlashDraft(buffer) && (ch === 'y' || ch === 'n' || ch === 'd')) {
        const resolve = approvalWaiter;
        approvalWaiter = undefined;
        approvalPrompt = undefined;
        renderNow();
        resolve(ch);
        return;
      }
    }

    if (key.ctrl && key.name === 'b') {
      const cols = terminalColumns();
      if (cols < 100 && overview() && !approvalWaiter) {
        sidebar.open('agents');
        renderNow();
        return;
      }
      if (cols < 100) {
        statusHint = `当前终端宽度 ${cols} 列，需至少 100 列才可显示侧栏`;
        renderNow();
        return;
      }
      const nextShow = !lastFrame?.sidebarNavigation && !sidebar.section('agents');
      telemetry = { ...telemetry, showSidebar: nextShow, sidebarPinnedOff: !nextShow };
      if (!nextShow) focusArea = 'composer';
      renderNow();
      return;
    }

    if (!approvalWaiter && key.ctrl && key.name && ['r', 'p', 't', 'f'].includes(key.name)) {
      void openFinder(key.name);
      return;
    }
    if (key.ctrl && key.name === 'o') {
      showDetails = !showDetails;
      renderNow();
      return;
    }

    if (key.name === 'pageup') {
      const step = Math.max(3, Math.floor((stdout.rows ?? 30) / 3));
      scrollBy(step);
      return;
    }

    if (key.name === 'pagedown') {
      const step = Math.max(3, Math.floor((stdout.rows ?? 30) / 3));
      scrollBy(-step);
      return;
    }

    if (key.ctrl && key.name === 'y') {
      if (buffer.length > 0) {
        triggerCopySelection(drafts.expand(buffer));
      }
      return;
    }

    if (approvalWaiter && !(telemetry.operatorRequests?.length && (str === '/' || isSlashDraft(buffer))))
      return;

    if (key.ctrl && key.name === 'c') {
      if (telemetry.activeRun) {
        disarmCtrlC();
      } else if (buffer.length > 0) {
        disarmCtrlC();
        resetBuffer();
        renderNow();
      } else if (ctrlCArmed) {
        disarmCtrlC();
        if (!requestExit()) emitSubmission(null);
      } else {
        disarmCtrlC();
        ctrlCArmed = true;
        const hint = '再按一次 Ctrl+C 退出（或输入 /exit）';
        statusHint = hint;
        ctrlCTimer = setTimeout(() => {
          ctrlCTimer = undefined;
          ctrlCArmed = false;
          if (statusHint === hint) {
            statusHint = undefined;
            renderNow();
          }
        }, 2000);
        ctrlCTimer.unref();
        renderNow();
      }
      return;
    }

    const palette = getPaletteState();
    const selectionInPalette = paletteSelection(palette, paletteIndex);
    if ((key.ctrl || key.meta) && (key.name === 'home' || key.name === 'end')) {
      if (key.name === 'home') scrollBy(Infinity);
      else {
        resetFeedScroll();
        renderNow();
      }
      return;
    }

    if (focusArea === 'sidebar') {
      const navigation = lastFrame?.sidebarNavigation;
      if (!navigation || key.name === 'escape' || key.name === 'left') {
        focusArea = 'composer';
        renderNow();
        return;
      }
      const { memberIds, selectedIndex } = navigation;
      if (key.name === 'up' || key.name === 'down') {
        const direction = key.name === 'up' ? -1 : 1;
        const nextIndex = (selectedIndex + direction + memberIds.length) % memberIds.length;
        focusedSatelliteId = memberIds[nextIndex];
        renderNow();
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        const selected = memberIds[selectedIndex];
        focusArea = 'composer';
        if (selected) selectSatelliteHandler?.(selected);
        queueRender();
        return;
      }
      return;
    }

    if (key.name === 'escape') {
      if (palette) {
        paletteDismissed = true;
        renderNow();
      } else if (hadSelection) {
        renderNow();
      } else if (telemetry.pendingSatellite || (telemetry.teamMember && telemetry.teamMember !== 'main')) {
        selectSatelliteHandler?.('main');
      } else if (buffer.length === 0 && feed.scrollOffset > 0) {
        resetFeedScroll();
        renderNow();
      } else if (telemetry.startupSelection && submissionQueue.slice(startupQueueStart).some(isPrompt)) {
        const index = submissionQueue.findIndex((value, i) => i >= startupQueueStart && isPrompt(value));
        const removed = submissionQueue.splice(index, 1)[0]!;
        if (!buffer.length) insertText(removed);
        else statusHint = '已撤回，可从输入历史找回。';
        renderNow();
      } else if (!telemetry.activeRun && !telemetry.thinking && buffer && !telemetry.startupDraft) {
        const now = Date.now();
        if (now - lastEscape < 450) {
          rememberPrompt(drafts.expand(buffer));
          resetBuffer();
          lastEscape = 0;
          renderNow();
        } else lastEscape = now;
      } else if (withdrawSteering()) {
        return;
      } else if (overview() && telemetry.activeRun && !telemetry.startupDraft && !approvalWaiter) {
        const generation = runGeneration;
        if (!buffer)
          void promptChoice({
            title: '停止整个 Run？',
            subtitle: '所有正在执行的 Agent 都会收到取消请求。',
            options: [
              { id: 'continue', label: '继续运行' },
              { id: 'stop', label: '停止整个 Run' },
            ],
          }).then((answer) => {
            if (answer === 'stop' && !left && telemetry.activeRun && generation === runGeneration)
              interruptHandler?.();
          });
      } else if (telemetry.activeRun || telemetry.startupDraft) interruptHandler?.();
      return;
    }

    if (
      (telemetry.pendingSatellite || telemetry.reconnecting) &&
      ['return', 'enter', 'tab'].includes(key.name ?? '')
    ) {
      statusHint = telemetry.reconnecting ? '连接恢复后可发送' : '正在切换 Agent，草稿已保留';
      renderNow();
      return;
    }
    if (key.name === 'tab') {
      if (
        !approvalWaiter &&
        !telemetry.startupSelection &&
        (telemetry.activeRun || telemetry.thinking) &&
        isPrompt(buffer)
      ) {
        queueLater();
        return;
      }
      const action = palette && resolvePaletteAction(palette, paletteIndex, 'tab', paletteNavigated);
      if (action?.kind === 'edit') applyPaletteEdit(action.text);
      return;
    }

    if (key.ctrl && key.name === 's') {
      setDraft(drafts.swap(buffer, cursor));
      return;
    }
    if (key.ctrl && key.name === 'g') {
      editOutside();
      return;
    }
    if (key.ctrl && key.name === 'z') {
      const previous = drafts.undo();
      if (previous) {
        buffer = previous.text;
        cursor = previous.cursor;
        resetPalette();
        syncComposerScrollToCursor();
        renderNow();
      }
      return;
    }
    const enter = key.name === 'return' || key.name === 'enter';
    if (enter && key.shift) {
      insertText('\n');
      return;
    }
    if (enter && key.meta) return;
    if (enter && key.ctrl && (telemetry.activeRun || telemetry.thinking)) {
      const q = remoteQueue;
      if (!buffer && !submissionQueue.some(isPrompt) && q?.list().length) {
        const first = q.list()[0]!;
        void q
          .remove(first.id)
          .then((ok) => {
            if (!ok || left) return;
            if (q !== remoteQueue || buffer || !telemetry.activeRun) {
              withdrawPrompt(first.text);
              return;
            }
            buffer = first.text;
            cursor = buffer.length;
            steerSubmission();
          })
          .catch(queueError);
        return;
      }
      steerSubmission();
      return;
    }
    if (key.sequence === '\n' || (key.ctrl && key.name === 'j')) {
      insertText('\n');
      return;
    }
    if (enter) {
      if (cursor === buffer.length && buffer.endsWith('\\')) {
        buffer = composerLayout.edit(buffer, buffer.length - 1, buffer.length, '\n');
        cursor = buffer.length;
        syncComposerScrollToCursor();
        resetPalette();
        renderNow();
        return;
      }
      const action =
        palette && (paletteNavigated || !isImmediateSlashCommand(buffer, telemetry.activeRun))
          ? resolvePaletteAction(palette, paletteIndex, 'enter', paletteNavigated)
          : undefined;
      if (action?.kind === 'edit' && !isSubmenu(action.text)) {
        applyPaletteEdit(action.text);
        return;
      }
      const submitted =
        !paletteNavigated && /^\/theme(?:\s|$)/i.test(buffer) ? buffer : (action?.text ?? buffer);
      if (!submitted.trim()) return;
      if (
        !approvalWaiter &&
        !telemetry.startupSelection &&
        (telemetry.activeRun || telemetry.thinking) &&
        steerHandler &&
        isPrompt(submitted)
      ) {
        steerSubmission();
        return;
      }
      const full = drafts.expand(submitted);
      resetBuffer();
      renderNow();
      dispatchCommand(full, !!action && palette?.kind === 'args');
      return;
    }

    if (key.name === 'up') {
      if (selectionInPalette.count > 0) {
        const { index, count } = selectionInPalette;
        paletteIndex = (index - 1 + count) % count;
        paletteNavigated = true;
        renderNow();
        return;
      }
      if (moveCursorVertical(-1)) {
        renderNow();
        return;
      }
      if (!buffer && (telemetry.startupDraft || telemetry.startupSelection)) {
        if (telemetry.startupDraft) {
          interruptHandler?.();
          return;
        }
        const index = submissionQueue.findIndex((value, i) => i >= startupQueueStart && isPrompt(value));
        if (index >= 0) {
          insertText(submissionQueue.splice(index, 1)[0]!);
          return;
        }
      }
      if (!buffer && (remoteQueue?.list().length || submissionQueue.some(isPrompt)) && withdrawSteering())
        return;
      if (history.length > 0 && historyIndex > 0) {
        if (historyIndex === history.length) draftBeforeHistory = buffer;
        historyIndex--;
        buffer = history[historyIndex]!;
        cursor = buffer.length;
        syncComposerScrollToCursor();
        paletteDismissed = true;
        paletteNavigated = false;
        renderNow();
      }
      return;
    }

    if (key.name === 'down') {
      if (selectionInPalette.count > 0) {
        paletteIndex = (selectionInPalette.index + 1) % selectionInPalette.count;
        paletteNavigated = true;
        renderNow();
        return;
      }
      if (moveCursorVertical(1)) {
        renderNow();
        return;
      }
      if (historyIndex < history.length) {
        historyIndex++;
        buffer = historyIndex === history.length ? draftBeforeHistory : history[historyIndex]!;
        cursor = buffer.length;
        syncComposerScrollToCursor();
        paletteDismissed = true;
        paletteNavigated = false;
        renderNow();
      }
      return;
    }

    if (key.name === 'backspace' || key.name === 'delete') {
      const folded = drafts.removePaste(buffer, cursor, key.name === 'backspace');
      if (folded) {
        setDraft(folded);
        return;
      }
    }
    if (
      key.name === 'backspace' ||
      key.name === 'delete' ||
      (key.ctrl && (key.name === 'u' || key.name === 'w'))
    )
      drafts.remember(buffer, cursor);
    if (key.name === 'backspace') {
      if (cursor > 0) {
        const prev = key.ctrl ? prevWordOffset(buffer, cursor) : prevCharOffset(buffer, cursor);
        buffer = composerLayout.edit(buffer, prev, cursor, '');
        cursor = prev;
        syncComposerScrollToCursor();
        resetPalette();
        renderNow();
      }
      return;
    }

    if (key.name === 'delete') {
      if (cursor < buffer.length) {
        const next = drafts.snap(buffer, nextCharOffset(buffer, cursor), false);
        buffer = composerLayout.edit(buffer, cursor, next, '');
        syncComposerScrollToCursor();
        resetPalette();
        renderNow();
      }
      return;
    }

    if (key.ctrl && key.name === 'a') {
      cursor = 0;
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (key.ctrl && key.name === 'e') {
      cursor = buffer.length;
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (key.ctrl && key.name === 'u') {
      buffer = composerLayout.edit(buffer, 0, drafts.snap(buffer, cursor, false), '');
      cursor = 0;
      syncComposerScrollToCursor();
      resetPalette();
      renderNow();
      return;
    }

    if (key.ctrl && key.name === 'w') {
      const prev = drafts.snap(buffer, prevWordOffset(buffer, cursor), true);
      buffer = composerLayout.edit(buffer, prev, cursor, '');
      cursor = prev;
      syncComposerScrollToCursor();
      resetPalette();
      renderNow();
      return;
    }

    if (key.name === 'left') {
      cursor = drafts.snap(
        buffer,
        key.ctrl ? prevWordOffset(buffer, cursor) : prevCharOffset(buffer, cursor),
        true,
      );
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (key.name === 'right') {
      if (!buffer && overview() && !approvalWaiter) {
        telemetry = { ...telemetry, showSidebar: true, sidebarPinnedOff: false };
        sidebar.open('agents');
        renderNow();
        return;
      }
      if (buffer.length === 0 && lastFrame?.sidebarNavigation) {
        focusArea = 'sidebar';
        focusedSatelliteId = telemetry.teamMember ?? 'main';
        renderNow();
        return;
      }
      cursor = key.ctrl
        ? cursor + (buffer.slice(cursor).match(/^\s*\S+/u)?.[0].length ?? buffer.length - cursor)
        : nextCharOffset(buffer, cursor);
      cursor = drafts.snap(buffer, cursor, false);
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (key.name === 'home') {
      cursor = 0;
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (key.name === 'end') {
      if (!buffer.length && !palette && !hadSelection && feed.scrollOffset > 0) resetFeedScroll();
      cursor = buffer.length;
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (str && !key.ctrl && !key.meta) {
      const normalized = str.replace(/\r\n?/g, '\n');
      if ([...normalized].some((ch) => (ch.codePointAt(0) ?? 0) >= 0x20 || ch === '\n')) {
        insertText(normalized);
      }
    }
  };

  function insertText(text: string) {
    cursor = drafts.snap(buffer, cursor, false);
    drafts.remember(buffer, cursor);
    buffer = composerLayout.edit(buffer, cursor, cursor, text);
    cursor += text.length;
    syncComposerScrollToCursor();
    resetPalette();
    renderNow();
  }

  function runThemeCommand(arg: string) {
    const colors = terminalColorEnabled(telemetry.color);
    if (arg.toLowerCase() === 'list' && colors) {
      const prompt = themes.choices();
      selection = undefined;
      clearDragScroll();
      previewingTheme = true;
      choicePicker = {
        ...prompt,
        selectedIndex: Math.max(
          0,
          prompt.options.findIndex((option) => option.current),
        ),
      };
      return;
    }
    try {
      const result = themes.command(arg, colors);
      if (result instanceof Promise) {
        void result
          .then(
            (message) => {
              statusHint = message;
            },
            (error) => {
              statusHint = themeError(error);
            },
          )
          .then(queueRender);
      } else statusHint = result;
    } catch (error) {
      statusHint = themeError(error);
    }
  }

  function previewChoice() {
    if (!previewingTheme || !choicePicker) return;
    try {
      themes.previewTheme(choicePicker.options[choicePicker.selectedIndex]!.id);
      statusHint = undefined;
    } catch (error) {
      statusHint = themeError(error);
    }
  }

  function settleChoice(selected: string | null): void {
    if (previewingTheme) {
      previewingTheme = false;
      choicePicker = undefined;
      statusHint = undefined;
      try {
        themes.finishPreview(selected);
      } catch (error) {
        statusHint = themeError(error);
      }
      if (!left) renderNow();
      return;
    }
    if (resumePicker) {
      closeResumePicker()?.resolve(selected === null ? null : { kind: 'selected', id: selected });
      return;
    }
    finder = undefined;
    const resolve = choiceWaiter;
    choiceWaiter = undefined;
    choicePicker = undefined;
    resolve?.(selected);
    if (!left) queueRender();
  }

  function closeResumePicker() {
    const picker = resumePicker;
    if (!picker) return undefined;
    resumePicker = undefined;
    choicePicker = undefined;
    picker.abort.abort();
    if (!left) queueRender();
    return picker;
  }

  function selectChoice(id: string): void {
    if (resumePicker) {
      if (!choicePicker) return;
      const index = choicePicker.options.findIndex((option) => option.id === id);
      if (index < 0) return;
      if (id === MORE_RESUME_SESSIONS) {
        if (choicePicker.loading) return;
        choicePicker = { ...choicePicker, selectedIndex: index, loading: true };
        renderNow();
        void loadResumeSessionPage();
        return;
      }
    }
    settleChoice(id);
  }

  async function loadResumeSessionPage(): Promise<void> {
    const picker = resumePicker;
    if (!picker) return;
    try {
      const page = await picker.load(picker.abort.signal);
      if (resumePicker !== picker || !choicePicker) return;
      if (page.kind === 'resume-run') {
        closeResumePicker()?.resolve({ kind: 'resume-run' });
      } else if (page.kind !== 'page') {
        closeResumePicker()?.resolve(null);
      } else if (!page.sessions.length) {
        closeResumePicker()?.resolve({ kind: 'empty' });
      } else {
        const previousIndex = choicePicker.selectedIndex;
        const previousId = choicePicker.options[previousIndex]?.id;
        const options = page.sessions.map((item) => {
          const mode = item.modeRef?.replace(/@\d+$/, '') ?? 'default';
          return {
            id: item.id,
            label: (item.firstUserMessage || item.title || '未命名会话').replace(/\s+/g, ' ').trim(),
            meta: `${formatPickerTime(item.updatedAt)} [${mode}] (${item.latestRunStatus ?? item.status})`,
          };
        });
        const choices = page.canLoadMore
          ? [...options, { id: MORE_RESUME_SESSIONS, label: '加载更早的会话' }]
          : options;
        const index = choices.findIndex((option) => option.id === previousId);
        choicePicker = {
          title: choicePicker.title,
          options: choices,
          selectedIndex: index === -1 ? Math.min(previousIndex, choices.length - 1) : index,
        };
        renderNow();
      }
    } catch (error) {
      if (resumePicker === picker) closeResumePicker()?.reject(error);
    }
  }

  function promptChoice(prompt: ChoicePrompt): Promise<string | null> {
    if (left || choicePicker || secretPrompt || providerWizard || !prompt.options.length)
      return Promise.resolve(null);
    clearDragScroll();
    selection = undefined;
    choicePicker = {
      ...prompt,
      selectedIndex: Math.max(
        0,
        prompt.options.findIndex((option) => option.current),
      ),
    };
    return new Promise((resolve) => {
      choiceWaiter = resolve;
      renderNow();
    });
  }

  function appendSecret(text: string): void {
    if (!secretPrompt) return;
    secretPrompt.value += text.replace(/[\p{Cc}\p{Cf}]/gu, '');
    queueRender();
  }

  function settleSecret(value: string | null): void {
    const prompt = secretPrompt;
    secretPrompt = undefined;
    if (prompt) {
      prompt.value = '';
      prompt.resolve(value);
      queueRender();
    }
  }

  function finishTerminalHandoff() {
    stdin.off('data', terminalInput.write);
    keyboardInput.off('keypress', onKeypress);
    terminalInput.reset();
    paste = undefined;
    process.off('exit', restoreTerminal);
    for (const signal of terminalSignals) process.off(signal, restoreOnSignal);
    try {
      restoreTerminal();
    } finally {
      stdin.pause();
      if (typeof stdin.unref === 'function') stdin.unref();
    }
  }

  return {
    enter() {
      if ((entered && !left) || terminalHandoff) return;
      entered = true;
      left = false;
      terminalRestored = false;
      exitRequested = false;
      painted = undefined;
      welcome = reducedMotion ? undefined : { feed, startedAt: Date.now() };
      wasRaw = Boolean(stdin.isRaw);
      let keyboard = '';
      process.once('exit', restoreTerminal);
      if (stdin.isTTY) {
        stdin.setRawMode(true);
        if (stdout.isTTY && process.env.TERM !== 'dumb') {
          const kitty =
            Boolean(process.env.KITTY_WINDOW_ID) ||
            /kitty|foot|ghostty|wezterm/i.test(`${process.env.TERM ?? ''} ${process.env.TERM_PROGRAM ?? ''}`);
          restoreKeyboard = kitty ? '\x1b[<u' : '\x1b[>4;0m\x1b[>4m';
          keyboard = kitty ? '\x1b[>1u' : '\x1b[>4;2m';
        }
        if (process.platform !== 'win32') {
          for (const signal of terminalSignals) {
            if (!process.listenerCount(signal)) process.once(signal, restoreOnSignal);
          }
        }
      }
      keyboardInput.on('keypress', onKeypress);
      stdin.on('data', terminalInput.write);
      stdin.resume();
      stdout.on('resize', onResize);
      mouseReporting = true;
      if (showChanges() && telemetry.hostPhase !== 'connecting') changes.schedule();
      writeFrameOutput(`\x1b[?1049h\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[?25h${keyboard}`);
      renderNow();
    },

    showWorkspaceDiff: openDiff,
    leave() {
      if (!entered || left) return terminalHandoff;
      left = true;
      changes.stop();
      clearInterval(queuePoll);
      for (const pending of pendingSteers) pending.abort();
      clearSteerResult();
      closeSideQuestion();
      disarmCtrlC();
      clearDragScroll();
      stdout.off('resize', onResize);
      if (submissionWaiter) {
        const resolve = submissionWaiter;
        submissionWaiter = undefined;
        resolve(null);
      }
      if (approvalWaiter) {
        const resolve = approvalWaiter;
        approvalWaiter = undefined;
        resolve(null);
      }
      settleChoice(null);
      if (providerWizard) {
        const active = providerWizard;
        providerWizard = undefined;
        active.cancel();
      }
      settleSecret(null);
      if (!exitRequested || !stdin.isTTY || !stdout.isTTY) {
        finishTerminalHandoff();
        return;
      }
      // Keep the mouse decoder attached briefly while the terminal applies the mode change.
      // Flushing the terminal input buffer would also discard unrelated shell input.
      stopMouseReporting();
      terminalHandoff = new Promise<void>((resolve) => setTimeout(resolve, mouseHandoffMs)).finally(() => {
        terminalHandoff = undefined;
        finishTerminalHandoff();
      });
      return terminalHandoff;
    },

    appendEntry(kind, text) {
      setEntryIn(feed, { kind, text });
    },

    setEntry(entry, key, beforeKey) {
      setEntryIn(feed, entry, key, beforeKey);
    },
    rekeyEntry(from, to) {
      rekeyEntryIn(feed, from, to);
    },
    removeEntry(key) {
      removeEntryFrom(feed, key);
    },
    selectTimeline(key) {
      showTimeline(timelineFeed(key));
    },
    timelineFor(key) {
      const timeline = timelineFeed(key);
      return {
        setEntry: (entry, entryKey, beforeKey) => setEntryIn(timeline, entry, entryKey, beforeKey),
        removeEntry: (entryKey) => removeEntryFrom(timeline, entryKey),
        rekeyEntry: (from, to) => rekeyEntryIn(timeline, from, to),
      };
    },
    resetTimelines() {
      timelines.clear();
      const next = timelineFeed('main');
      next.draft = { text: buffer, cursor };
      next.edits = drafts;
      showTimeline(next);
      sidebar.close();
    },
    restartWelcomeAnimation() {
      welcome = reducedMotion ? undefined : { feed, startedAt: Date.now() };
      queueRender();
    },
    showHistoryPreview(preview) {
      if (!preview.length && feed.historyPreview.length && telemetry.archivePreviewReady) {
        clearDragScroll();
        selection = undefined;
        feed.scrollAnchor = undefined;
        feed.scrollOffset = 0;
      }
      feedLayout.invalidate(0);
      feed.historyPreview = preview;
      queueRender();
    },
    prependHistory(history) {
      if (feed.historyPreview.length) {
        feedLayout.invalidate(0);
        feed.historyPreview = [];
        clearDragScroll();
        selection = undefined;
        feed.scrollAnchor = undefined;
        feed.scrollOffset = 0;
        queueRender();
      }
      const existing = new Set(feed.entries.map((entry) => entry.key));
      const older = history.filter((entry) => !existing.has(entry.key));
      if (!older.length) return;
      feedLayout.invalidate(0);
      feed.entries.unshift(...older);
      if (feed.scrollOffset > 0) shiftFeedPositions(feed, 0, older.length);
      else if (selection?.target === 'feed') {
        // The viewport follows the tail, but a selection still refers to the prior entries.
        shiftFeedPositions(feed, 0, older.length);
        feed.scrollAnchor = undefined;
      }
      queueRender();
    },

    onOlderHistory(fn) {
      olderHistoryHandler = fn;
    },

    clearEntries() {
      feedLayout.invalidate(0);
      clearDragScroll();
      selection = undefined;
      feed.entries.length = 0;
      feed.historyPreview = [];
      resetFeedScroll();
      queueRender();
    },

    updateTelemetry(patch) {
      if (patch.activeRun === false) {
        if (telemetry.activeRun) runGeneration++;
        clearSteerResult();
        receipt = undefined;
      }
      if ('operatorRequests' in patch && patch.operatorRequests !== telemetry.operatorRequests) {
        feedLayout.invalidate(feed.historyPreview.length ? 0 : feed.entries.length);
        if (feed.scrollOffset > 0 && patch.operatorRequests?.length) feed.newFeedOutput = true;
      }
      if (patch.startupSelection && !telemetry.startupSelection) startupQueueStart = submissionQueue.length;
      if (
        'startupSelection' in patch &&
        !patch.startupSelection &&
        telemetry.startupSelection &&
        patch.sessionId !== telemetry.startupSelection
      ) {
        // A rejected preview selection must not redirect queued work to the
        // previous session. These lines are already in the input history.
        const held = submissionQueue.splice(startupQueueStart);
        if (held.length) {
          const first = held.find(isPrompt);
          if (first && !buffer.length) insertText(first);
          statusHint = '会话未恢复，排队内容未发送，可从输入历史找回。';
        }
      }
      if (patch.hostPhase && patch.hostPhase !== telemetry.hostPhase)
        connectingSince = patch.hostPhase === 'connecting' ? Date.now() : undefined;
      const wasEnabled = showChanges(),
        wasRunning = telemetry.activeRun,
        priorPhase = telemetry.hostPhase;
      telemetry = { ...telemetry, ...patch };
      if (!telemetry.activeRun) shownReasoningAdjustments.clear();
      else
        for (const [member, agent] of Object.entries(patch.liveAgents ?? {})) {
          const change = agent.reasoningAdjustment;
          if (!change) continue;
          const key = JSON.stringify([member, change]);
          if (shownReasoningAdjustments.has(key)) continue;
          shownReasoningAdjustments.add(key);
          setEntryIn(feed, {
            kind: 'system',
            text: '推理强度已按模型能力调整 · ' + terminalText(member + ' · ' + change).slice(0, 160),
          });
        }
      if (!showChanges() && !reviewing) {
        if (wasEnabled) {
          changes.stop();
          changed = [];
          if (sidebar.focus === 'files') sidebar.close();
        }
      } else if (
        !reviewing &&
        (!wasEnabled || wasRunning !== telemetry.activeRun || priorPhase !== telemetry.hostPhase)
      )
        changes.schedule();
      if (telemetry.teamMember && 'teamMember' in patch && telemetry.teamMember !== focusedSatelliteId) {
        focusedSatelliteId = telemetry.teamMember;
        sidebar.follow = 'agents';
      }
      if ('modeRef' in patch || 'activeMode' in patch) {
        try {
          themes.follow(telemetry.modeRef ?? telemetry.activeMode?.ref);
        } catch (error) {
          statusHint = themeError(error);
        }
      }
      queueRender();
    },

    waitForSubmission() {
      if (left || exitRequested) return Promise.resolve(null);
      if (!steeringQueuedPrompt && submissionQueue.length > 0) {
        const next = submissionQueue.shift()!;
        queueRender();
        return Promise.resolve(next);
      }
      return new Promise<string | null>((resolve) => {
        submissionWaiter = resolve;
      });
    },

    restoreInput(text) {
      if (left || buffer.length) return false;
      insertText(text);
      return true;
    },

    promptApproval(pending, signal) {
      if (left || signal?.aborted) return Promise.resolve(null);
      clearDragScroll();
      selection = undefined;
      if (process.env.SATURN_BELL === '1' && stdout.isTTY) stdout.write('\x07');
      approvalPrompt = pending;
      renderNow();
      return new Promise<'y' | 'n' | 'd' | null>((resolve) => {
        const abort = () => {
          approvalWaiter = undefined;
          approvalPrompt = undefined;
          renderNow();
          resolve(null);
        };
        signal?.addEventListener('abort', abort, { once: true });
        approvalWaiter = (decision) => {
          signal?.removeEventListener('abort', abort);
          resolve(decision);
        };
      });
    },

    promptChoice,

    promptSecret(label, visible = false) {
      if (left || choicePicker || secretPrompt || providerWizard) return Promise.resolve(null);
      clearDragScroll();
      selection = undefined;
      return new Promise((resolve) => {
        secretPrompt = { label, value: '', resolve, visible };
        renderNow();
      });
    },

    openProviderWizard(deps) {
      if (left || choicePicker || secretPrompt || providerWizard) return Promise.resolve({ saved: false });
      clearDragScroll();
      selection = undefined;
      return new Promise((resolve) => {
        const controller = createProviderWizardSession(
          deps,
          () => {
            if (providerWizard !== controller) return;
            queueRender();
          },
          (result) => {
            if (providerWizard === controller) providerWizard = undefined;
            queueRender();
            resolve(result);
          },
        );
        providerWizard = controller;
        renderNow();
      });
    },

    promptResumeSession(load) {
      if (left || choicePicker || secretPrompt || providerWizard) return Promise.resolve(null);
      clearDragScroll();
      selection = undefined;
      return new Promise((resolve, reject) => {
        resumePicker = { load, abort: new AbortController(), resolve, reject };
        choicePicker = { title: 'Resume Session', options: [], selectedIndex: 0, loading: true };
        renderNow();
        void loadResumeSessionPage();
      });
    },

    onDetach(fn) {
      detachHandler = fn;
    },

    onExit(fn) {
      exitHandler = fn;
    },

    onInterrupt(fn) {
      interruptHandler = fn;
    },

    onImmediateSubmission(fn) {
      immediateHandler = fn;
    },

    steeringConsumed(text) {
      if (receipt?.text === text) receipt = undefined;
    },
    useFollowUps(next) {
      clearInterval(queuePoll);
      remoteQueue = next;
      receipt = undefined;
      if (!next || left) return;
      let busy = false;
      const refresh = async (initial: boolean) => {
        if (busy || left || remoteQueue !== next) return;
        busy = true;
        try {
          const before = next.list();
          const rows = await next.refresh();
          if (rows.length !== before.length || rows.some((row, i) => row.id !== before[i]?.id)) queueRender();
        } catch {
          if (initial && remoteQueue === next) {
            clearInterval(queuePoll);
            remoteQueue = undefined;
            statusHint = 'Host 队列不可用 · 待发仅保留在当前终端';
            queueRender();
          }
        } finally {
          busy = false;
        }
      };
      queuePoll = setInterval(() => {
        if (telemetry.activeRun) void refresh(false);
      }, 4000);
      queuePoll.unref();
      void refresh(true);
    },
    onSteer(fn) {
      steerHandler = fn;
    },

    showSideQuestion(question, ask) {
      showInfoOverlayImpl('BTW · Side Question（不写入历史）', ask, question, '正在回答…');
    },

    showInfoOverlay(title, load, subtitle) {
      showInfoOverlayImpl(title, load, subtitle, '正在加载…');
    },

    closeSideQuestion,

    onNavigation(fn) {
      navigationHandler = fn;
    },

    onSelectSatellite(fn) {
      selectSatelliteHandler = fn;
    },

    renderNow,
  };
}
