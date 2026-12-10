import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import type {
  AgentContextMetrics,
  HostSandboxStatus,
  PermissionMode,
  RunProgressLiveAgent,
  RunProgressPage,
  SessionListItem,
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
  wrapBuffer,
} from './composer.js';
import type { ChoicePrompt, PaletteState, SlashCommandContext, SlashCommandHint } from './composer.js';
import {
  createTerminalPainter,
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
import { renderCompactSaturnLogo, renderSaturnLogo } from './renderer.js';
import type { ConversationEntry, PendingApprovalView, ToolActivity } from './renderer.js';
import {
  isImmediateSlashCommand,
  isOperatorResponseCommand,
  isReconciliationCommand,
  MORE_RESUME_SESSIONS,
  SLASH_COMMAND_HINTS,
} from './slash-commands.js';
import type { ResumeSessionPage } from './slash-commands.js';
import { pausePrompt } from './reconcile-command.js';
import { createTerminalInput } from './terminal-input.js';
import { decodeKeySequence, isPasteMarker } from './terminal-keys.js';
import { renderMarkdown } from './markdown.js';
import { formatDuration, spinnerFrameMs } from './duration.js';
import { copySelection, selectRows } from './terminal-selection.js';
import type { SelectionRow } from './terminal-selection.js';
import { formatTokenCompact } from './usage.js';
import { openBoardUrl } from './board-url.js';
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
export type SidebarTarget =
  | (TargetPosition & { readonly memberId: string; readonly boardUrl?: never })
  | BoardTarget;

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

function satelliteHeaderLines(visibleCount: number, satellites: readonly OrbitalSatellite[], width: number) {
  const counts = new Map<string, number>();
  for (const sat of satellites) {
    if (sat.role === 'worker' && isTerminalSatelliteStatus(sat.status))
      counts.set(sat.status, (counts.get(sat.status) ?? 0) + 1);
  }
  const groups = [...TERMINAL_SATELLITE_STATUSES]
    .filter((status) => counts.has(status))
    .map((status) => `${counts.get(status)} ${status === 'completed' ? 'done' : status}`);
  const summary = groups.join(' · ');
  const heading = `SATELLITES (${visibleCount}${summary ? ' · ' + summary : ''})`;
  if (stringDisplayWidth(heading) <= width) return [heading];
  const rows = [`SATELLITES (${visibleCount})`];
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

function satelliteTree(satellites: readonly OrbitalSatellite[]) {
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
  ];
}

export interface OrbitalViewModel extends SlashCommandContext {
  readonly workdir: string;
  readonly hyperlinks?: boolean | undefined;
  readonly hostPhase: HostPhase;
  readonly hostError?: string | undefined;
  readonly spinnerFrame?: number | undefined;
  readonly welcomeFrame?: number | undefined;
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
  readonly showDetails?: boolean;
  readonly focusArea?: TuiFocusArea | undefined;
  readonly focusedSatelliteId?: string | undefined;
  readonly buffer: string;
  readonly cursor: number;
  readonly composerScrollOffset?: number | undefined;
  readonly queuedCount?: number | undefined;
  readonly queuedPrompt?: { readonly text: string; readonly count: number } | undefined;
  readonly sideQuestion?: SideQuestion | undefined;
  readonly paletteDismissed?: boolean | undefined;
  readonly paletteState?: PaletteState | undefined;
  readonly paletteIndex?: number | undefined;
  readonly approvalPrompt?: PendingApprovalView | undefined;
  readonly operatorRequests?: readonly OrbitalEntry[] | undefined;
  readonly choicePicker?: ChoicePicker | undefined;
  readonly secretPrompt?: { readonly label: string; readonly maskLength: number } | undefined;
  readonly providerWizard?: ProviderWizardView | undefined;
  readonly statusHint?: string | undefined;
  readonly updateNotice?: string | undefined;
  readonly pendingSatellite?: string | undefined;
  readonly color?: boolean | undefined;
}

export type ResumeSessionChoice = Pick<
  SessionListItem,
  'id' | 'title' | 'status' | 'updatedAt' | 'modeRef' | 'firstUserMessage' | 'runCount' | 'latestRunStatus'
>;

interface ChoicePicker extends ChoicePrompt {
  readonly selectedIndex: number;
}

interface SideQuestion {
  readonly title: string;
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
}

export type OrbitalTelemetryPatch = Omit<
  Partial<OrbitalViewModel>,
  'entries' | 'buffer' | 'cursor' | 'paletteDismissed' | 'paletteState' | 'paletteIndex' | 'showDetails'
>;

export interface OrbitalTuiOptions {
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

export interface OrbitalTui extends OrbitalTimeline {
  enter(): void;
  leave(): void;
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
  promptSecret(label: string): Promise<string | null>;
  openProviderWizard(deps: ProviderWizardDeps): Promise<ProviderWizardResult>;
  promptResumeSession?(
    items: readonly ResumeSessionChoice[],
    page?: ResumeSessionPage,
  ): Promise<string | null>;
  onDetach(fn: () => void): void;
  onInterrupt?(fn: () => void): void;
  onImmediateSubmission(fn: (value: string) => boolean | void): void;
  onSteer(fn: (text: string) => Promise<boolean>): void;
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
const welcomeFrameCount = 8;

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
  const leftLabel = hasModel
    ? model.credReady
      ? modelPlain
      : `⚠ ${modelPlain}`
    : !model.credReady
      ? '⚠ 未配置 Provider · /provider'
      : '';
  const styleLeft = (text: string) => (!text ? '' : model.credReady ? p.whiteBold(text) : p.yellow(text));

  const candidates = [
    telemetryString(8, true, true),
    telemetryString(8, false, true),
    telemetryString(5, false, true),
    telemetryString(0, false, true),
    telemetryString(0, false, false),
  ];

  if (leftLabel) {
    const leftW = stringDisplayWidth(leftLabel);
    for (const right of candidates) {
      const rightW = stringDisplayWidth(right);
      if (leftW + 2 + rightW <= cols) {
        const gap = cols - leftW - rightW;
        return [fitCell(`${styleLeft(leftLabel)}${' '.repeat(gap)}${right}`, cols)];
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

  const warnPrefix = model.credReady ? '' : `${p.yellow('⚠')} `;
  const fallbackBudget = Math.max(4, cols - (model.credReady ? 0 : 2));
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

  const queueLabel = (model.queuedCount ?? 0) > 0 ? `排队 ${model.queuedCount}` : undefined;
  const label = [baseLabel, queueLabel].filter(Boolean).join(' · ');

  const spinnerColor =
    tone === 'planner' ? p.magenta : tone === 'tool' ? p.yellow : tone === 'team' ? p.cyan : p.brightCyan;
  const baseToneColor = tone === 'planner' ? p.magenta : tone === 'tool' ? p.yellow : p.cyan;

  const chars = [...label];
  const pos = Math.floor(frame / 2) % (chars.length + 6);
  let shimmerLabel = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const dist = Math.abs(i - pos);
    if (dist === 0) shimmerLabel += p.whiteBold(ch);
    else if (dist === 1) shimmerLabel += p.brightCyan(ch);
    else shimmerLabel += baseToneColor(ch);
  }

  const leftRaw = ` ${spinnerColor(spinner)} ${shimmerLabel}`;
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
  if (!model.activeRun && !model.thinking && (model.queuedCount ?? 0) > 0) {
    lines.push(fitCell(p.dim(`排队 ${model.queuedCount} 条消息等待发送`), cols));
  }
  if (model.teamMember)
    lines.push(fitCell(p.cyan('成员 ' + terminalText(model.teamMember) + ' · Esc 返回 main'), cols));
  if (model.boardUrl && !hideBoard) {
    const { text, target, width } = renderBoardLine(model.boardUrl, cols, '', Boolean(model.hyperlinks), p);
    if (target) board = { row: lines.length + 1, colStart: 1, colEnd: width, boardUrl: target };
    lines.push(fitCell(text, cols));
  }
  if (!hideBoard) {
    const narrowParts: string[] = [];
    if (model.todos.length > 0) {
      const done = model.todos.filter((item) => item.status === 'completed').length;
      narrowParts.push(`TODO ${done}/${model.todos.length}`);
    }
    const activeWorkers = model.satellites.filter(
      (sat) => sat.role === 'worker' && !isTerminalSatelliteStatus(sat.status),
    ).length;
    if (activeWorkers > 0) {
      narrowParts.push(`卫星 ${activeWorkers} 活跃`);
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
    lines.push(fitCell(p.cyan(`${spinner} Linking Orbit`), cols));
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
      return `  ${p.brightCyan('◐')} ${p.whiteBold(text)}`;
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
      return '正在整理上下文';
    case 'thinking':
      return [`thinking${duration}`, retry].filter(Boolean).join(' · ');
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
      return { glyph: p.green('✓'), label: 'done' };
    case 'failed':
    case 'interrupted':
      return { glyph: p.red('✕'), label: 'failed' };
    case 'waiting_children':
      return { glyph: p.dim('·'), label: 'waiting on children' };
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

  lines.push(` ${p.brightCyan('ORBITAL TELEMETRY')}`);
  lines.push(` ${p.dim('─'.repeat(inner))}`);

  lines.push(` ${p.gold('SESSION')}`);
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
        ? p.green(`${sb.backend} · ${sb.activeContainers} container${sb.activeContainers === 1 ? '' : 's'}`)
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
    const rows = [` ${p.gold('COLLABORATION')}`];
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
    lines.push(` ${p.gold(`TODO (${doneCount}/${todos.length})`)}`);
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
    for (const line of satHeader.slice(0, Math.max(1, height - lines.length - 1)))
      lines.push(` ${sidebarFocused ? p.brightCyan(line) : p.gold(line)}`);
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
      const baseStatus = isRoot
        ? rootStatus
        : truncateDisplay(terminalText(label).replace(/\s+/g, ' '), inner - 8);
      const steer =
        model.collaboration?.kind === 'host' && sat.lastSteered && now - sat.lastSteered.at < 300_000
          ? ' @' + truncateDisplay(terminalText(sat.lastSteered.by).replace(/\s+/g, ' '), 10)
          : '';
      const status = truncateDisplay(baseStatus + steer, inner - 8);
      const statusWidth = stringDisplayWidth(status);
      const indent = sat.id === model.pendingSatellite || (isFocusedItem && !p.colored) ? '▸' : ' ';
      const prefix = `${indent}${branch ? p.dim(branch.trimEnd()) + ' ' : ''}${isRoot ? p.gold('◎') : glyph} `;
      const contentWidth = width - statusWidth - 2;
      const id = truncateDisplay(
        terminalText(sat.id).replace(/\s+/g, ' '),
        contentWidth - stringDisplayWidth(prefix),
      );
      const styledId = isRoot ? p.white(id) : isFocusedItem || isActiveView ? p.whiteBold(id) : id;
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
      const satLine = `${fitCell(withActivity, contentWidth)}  ${p.dim(status)}`;
      targets.push({ row: lines.length + 1, colStart, colEnd, memberId: sat.id });
      lines.push(
        isFocusedItem && p.colored ? `\x1b[7m${satLine.replaceAll('\x1b[0m', '\x1b[0;7m')}\x1b[0m` : satLine,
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
  const topBorder = choiceHeader(`─ Commands (${palette.token}) `, boxWidth, selectedIndex, count, p);

  const botBorder = p.cyan(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`);

  const rows: string[] = [topBorder];
  if (!items.length) {
    rows.push(`${p.cyan('│')} ${fitCell(p.dim('无匹配命令'), innerWidth)} ${p.cyan('│')}`);
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const selected = i + start === selectedIndex;
      const cmdCol = padEndDisplay(truncateDisplay(item.command, 11), 11);
      const badgeVal = item.currentBadge;
      const leftFixedW = 2 + 11 + 1;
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
  const boxWidth = Math.min(leftWidth, Math.max(Math.min(leftWidth, 44), Math.min(82, leftWidth - 2)));
  const innerWidth = boxWidth - 4;
  const { options, selectedIndex, subtitle, details, title } = picker;
  const rows = [choiceHeader(`─ ${terminalText(title)} `, boxWidth, selectedIndex, options.length, p)];
  const row = (text: string) => `${p.cyan('│')} ${fitCell(text, innerWidth)} ${p.cyan('│')}`;
  if (subtitle && maxRows >= 4) rows.push(row(p.dim(terminalText(subtitle))));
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
  const mask = '•'.repeat(Math.min(prompt.maskLength, inner - 2));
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
  const resources =
    pending.toolName === 'run_process' && program && workdir
      ? [`程序 ${program}`, `目录 ${workdir}`, ...(args.length ? [`参数 ${JSON.stringify(args)}`] : [])]
      : pending.resources.length
        ? [`目标 ${pending.resources.join(', ')}`]
        : [];
  const detailLines = [
    `Tool: ${pending.toolName}`,
    ...resources,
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

const markdownLayouts = new WeakMap<
  OrbitalEntry,
  {
    width: number;
    colored: boolean;
    namespace?: string | undefined;
    lines: string[];
    soft: ReadonlySet<number>;
  }
>();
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

type ToolSummaryStyle = 'cyan' | 'light' | 'dim';

function formatToolSummaryLines(plain: string, maxWidth: number, p: Painter, soft: Set<number>): string[] {
  const normalized = plain.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  if (!p.colored) return wrapTextByWidth(normalized, maxWidth, soft);

  const paintRun = (style: ToolSummaryStyle, text: string) =>
    style === 'cyan' ? p.cyan(text) : style === 'light' ? p.light(text) : p.dim(text);

  const tokenizeParagraph = (paragraph: string): { text: string; style: ToolSummaryStyle }[] => {
    const runs: { text: string; style: ToolSummaryStyle }[] = [];
    let body = paragraph;
    const lead = body[0];
    if (lead === '›' || lead === '⊕' || lead === '◎' || lead === '•') {
      runs.push({ text: lead, style: lead === '•' ? 'dim' : 'cyan' });
      body = body.slice(1);
    }

    const hintMatch = body.match(/(?:\s*·\s*Ctrl\+T\s*(?:展开|收起))$/);
    const trailingHint = hintMatch?.[0] ?? '';
    const mainBody = trailingHint ? body.slice(0, body.length - trailingHint.length) : body;

    const tokenRegex = /·|（[^）]*）|\([^)]*\)/g;
    let cursor = 0;
    for (const match of mainBody.matchAll(tokenRegex)) {
      const idx = match.index ?? 0;
      if (idx > cursor) runs.push({ text: mainBody.slice(cursor, idx), style: 'light' });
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
    if (cursor < mainBody.length) runs.push({ text: mainBody.slice(cursor), style: 'light' });
    if (trailingHint) runs.push({ text: trailingHint, style: 'dim' });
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

function formatEntryLines(
  entry: OrbitalEntry,
  leftWidth: number,
  p: Painter,
  soft: Set<number>,
  showDetails = false,
  spinnerFrame = 0,
  namespace?: string,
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
      const wrapped = wrapTextByWidth(text, Math.max(4, leftWidth - 2), soft);
      for (const line of wrapped) {
        out.push(`${p.gold('┃ ')}${p.whiteBold(line)}`);
      }
      return out;
    }
    case 'assistant': {
      const cached = markdownLayouts.get(entry);
      if (cached?.width === leftWidth && cached.colored === p.colored && cached.namespace === namespace) {
        for (const index of cached.soft) soft.add(index);
        return cached.lines;
      }
      const markdownWraps = new Set<number>();
      const lines = [
        p.green('◎ Saturn'),
        ...renderMarkdown(plain, Math.max(4, leftWidth - 2), p.colored, markdownWraps, namespace).map(
          (line) => `  ${line}`,
        ),
      ];
      for (const index of markdownWraps) soft.add(index + 1);
      markdownLayouts.set(entry, { width: leftWidth, colored: p.colored, namespace, lines, soft });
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
      const cached = markdownLayouts.get(entry);
      if (cached?.width === leftWidth && cached.colored === p.colored && cached.namespace === namespace) {
        for (const index of cached.soft) soft.add(index);
        return cached.lines;
      }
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
        ? renderMarkdown(body, Math.max(4, leftWidth - 2), p.colored, markdownWraps, namespace).map(
            (line) => `  ${line}`,
          )
        : [];
      const lines = [heading, ...renderedBody];
      for (const index of markdownWraps) soft.add(index + 1);
      markdownLayouts.set(entry, { width: leftWidth, colored: p.colored, namespace, lines, soft });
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
      if (!entry.tone && /^[›•⊕◎]/.test(plain)) {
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
      ? renderCompactSaturnLogo(p.colored)
      : renderSaturnLogo(model.welcomeFrame ?? model.spinnerFrame ?? 0, p.colored);
  const logoWidth = Math.max(0, ...logo.map(stringDisplayWidth));
  const logoLeftPad = Math.max(0, Math.floor((leftWidth - Math.min(leftWidth, logoWidth)) / 2));
  const centeredBlock: string[] = logo.map((line) => {
    const truncated = truncateDisplay(line, Math.max(0, leftWidth - logoLeftPad));
    return `${' '.repeat(logoLeftPad)}${truncated}`;
  });
  if (model.warning) {
    const warning = truncateDisplay(p.yellow(`⚠ ${model.warning}`), leftWidth);
    const warnPad = Math.max(0, Math.floor((leftWidth - stringDisplayWidth(warning)) / 2));
    centeredBlock.push(`${' '.repeat(warnPad)}${warning}`);
  }

  const topPad = Math.max(0, Math.floor((height - centeredBlock.length) / 2));
  const out: string[] = [];
  for (let i = 0; i < height; i++) {
    const srcIndex = i - topPad;
    const raw = srcIndex >= 0 && srcIndex < centeredBlock.length ? centeredBlock[srcIndex]! : '';
    out.push(fitCell(raw, leftWidth));
  }
  return out;
}

function terminalText(text: string): string {
  return stripAnsi(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

class FeedLayout {
  readonly lines: (FeedAnchor & { text: string; fitted?: string })[] = [];
  readonly selection: SelectionRow[] = [];
  dirtyFrom = 0;
  firstAnimated = Infinity;
  frame = -1;
  width = 0;
  colored = false;
  hyperlinks = false;
  details = false;

  invalidate(index: number) {
    this.dirtyFrom = Math.min(this.dirtyFrom, index);
  }
}

function renderFeedPane(
  model: OrbitalViewModel,
  leftWidth: number,
  height: number,
  p: Painter,
  layout: FeedLayout,
  anchor?: FeedAnchor,
) {
  const feedLines = layout.lines;
  const frame = Math.max(0, Math.floor(model.spinnerFrame ?? 0));
  if (
    layout.width !== leftWidth ||
    layout.colored !== p.colored ||
    layout.hyperlinks !== Boolean(model.hyperlinks) ||
    layout.details !== !!model.showDetails
  ) {
    layout.invalidate(0);
    layout.width = leftWidth;
    layout.colored = p.colored;
    layout.hyperlinks = Boolean(model.hyperlinks);
    layout.details = !!model.showDetails;
  }
  if (layout.frame !== frame) layout.invalidate(layout.firstAnimated);
  layout.frame = frame;
  let start = layout.dirtyFrom;
  if (Number.isFinite(start)) {
    start = Math.min(start, model.entries.length);
    // A tail edit can change the preceding collapsed activity group, even across invisible entries.
    while (start > 0 && !model.showDetails) {
      const previous = model.entries[start - 1]!;
      if (!previous.activity && previous.text) break;
      start--;
    }
    while (feedLines.length && feedLines.at(-1)!.entry >= start) feedLines.pop();
    layout.selection.length = feedLines.length;
    if (layout.firstAnimated >= start) layout.firstAnimated = Infinity;
  }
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
  function append(entry: OrbitalEntry, index: number) {
    if (feedLines.length) {
      feedLines.push({ entry: index, line: -1, text: '' });
      layout.selection.push({ text: '', indent: 0, soft: false, columns: leftWidth });
    }
    if (entry.kind === 'thinking' && entry.streaming)
      layout.firstAnimated = Math.min(layout.firstAnimated, index);
    const soft = new Set<number>();
    for (const [line, text] of formatEntryLines(
      entry,
      leftWidth,
      p,
      soft,
      model.showDetails,
      frame,
      model.hyperlinks ? entryLinkId(entry) : undefined,
    ).entries()) {
      const indent =
        entry.kind === 'user' || (['assistant', 'team', 'thinking'].includes(entry.kind) && line > 0) ? 2 : 0;
      feedLines.push({ entry: index, line, text });
      layout.selection.push({
        text: stripAnsi(text).slice(indent),
        indent,
        soft: soft.has(line),
        columns: leftWidth,
      });
    }
  }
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
      if (listCount > 0) exploreParts.push(`列 ${listCount} 目录`);
      if (readCount > 0) exploreParts.push(`读 ${readCount} 文件`);
      if (searchCount > 0) exploreParts.push(`搜 ${searchCount} 次`);
    }
    if (exploreParts.length > 0) {
      append({ kind: 'tool', text: `• 探索 · ${exploreParts.join(' · ')}` }, activityStart);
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
      if (modifiedFiles.size === 1 && editCount === 0 && writeOnlyCount > 0) {
        append({ kind: 'tool', text: `› 写入 ${[...modifiedFiles][0]}` }, activityStart);
      } else if (modifiedFiles.size > 0) {
        const names = [...modifiedFiles];
        const text =
          names.length <= 3
            ? `› 修改 ${names.join(', ')}`
            : `› 修改 ${names.length} 个文件（${names.slice(0, 3).join(', ')} 等）`;
        append({ kind: 'tool', text }, activityStart);
      } else {
        append({ kind: 'tool', text: `› 修改 ${writeCount} 个文件` }, activityStart);
      }
      emitted = true;
    }

    if (cmdTotal > 0) {
      const uniqueCmds = [...new Set(commandLabels)];
      let text: string;
      if (uniqueCmds.length > 0 && uniqueCmds.length <= 2 && cmdTotal <= 2) {
        text = `› 运行 ${uniqueCmds.join(', ')}${cmdFailed > 0 ? ` · ${cmdFailed} 非零` : ' · ✓'}`;
      } else if (uniqueCmds.length > 0) {
        const preview = uniqueCmds.slice(0, 2).join(', ');
        text = `› 运行 ${cmdTotal} 条命令（${preview} 等）${cmdFailed > 0 ? ` · ${cmdFailed} 非零` : ''}`;
      } else {
        text = cmdFailed > 0 ? `› 运行 ${cmdTotal} 条命令（${cmdFailed} 非零）` : `› 运行 ${cmdTotal} 条命令`;
      }
      append({ kind: 'tool', text }, activityStart);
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

  const maxScroll = Math.max(0, feedLines.length - height);
  const anchorIndex = anchor
    ? feedLines.findIndex(
        (line) => line.entry > anchor.entry || (line.entry === anchor.entry && line.line >= anchor.line),
      )
    : -1;
  const offset = anchorIndex >= 0 ? maxScroll - anchorIndex : model.scrollOffset;
  const clampedScroll = Math.max(0, Math.min(offset, maxScroll));
  const endIndex = feedLines.length - clampedScroll;
  const startIndex = Math.max(0, endIndex - height);
  const visible = feedLines.slice(startIndex, endIndex);

  const out: string[] = [];
  for (let i = 0; i < height; i++) {
    const row = visible[i];
    out.push(row ? (row.fitted ??= fitCell(row.text, leftWidth)) : ' '.repeat(leftWidth));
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
  const allSelectionRows = latestTarget ? layout.selection.slice() : layout.selection;
  if (latestTarget && endIndex > 0) {
    allSelectionRows[endIndex - 1] = {
      ...allSelectionRows[endIndex - 1]!,
      columns: latestTarget.colStart - 1,
    };
  }
  return {
    lines: out,
    animated: visible.some(({ entry, line }) => {
      const item = model.entries[entry];
      return line === 0 && item?.kind === 'thinking' && item.streaming;
    }),
    selectionRows: allSelectionRows.slice(startIndex, endIndex),
    allSelectionRows,
    feedStartIndex: startIndex,
    offset: clampedScroll,
    maxOffset: maxScroll,
    ...(latestTarget ? { latestTarget } : {}),
    ...(first ? { anchor: { entry: first.entry, line: first.line } } : {}),
  };
}

function renderInputDock(
  model: OrbitalViewModel,
  cols: number,
  maxDockLines: number,
  p: Painter,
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
  composerRows: SelectionRow[];
  board: BoardTarget | undefined;
  animatedActivity: boolean;
  animatedConnection: boolean;
} {
  const modeBadge = model.activeMode
    ? `${model.activeMode.displayName} (${model.activeMode.ref})`
    : model.modeRef;
  const sandboxBadge =
    model.sandbox && model.sandbox.backend !== 'host'
      ? model.sandbox.fallbackActive
        ? `⚠ sandbox:${model.sandbox.backend}→host`
        : `sandbox:${model.sandbox.backend}${model.sandbox.activeContainers > 0 ? `(${model.sandbox.activeContainers})` : ''}`
      : undefined;
  const suffixBadges = [sandboxBadge, model.permissionMode].filter(Boolean).join(' · ');
  const borderColor = model.activeRun ? p.cyan : p.gold;
  const botBorder = borderColor(`╰${'─'.repeat(Math.max(0, cols - 2))}╯`);

  const innerWidth = Math.max(4, cols - 8);
  const showActivity =
    maxDockLines >= 4 && (model.detaching || ((model.activeRun || model.thinking) && !model.approvalPrompt));
  const headerLines = showActivity ? [renderActivityLine(model, cols, p)] : [];
  if ((model.activeRun || model.thinking) && model.queuedPrompt) {
    const { text, count } = model.queuedPrompt;
    const prefix = `↳ Queued (${count}): "`;
    const suffix = `"${count > 1 ? ` (+${count - 1})` : ''} · Enter 插队`;
    const budget = Math.max(0, cols - stringDisplayWidth(prefix + suffix));
    const plain = terminalText(text).replace(/\s+/g, ' ').trim();
    const summary =
      stringDisplayWidth(plain) <= budget
        ? plain
        : budget > 0
          ? truncateDisplay(plain, budget - 1) + '…'
          : '';
    const line = budget
      ? prefix + summary + suffix
      : `↳ Queued (${count})${count > 1 ? ` (+${count - 1})` : ''}: ${plain}`;
    headerLines.push(p.dim(truncateDisplay(line, cols)));
  }
  const topBorderIndex = headerLines.length;
  const metadata = renderDockMetadata(model, cols, p);
  const dockStatus = renderDockStatus(model, cols, p, hideBoard);
  const status = dockStatus.lines.slice(
    0,
    Math.max(0, maxDockLines - 3 - headerLines.length - metadata.length),
  );
  const maxInputLines = Math.max(
    1,
    Math.min(
      maxDockLines >= 14 ? 6 : 4,
      maxDockLines - 2 - headerLines.length - metadata.length - status.length,
    ),
  );
  const inputLines: string[] = [];

  let cursorInputRowOffset = topBorderIndex + 1;
  let cursorCol = Math.min(cols - 1, 6);
  let cursorVisible = true;
  let composerScrollOffset = 0;
  let composerMaxScroll = 0;
  let composerRows: SelectionRow[] = [];
  let visibleInputCount = 1;

  if (!model.buffer.length) {
    const placeholder = truncateDisplay('输入任务或 / 命令...', innerWidth);
    const pad = ' '.repeat(Math.max(0, innerWidth - stringDisplayWidth(placeholder)));
    inputLines.push(
      `${borderColor('│')} ${p.brightCyan('◎ >')} ${p.dim(placeholder)}${pad} ${borderColor('│')}`,
    );
  } else {
    const visualLines = wrapBuffer(model.buffer, innerWidth);
    const active = locateCursor(visualLines, model.cursor);
    composerMaxScroll = Math.max(0, visualLines.length - maxInputLines);
    const defaultWindowStart = Math.max(0, Math.min(active.row - maxInputLines + 1, composerMaxScroll));
    composerScrollOffset =
      model.composerScrollOffset !== undefined
        ? Math.max(0, Math.min(model.composerScrollOffset, composerMaxScroll))
        : defaultWindowStart;
    const windowEnd = Math.min(visualLines.length, composerScrollOffset + maxInputLines);
    visibleInputCount = Math.max(1, windowEnd - composerScrollOffset);
    for (let i = composerScrollOffset; i < windowEnd; i++) {
      const vline = visualLines[i]!;
      const lead = i === 0 ? p.brightCyan('◎ >') : '   ';
      const content = padEndDisplay(truncateDisplay(vline.text, innerWidth), innerWidth);
      inputLines.push(`${borderColor('│')} ${lead} ${content} ${borderColor('│')}`);
    }
    composerRows = visualLines.map((vline, i) => ({
      text: vline.text,
      indent: 6,
      soft: i > 0 && vline.startOffset === visualLines[i - 1]!.endOffset,
      columns: 6 + innerWidth,
    }));
    cursorVisible = active.row >= composerScrollOffset && active.row < windowEnd;
    cursorInputRowOffset =
      topBorderIndex + 1 + Math.max(0, Math.min(visibleInputCount - 1, active.row - composerScrollOffset));
    cursorCol = Math.min(cols - 2, 6 + active.col);
  }

  const scrollTag =
    composerMaxScroll > 0
      ? ` ${composerScrollOffset > 0 ? '▲' : ''}${composerScrollOffset < composerMaxScroll ? '▼' : ''} `
      : '';
  const titleBudget = Math.max(0, cols - 2 - stringDisplayWidth(scrollTag));
  let rawTitle = `─ Saturn${modeBadge ? ` · ${modeBadge}` : ''}${suffixBadges ? ` · ${suffixBadges}` : ''} `;
  if (modeBadge && suffixBadges && stringDisplayWidth(rawTitle) > titleBudget) {
    const fixedWidth = stringDisplayWidth(`─ Saturn ·  · ${suffixBadges} `);
    const modeBudget = titleBudget - fixedWidth;
    if (modeBudget >= 6) {
      rawTitle = `─ Saturn · ${truncateDisplay(modeBadge, modeBudget)} · ${suffixBadges} `;
    }
  }
  const titleText = truncateDisplay(rawTitle, titleBudget);
  const topFill = Math.max(0, cols - 2 - stringDisplayWidth(titleText) - stringDisplayWidth(scrollTag));
  const topBorder = borderColor(`╭${titleText}${'─'.repeat(topFill)}${scrollTag}╮`);
  const lines: string[] = [...headerLines, topBorder, ...inputLines];

  lines.push(botBorder);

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
    composerTopOffset: topBorderIndex + 1,
    composerBottomOffset: topBorderIndex + visibleInputCount,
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
  return renderFrame(model, cols, rows, new FeedLayout(), anchor);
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
): OrbitalFrame & { readonly animation: FrameAnimation } {
  const safeCols = Math.max(20, Math.floor(cols));
  const safeRows = Math.max(10, Math.floor(rows));
  const p = createTerminalPainter(terminalColorEnabled(model.color));

  const wide = safeCols >= 100 && model.showSidebar;
  const modal = model.providerWizard || model.secretPrompt || model.choicePicker;
  const choiceRows = model.choicePicker ? Math.min(5, model.choicePicker.options.length + 3) : 0;
  const maxDockLines = safeRows - (modal ? Math.max(3, choiceRows) : 1);
  const dock = renderInputDock(model, safeCols, maxDockLines, p, wide);
  const bodyHeight = Math.max(1, safeRows - dock.lines.length);

  const tree = wide ? satelliteTree(model.satellites) : [];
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
  const clippedOverlays = overlays.length > bodyHeight ? overlays.slice(-bodyHeight) : overlays;
  const baseHeight = Math.max(0, bodyHeight - clippedOverlays.length);

  const feedModel = model.operatorRequests?.length
    ? { ...model, entries: [...model.entries, ...model.operatorRequests] }
    : model;
  const feed = renderFeedPane(feedModel, leftWidth, baseHeight, p, feedLayout, anchor);
  const baseLeftRows = feedModel.entries.length
    ? feed.lines
    : renderLandingPane(model, leftWidth, baseHeight, p);
  const overlayRows = clippedOverlays.map((line) => fitCell(line, leftWidth));
  const leftRows =
    sideQuestion && !modal ? [...overlayRows, ...baseLeftRows] : [...baseLeftRows, ...overlayRows];

  const sidebar = wide
    ? renderSidebarLines(model, tree, rightWidth, bodyHeight, p, leftWidth + 2)
    : undefined;
  const rightRows = sidebar?.lines ?? [];
  const sidebarTargets = sidebar?.targets ?? [];
  if (dock.board) sidebarTargets.push({ ...dock.board, row: bodyHeight + dock.board.row });
  const bodyRows: string[] = [];
  for (let i = 0; i < bodyHeight; i++) {
    const leftCell = leftRows[i]!;
    if (wide) {
      const rightCell = fitCell(rightRows[i] ?? '', rightWidth);
      bodyRows.push(`${leftCell}${p.dim('│')}${rightCell}`);
    } else {
      bodyRows.push(leftCell);
    }
  }

  const allLines = [...bodyRows, ...dock.lines.map((line) => fitCell(line, safeCols))];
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
    cursorVisible: !modal && !sideQuestion && dock.cursorVisible,
    ...(sideQuestion ? { sideQuestionMaxScroll: sideQuestion.maxScroll } : {}),
    ...(choices
      ? {
          choiceTargets: choices.targets
            .map((target) => ({ ...target, row: bodyHeight - choices.lines.length + target.row }))
            .filter(({ row }) => row >= 1),
        }
      : {}),
    selectionRows: feed.selectionRows,
    allSelectionRows: feed.allSelectionRows,
    feedStartIndex: feed.feedStartIndex,
    ...(feed.latestTarget && !clippedOverlays.length ? { latestTarget: feed.latestTarget } : {}),
    composerRegion: {
      topRow: bodyHeight + dock.composerTopOffset + 1,
      bottomRow: bodyHeight + dock.composerBottomOffset + 1,
      colStart: dock.composerColStart,
      colEnd: dock.composerColEnd,
      scrollOffset: dock.composerScrollOffset,
      maxScroll: dock.composerMaxScroll,
      rows: dock.composerRows,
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
  };
}

export function createOrbitalTui(options: OrbitalTuiOptions): OrbitalTui {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const hints = options.hints;
  const reducedMotion = process.env.SATURN_REDUCED_MOTION === '1';

  let telemetry: OrbitalTuiOptions['initialModel'] = {
    ...options.initialModel,
    hyperlinks: options.initialModel.hyperlinks ?? Boolean(stdout.isTTY && process.env.TERM !== 'dumb'),
  };
  interface TimelineFeed {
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
  const feedLayout = new FeedLayout();
  let viewport: OrbitalFrame['viewport'] | undefined;
  let lastFrame: OrbitalFrame | undefined;
  let painted:
    | {
        readonly cols: number;
        readonly rows: number;
        readonly lines: readonly string[];
        readonly highlights: readonly (string | undefined)[];
        readonly cursor: string;
      }
    | undefined;
  type ActiveSelection = {
    target: 'feed' | 'composer';
    start: { x: number; absRow: number };
    end: { x: number; absRow: number };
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
  let spinnerFrame = 0;
  let approvalPrompt: PendingApprovalView | undefined;
  let choicePicker: ChoicePicker | undefined;
  let secretPrompt:
    | { readonly label: string; value: string; readonly resolve: (value: string | null) => void }
    | undefined;
  let providerWizard: ProviderWizardController | undefined;
  let sideQuestion: SideQuestion | undefined;
  let sideRequest: AbortController | undefined;
  let statusHint: string | undefined;

  const history: string[] = [];
  let historyIndex = 0;
  let draftBeforeHistory = '';

  let entered = false;
  let left = false;
  let terminalRestored = false;
  let wasRaw = false;
  let restoreKeyboard = '';
  const terminalSignals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let spinTimer: ReturnType<typeof setInterval> | undefined;
  let frameInterval: number | undefined;
  let ctrlCTimer: ReturnType<typeof setTimeout> | undefined;
  let ctrlCArmed = false;
  let pendingRender: ReturnType<typeof setImmediate> | undefined;
  let waitingForDrain = false;
  let renderAfterDrain = false;
  let detachHandler: (() => void) | undefined;
  let interruptHandler: (() => void) | undefined;
  let immediateHandler: ((value: string) => boolean | void) | undefined;
  let steerHandler: ((text: string) => Promise<boolean>) | undefined;
  let navigationHandler: ((value: string) => boolean) | undefined;
  let selectSatelliteHandler: ((memberId: string) => void) | undefined;
  let olderHistoryHandler: (() => void) | undefined;
  let paste: string | undefined;

  const submissionQueue: (string | null)[] = [];
  const isPrompt = (value: string | null): value is string =>
    value !== null && value.trim().length > 0 && !value.trimStart().startsWith('/');
  let submissionWaiter: ((value: string | null) => void) | undefined;
  let steeringQueuedPrompt = false;
  let approvalWaiter: ((value: 'y' | 'n' | 'd' | null) => void) | undefined;
  let choiceWaiter: ((id: string | null) => void) | undefined;

  const isPaletteVisible = (): boolean => !paletteDismissed && isSlashDraft(buffer);

  const getPaletteState = (): PaletteState | undefined =>
    paletteDismissed ? undefined : resolvePaletteState(buffer, hints, telemetry);

  const buildViewModel = (): OrbitalViewModel => {
    const prompts = submissionQueue.filter(isPrompt);
    const showPreview =
      feed.historyPreview.length > 0 && feed.entries.every((entry) => entry.kind === 'system');
    return {
      ...telemetry,
      spinnerFrame,
      welcomeFrame:
        welcome?.feed === feed
          ? Math.min(welcomeFrameCount, Math.floor((Date.now() - welcome.startedAt) / welcomeFrameMs))
          : 0,
      entries: showPreview ? [...feed.historyPreview, ...feed.entries] : feed.entries,
      ...(showPreview && !telemetry.statusHint ? { statusHint: '正在加载最新历史…' } : {}),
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
      paletteDismissed,
      paletteState: getPaletteState(),
      paletteIndex,
      ...(approvalPrompt ? { approvalPrompt } : {}),
      ...(choicePicker ? { choicePicker } : {}),
      ...(secretPrompt
        ? {
            secretPrompt: {
              label: secretPrompt.label,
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
    const cols = Math.max(20, stdout.columns ?? 100);
    const rows = Math.max(10, stdout.rows ?? 30);
    const frame = renderFrame(
      buildViewModel(),
      cols,
      rows,
      feedLayout,
      feed.scrollOffset > 0 ? feed.scrollAnchor : undefined,
    );
    if (focusArea === 'sidebar') {
      const navigation = frame.sidebarNavigation;
      if (navigation) focusedSatelliteId = navigation.memberIds[navigation.selectedIndex];
      else focusArea = 'composer';
    }
    viewport = frame.viewport;
    composerScrollOffset = frame.composerRegion.scrollOffset;
    if (viewport.rows > 0) {
      feed.scrollOffset = viewport.offset;
      feed.scrollAnchor = feed.scrollOffset > 0 ? viewport.anchor : undefined;
      if (!feed.scrollOffset) feed.newFeedOutput = false;
    }
    const highlights: (string | undefined)[] = [];
    if (
      selection &&
      !(selection.start.x === selection.end.x && selection.start.absRow === selection.end.absRow)
    ) {
      if (selection.target === 'feed' && frame.allSelectionRows.length > 0 && frame.viewport.rows > 0) {
        const maxRow = frame.allSelectionRows.length;
        const highlight = selectRows(
          frame.allSelectionRows,
          { x: selection.start.x, y: Math.max(1, Math.min(selection.start.absRow, maxRow)) },
          { x: selection.end.x, y: Math.max(1, Math.min(selection.end.absRow, maxRow)) },
        );
        highlight.parts.forEach(({ from, to, text }, index) => {
          const screenIdx = highlight.firstRow + index - frame.feedStartIndex;
          if (screenIdx < 0 || screenIdx >= frame.viewport.rows || from < 0 || to <= from) return;
          highlights[screenIdx] = `\x1b[${screenIdx + 1};${from + 1}H\x1b[7m${text}\x1b[0m`;
        });
      } else if (selection.target === 'composer' && frame.composerRegion.rows.length > 0) {
        const cr = frame.composerRegion;
        const maxRow = cr.rows.length;
        const highlight = selectRows(
          cr.rows,
          { x: selection.start.x, y: Math.max(1, Math.min(selection.start.absRow, maxRow)) },
          { x: selection.end.x, y: Math.max(1, Math.min(selection.end.absRow, maxRow)) },
        );
        const visCount = cr.bottomRow - cr.topRow + 1;
        highlight.parts.forEach(({ from, to, text }, index) => {
          const relIdx = highlight.firstRow + index - cr.scrollOffset;
          if (relIdx < 0 || relIdx >= visCount || from < 0 || to <= from) return;
          const row = cr.topRow + relIdx;
          highlights[row - 1] = `\x1b[${row};${from + 1}H\x1b[7m${text}\x1b[0m`;
        });
      }
    }
    const showCursorSeq =
      focusArea === 'sidebar' || frame.cursorVisible === false
        ? '\x1b[?25l'
        : `\x1b[${frame.cursorRow + 1};${frame.cursorCol + 1}H\x1b[?25h`;
    syncSpinner(frame.animation);
    const previous = painted?.cols === cols && painted.rows === rows ? painted : undefined;
    const body = frame.lines
      .map((line, index) => {
        const highlight = highlights[index];
        // Repaint the base whenever a highlight changes, including when a previously selected row is cleared.
        if (line === previous?.lines[index] && highlight === previous.highlights[index]) return '';
        return `\x1b[${index + 1};1H${paintTerminalRow(line)}${highlight ?? ''}`;
      })
      .join('');
    if (body) writeFrameOutput(`\x1b[?25l\x1b[?7l${body}\x1b[?7h${showCursorSeq}`);
    else if (showCursorSeq !== previous?.cursor) writeFrameOutput(showCursorSeq);
    painted = { cols, rows, lines: frame.lines, highlights, cursor: showCursorSeq };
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
        if (timeline.scrollAnchor && timeline.scrollAnchor.entry >= before)
          timeline.scrollAnchor = { ...timeline.scrollAnchor, entry: timeline.scrollAnchor.entry + 1 };
      }
    }
    if (timeline === feed) queueRender();
  }

  function removeEntryFrom(timeline: TimelineFeed, key: string) {
    const index = timeline.entries.findIndex((entry) => entry.key === key);
    if (index < 0) return;
    if (timeline === feed) feedLayout.invalidate(timeline.historyPreview.length ? 0 : index);
    timeline.entries.splice(index, 1);
    if (timeline.scrollAnchor && timeline.scrollAnchor.entry > index)
      timeline.scrollAnchor = { ...timeline.scrollAnchor, entry: timeline.scrollAnchor.entry - 1 };
    if (timeline === feed) queueRender();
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

  function selectedText(sel: ActiveSelection, frame: OrbitalFrame): string {
    const rows = sel.target === 'feed' ? frame.allSelectionRows : frame.composerRegion.rows;
    if (!rows.length) return '';
    return selectRows(
      rows,
      { x: sel.start.x, y: Math.max(1, Math.min(sel.start.absRow, rows.length)) },
      { x: sel.end.x, y: Math.max(1, Math.min(sel.end.absRow, rows.length)) },
    ).text;
  }

  function updateFeedDragEnd(x: number, y: number, frame: OrbitalFrame) {
    if (!selection || selection.target !== 'feed') return;
    const maxRow = Math.max(1, frame.allSelectionRows.length);
    const visRows = Math.max(1, frame.selectionRows.length);
    const clampedX = Math.max(1, Math.min(x, frame.viewport.columns));
    const clampedY = Math.max(1, Math.min(y, visRows));
    selection.end = {
      x: clampedX,
      absRow: Math.max(1, Math.min(maxRow, frame.feedStartIndex + clampedY)),
    };
  }

  function updateComposerDragEnd(x: number, y: number, frame: OrbitalFrame) {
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
      feed.scrollOffset = offset;
      feed.scrollAnchor = undefined;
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
      const decoded = decodeKeySequence(text);
      if (decoded) {
        if (!decoded.release) onKeypress(decoded.text, decoded.key);
        return;
      }
      // Bracketed paste markers and plain text still go through readline. Escape sequences it
      // cannot decode are dropped, otherwise it spills their tail into the composer as text.
      if (text.startsWith('\x1b[') && !isPasteMarker(text)) return;
      keyboardInput.write(text);
    },
    ({ x, y, direction }) => {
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
      if (choicePicker) {
        if (kind === 'down') {
          const target = lastFrame?.choiceTargets?.find(
            ({ row, colEnd }) => row === y && x >= 1 && x <= colEnd,
          );
          if (target) settleChoice(target.id);
        }
        return;
      }
      if (sideQuestion || approvalPrompt || secretPrompt || providerWizard || isPaletteVisible()) return;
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
          selection = undefined;
          const url = hit.boardUrl;
          if (url !== undefined) {
            void openBoardUrl(url).then((opened) => {
              if (!opened && !left && !terminalRestored) triggerCopySelection(url);
            });
          } else {
            focusedSatelliteId = hit.memberId;
            selectSatelliteHandler?.(hit.memberId);
          }
          queueRender();
          return;
        }
        if (
          lastFrame &&
          y >= 1 &&
          y <= lastFrame.selectionRows.length &&
          x >= 1 &&
          x <= lastFrame.viewport.columns &&
          lastFrame.allSelectionRows.length > 0
        ) {
          const absRow = Math.max(
            1,
            Math.min(lastFrame.allSelectionRows.length, lastFrame.feedStartIndex + y),
          );
          selection = {
            target: 'feed',
            start: { x, absRow },
            end: { x, absRow },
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
      if (selection.start.x === selection.end.x && selection.start.absRow === selection.end.absRow) {
        selection = undefined;
        renderNow();
        return;
      }
      const text = selectedText(selection, lastFrame);
      renderNow();
      triggerCopySelection(text);
    },
    ({ kind, y }) => {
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
        triggerCopySelection(buffer);
      }
    },
  );

  function restoreTerminal() {
    if (terminalRestored) return;
    terminalRestored = true;
    stopSpinner();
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
      if (stdin.isTTY) stdin.setRawMode(wasRaw);
    } finally {
      // Control sequences must be submitted in order even when drawing is paused.
      stdout.write(
        `${keyboard}\x1b[?7h\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?25h\x1b]8;;\x1b\\\x1b[0m\x1b[?1049l`,
      );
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
    const welcomeMoving =
      animation.welcome &&
      welcome?.feed === feed &&
      Date.now() < welcome.startedAt + welcomeFrameMs * welcomeFrameCount;
    const overlayMoving =
      animation.overlay &&
      (providerWizard?.isAnimating() || (sideQuestion && sideQuestion.result === undefined));
    const elapsedTimeVisible =
      animation.activity &&
      (telemetry.runStartedAt !== undefined ||
        telemetry.thinking !== undefined ||
        Object.values(telemetry.liveAgents ?? {}).some((agent) => agent.requestStartedAt !== undefined));
    const interval = reducedMotion
      ? elapsedTimeVisible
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

  const emitSubmission = (value: string | null) => {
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
      const trimmed = value.trim();
      if (trimmed && history[history.length - 1] !== trimmed) {
        history.push(trimmed);
        if (history.length > 200) history.shift();
      }
      historyIndex = history.length;
      draftBeforeHistory = '';
    }
    if (value !== null && navigationHandler?.(value)) return;
    if (submissionWaiter && !steeringQueuedPrompt) {
      const resolve = submissionWaiter;
      submissionWaiter = undefined;
      resolve(value);
    } else {
      submissionQueue.push(value);
      if (value?.trim() && (telemetry.activeRun || telemetry.thinking)) {
        statusHint = isPrompt(value)
          ? `已加入队列（${submissionQueue.filter(isPrompt).length}）`
          : '命令已加入队列，当前任务暂停或结束后执行';
        renderNow();
      }
    }
  };

  function closeSideQuestion() {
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
    sideRequest?.abort();
    clearDragScroll();
    selection = undefined;
    const request = new AbortController();
    sideRequest = request;
    sideQuestion = {
      title,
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

  function steerSubmission() {
    if (!steerHandler) return;
    const draft = buffer;
    const queueIndex = draft.trim() ? -1 : submissionQueue.findIndex(isPrompt);
    if (queueIndex >= 0 && steeringQueuedPrompt) return;
    const queued = submissionQueue[queueIndex];
    const text = draft.trim() || queued?.trim();
    if (!text) return;
    resetFeedScroll();
    if (queueIndex >= 0) {
      steeringQueuedPrompt = true;
      submissionQueue.splice(queueIndex, 1);
    } else resetBuffer();
    renderNow();
    void steerHandler(text)
      .catch(() => false)
      .then((accepted) => {
        if (queueIndex >= 0) {
          steeringQueuedPrompt = false;
          if (left) return;
          if (!accepted) submissionQueue.splice(queueIndex, 0, queued ?? text);
          // A finished Run may already be waiting for the next submission.
          if (submissionWaiter && submissionQueue.length > 0) {
            const resolve = submissionWaiter;
            submissionWaiter = undefined;
            resolve(submissionQueue.shift()!);
          }
          renderNow();
          return;
        }
        if (accepted || left) return;
        if (!buffer) {
          insertText(draft);
        } else {
          history.push(draft);
          if (history.length > 200) history.shift();
          historyIndex = history.length;
        }
        renderNow();
      });
  }

  const composerInnerWidth = () => Math.max(4, Math.max(20, stdout.columns ?? 100) - 8);
  const composerMaxVisibleLines = () =>
    lastFrame ? Math.max(1, lastFrame.composerRegion.bottomRow - lastFrame.composerRegion.topRow + 1) : 4;

  const syncComposerScrollToCursor = () => {
    if (!buffer.length) {
      composerScrollOffset = 0;
      return;
    }
    cursor = normalizeCursorOffset(buffer, cursor);
    const visualLines = wrapBuffer(buffer, composerInnerWidth());
    const active = locateCursor(visualLines, cursor);
    const maxLines = composerMaxVisibleLines();
    const maxScroll = Math.max(0, visualLines.length - maxLines);
    if (active.row < composerScrollOffset) composerScrollOffset = active.row;
    else if (active.row >= composerScrollOffset + maxLines) {
      composerScrollOffset = active.row - maxLines + 1;
    }
    composerScrollOffset = Math.max(0, Math.min(composerScrollOffset, maxScroll));
  };

  const moveCursorVertical = (direction: -1 | 1): boolean => {
    if (!buffer.length) return false;
    const visualLines = wrapBuffer(buffer, composerInnerWidth());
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
    buffer = '';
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
    painted = undefined;
    clearDragScroll();
    selection = undefined;
    syncComposerScrollToCursor();
    renderNow();
  };

  const onKeypress = (str: string | undefined, key: readline.Key) => {
    if (!entered || left) return;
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
        else if (
          !sideQuestion &&
          !choicePicker &&
          (!approvalPrompt ||
            (telemetry.activeRun && isReconciliationCommand(content)) ||
            (telemetry.operatorRequests?.length &&
              (isSlashDraft(buffer) || isOperatorResponseCommand(content))))
        )
          insertText(terminalText(content));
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

    if (choicePicker && choiceWaiter) {
      const { options, selectedIndex } = choicePicker;
      if (key.name === 'up' || key.name === 'down') {
        const direction = key.name === 'up' ? -1 : 1;
        choicePicker = {
          ...choicePicker,
          selectedIndex: (selectedIndex + direction + options.length) % options.length,
        };
        renderNow();
      } else if (
        key.name === 'escape' ||
        (key.ctrl && key.name === 'c') ||
        key.name === 'return' ||
        key.name === 'enter'
      ) {
        const selected = key.name === 'escape' || key.ctrl ? null : (options[selectedIndex]?.id ?? null);
        settleChoice(selected);
      }
      return;
    }

    if (sideQuestion) {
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

    if (key.ctrl && key.name === 'c' && telemetry.activeRun && detachHandler) {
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
      const cols = Math.max(20, stdout.columns ?? 100);
      if (cols < 100) {
        statusHint = `当前终端宽度 ${cols} 列，需至少 100 列才可显示侧栏`;
        renderNow();
        return;
      }
      const nextShow = !telemetry.showSidebar;
      telemetry = { ...telemetry, showSidebar: nextShow };
      if (!nextShow) focusArea = 'composer';
      renderNow();
      return;
    }

    if (key.ctrl && (key.name === 't' || key.name === 'o')) {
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
        triggerCopySelection(buffer);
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
        emitSubmission(null);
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
      } else if (buffer.length === 0 && feed.scrollOffset > 0) {
        resetFeedScroll();
        renderNow();
      } else if (telemetry.activeRun) {
        interruptHandler?.();
      } else if (buffer.length === 0 && telemetry.teamMember && telemetry.teamMember !== 'main') {
        selectSatelliteHandler?.('main');
      }
      return;
    }

    if (key.name === 'tab') {
      const action = palette && resolvePaletteAction(palette, paletteIndex, 'tab', paletteNavigated);
      if (action?.kind === 'edit') applyPaletteEdit(action.text);
      return;
    }

    const enter = key.name === 'return' || key.name === 'enter';
    if (enter && key.shift) {
      insertText('\n');
      return;
    }
    if (enter && key.meta) return;
    if (enter && key.ctrl && (telemetry.activeRun || telemetry.thinking)) {
      steerSubmission();
      return;
    }
    if (key.sequence === '\n' || (key.ctrl && key.name === 'j')) {
      insertText('\n');
      return;
    }
    if (enter) {
      if (cursor === buffer.length && buffer.endsWith('\\')) {
        buffer = buffer.slice(0, -1) + '\n';
        cursor = buffer.length;
        renderNow();
        return;
      }
      const action =
        palette && !isImmediateSlashCommand(buffer, telemetry.activeRun)
          ? resolvePaletteAction(palette, paletteIndex, 'enter', paletteNavigated)
          : undefined;
      if (action?.kind === 'edit') {
        applyPaletteEdit(action.text);
        return;
      }
      const submitted = action?.text ?? buffer;
      if (!submitted) {
        if (!approvalWaiter && (telemetry.activeRun || telemetry.thinking)) steerSubmission();
        return;
      }
      resetBuffer();
      renderNow();
      emitSubmission(submitted);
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

    if (key.name === 'backspace') {
      if (cursor > 0) {
        const prev = prevCharOffset(buffer, cursor);
        buffer = buffer.slice(0, prev) + buffer.slice(cursor);
        cursor = prev;
        syncComposerScrollToCursor();
        resetPalette();
        renderNow();
      }
      return;
    }

    if (key.name === 'delete') {
      if (cursor < buffer.length) {
        const next = nextCharOffset(buffer, cursor);
        buffer = buffer.slice(0, cursor) + buffer.slice(next);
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
      buffer = buffer.slice(cursor);
      cursor = 0;
      syncComposerScrollToCursor();
      resetPalette();
      renderNow();
      return;
    }

    if (key.ctrl && key.name === 'w') {
      const prev = prevWordOffset(buffer, cursor);
      buffer = buffer.slice(0, prev) + buffer.slice(cursor);
      cursor = prev;
      syncComposerScrollToCursor();
      resetPalette();
      renderNow();
      return;
    }

    if (key.name === 'left') {
      cursor = prevCharOffset(buffer, cursor);
      syncComposerScrollToCursor();
      renderNow();
      return;
    }

    if (key.name === 'right') {
      if ((key.ctrl || buffer.length === 0) && lastFrame?.sidebarNavigation) {
        focusArea = 'sidebar';
        focusedSatelliteId = telemetry.teamMember ?? 'main';
        renderNow();
        return;
      }
      cursor = nextCharOffset(buffer, cursor);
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
    buffer = buffer.slice(0, cursor) + text + buffer.slice(cursor);
    cursor += text.length;
    syncComposerScrollToCursor();
    resetPalette();
    renderNow();
  }

  function settleChoice(selected: string | null): void {
    const resolve = choiceWaiter;
    choiceWaiter = undefined;
    choicePicker = undefined;
    resolve?.(selected);
    if (!left) queueRender();
  }

  function promptChoice(prompt: ChoicePrompt): Promise<string | null> {
    if (left || choiceWaiter || secretPrompt || providerWizard || !prompt.options.length)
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

  return {
    enter() {
      if (entered && !left) return;
      entered = true;
      left = false;
      terminalRestored = false;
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
      writeFrameOutput(`\x1b[?1049h\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[?25h${keyboard}`);
      renderNow();
    },

    leave() {
      if (!entered || left) return;
      left = true;
      closeSideQuestion();
      disarmCtrlC();
      clearDragScroll();
      stdin.off('data', terminalInput.write);
      keyboardInput.off('keypress', onKeypress);
      terminalInput.reset();
      paste = undefined;
      stdout.off('resize', onResize);
      process.off('exit', restoreTerminal);
      for (const signal of terminalSignals) process.off(signal, restoreOnSignal);
      restoreTerminal();
      stdin.pause();
      if (typeof stdin.unref === 'function') stdin.unref();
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
      showTimeline(timelineFeed('main'));
    },
    restartWelcomeAnimation() {
      welcome = reducedMotion ? undefined : { feed, startedAt: Date.now() };
      queueRender();
    },
    showHistoryPreview(preview) {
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
      if (feed.scrollAnchor && feed.scrollOffset > 0)
        feed.scrollAnchor = { ...feed.scrollAnchor, entry: feed.scrollAnchor.entry + older.length };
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
      if ('operatorRequests' in patch && patch.operatorRequests !== telemetry.operatorRequests) {
        feedLayout.invalidate(feed.historyPreview.length ? 0 : feed.entries.length);
        if (feed.scrollOffset > 0 && patch.operatorRequests?.length) feed.newFeedOutput = true;
      }
      telemetry = { ...telemetry, ...patch };
      queueRender();
    },

    waitForSubmission() {
      if (left) return Promise.resolve(null);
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

    promptSecret(label) {
      if (left || choiceWaiter || secretPrompt || providerWizard) return Promise.resolve(null);
      clearDragScroll();
      selection = undefined;
      return new Promise((resolve) => {
        secretPrompt = { label, value: '', resolve };
        renderNow();
      });
    },

    openProviderWizard(deps) {
      if (left || choiceWaiter || secretPrompt || providerWizard) return Promise.resolve({ saved: false });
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

    promptResumeSession(items, page) {
      return promptChoice({
        title: 'Resume Session',
        options: [
          ...items.map((item) => {
            const mode = item.modeRef?.replace(/@\d+$/, '') ?? 'default';
            return {
              id: item.id,
              label: (item.firstUserMessage || item.title || '未命名会话').replace(/\s+/g, ' ').trim(),
              meta: `${formatPickerTime(item.updatedAt)} [${mode}] (${item.latestRunStatus ?? item.status})`,
              current: item.id === page?.focusedId,
            };
          }),
          ...(page?.canLoadMore ? [{ id: MORE_RESUME_SESSIONS, label: '加载更早的会话' }] : []),
        ],
      });
    },

    onDetach(fn) {
      detachHandler = fn;
    },

    onInterrupt(fn) {
      interruptHandler = fn;
    },

    onImmediateSubmission(fn) {
      immediateHandler = fn;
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
