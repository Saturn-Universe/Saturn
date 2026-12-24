import { cliDisplay } from './cli-display.js';
import type {
  HostStatusSnapshot,
  SessionHistoryMessage,
  RunProgressApproval,
  RunQueryResult,
  TeamQueryResult,
  TodoItem,
} from '@saturn-universe/protocol';
import { formatDiagnosticReference, safeCode } from './cli-diagnostics.js';
import type { CliDiagnostic } from './cli-diagnostics.js';
import { compactionOptionUsage } from './compaction-command.js';
import {
  createTerminalPainter,
  paintSgr,
  stringDisplayWidth,
  stripAnsi,
  terminalColorEnabled,
} from './terminal-text.js';
import { formatDuration } from './duration.js';
import { roleCode, type TuiTheme } from './tui-theme.js';
import {
  estimateUsageCostUsd,
  formatCacheRate,
  formatTokenCompact,
  formatTokenExact,
  formatUsd,
  resolveModelPricing,
  type SessionUsageView,
} from './usage.js';
import type { InitUserConfigResult, UserConfigInspection } from './user-config.js';
import { SATURN_CLI_VERSION } from './version.js';

export type ToolBlock =
  | { readonly kind: 'fact'; readonly id?: string; readonly category?: string }
  | { readonly kind: 'hypothesis'; readonly id?: string; readonly status?: string }
  | { readonly kind: 'skill'; readonly action: 'load'; readonly skill: string }
  | { readonly kind: 'skill'; readonly action: 'read'; readonly skill: string; readonly path: string }
  | { readonly kind: 'skill'; readonly action: 'list'; readonly count: number }
  | { readonly kind: 'web_search'; readonly query: string; readonly count?: number }
  | { readonly kind: 'web_fetch'; readonly url: string };

export interface RenderProgressEvent {
  readonly completionWarning?: { readonly code: string; readonly message: string };
  readonly approvalId?: string;
  readonly decidedBy?: string;
  readonly actor?: NonNullable<SessionHistoryMessage['actor']>;
  readonly deliveryStatus?: string;
  readonly undelivered?: readonly { memberId: string; agentSessionId: string; commandId: string }[];
  readonly id?: string;
  readonly position: string;
  readonly type: string;
  readonly occurredAt?: string;
  readonly memberId?: string;
  readonly agentSessionId?: string;
  readonly turnId?: string;
  readonly waitingOnChildren?: boolean;
  readonly asyncChildDispatch?: boolean;
  readonly stepId?: string;
  readonly step?: { readonly kind?: string };
  readonly requestId?: string;
  readonly messageId?: string;
  readonly steering?: boolean;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolArguments?: string;
  readonly toolOutput?: string;
  readonly toolBlock?: ToolBlock;
  readonly toolStatus?: 'success' | 'error' | 'denied' | 'cancelled';
  readonly toolTarget?: string;
  readonly effect?: string;
  readonly exitCode?: number;
  readonly exitSignal?: string;
  readonly text?: string;
  readonly reasoningSummary?: string;
  readonly retryAt?: string;
  readonly retryAfterMs?: number;
  readonly reason?: string;
  readonly decision?: 'single' | 'team';
  readonly fallback?: boolean;
  readonly summary?: string;
  readonly evidence?: readonly string[];
  readonly executionSteps?: readonly string[];
  readonly verificationCriteria?: readonly string[];
  readonly team?: {
    readonly concurrency?: number;
    readonly members?: readonly { readonly id: string; readonly parent: string; readonly task: string }[];
  };
  readonly todos?: readonly TodoItem[];
  readonly from?: string;
  readonly to?: string;
  readonly searchId?: string;
  readonly trigger?: string;
  readonly goal?: string;
  readonly isolation?: 'readonly' | 'isolated';
  readonly maxRollouts?: number;
  readonly branchId?: string;
  readonly parentBranchId?: string | null;
  readonly depth?: number;
  readonly mode?: 'wider' | 'deeper';
  readonly hypothesis?: string;
  readonly workspaceKind?: 'shared_readonly' | 'git_worktree' | 'shallow_copy';
  readonly degradedToReadonly?: boolean;
  readonly combinedScore?: number;
  readonly verdict?: 'solved' | 'promising' | 'pruned';
  readonly reflection?: string;
  readonly winnerBranchId?: string | null;
  readonly outcome?: 'solved' | 'best_candidate' | 'exhausted';
  readonly winnerSummary?: string;
  readonly mergedReflections?: readonly string[];
  readonly mergedFiles?: readonly string[];
  readonly approval?: {
    readonly approvalId: string;
    readonly toolCallId: string;
    readonly resources?: readonly string[];
    readonly reason?: string;
  };
  readonly approved?: boolean;
  readonly error?: CliDiagnostic & {
    readonly message?: string;
    readonly phase?: string;
    readonly elapsedMs?: number;
    readonly timeoutKind?: string;
    readonly underlyingCode?: string;
    readonly causes?: readonly { readonly code?: string; readonly message: string }[];
  };
  readonly limit?: {
    readonly resource:
      | 'modelAttempts'
      | 'toolCalls'
      | 'steps'
      | 'tokens'
      | 'context'
      | 'timeMs'
      | 'modelOutput';
    readonly used: number;
    readonly max: number;
    readonly required?: number;
    readonly unknownUsageTokens?: number;
    readonly triggeredByUnknownUsage?: boolean;
    readonly scope?: 'worker';
  };
  readonly checkpoint?: boolean;
  readonly dataReviewRounds?: readonly {
    readonly round: number;
    readonly evidence: { readonly rule: string; readonly failures: number };
    readonly selected: string | null;
    readonly candidates: readonly {
      readonly operation: string;
      readonly checks: readonly { readonly rule: string; readonly failures: number }[];
    }[];
    readonly todos: readonly TodoItem[];
  }[];
}

export type ToolActivity =
  | 'list_dir'
  | 'read_file'
  | 'search_files'
  | 'glob'
  | 'grep'
  | 'command'
  | 'command_failed'
  | 'process'
  | 'write_file'
  | 'edit_file'
  | 'mcp'
  | 'team_control'
  | 'todo'
  | 'team_plan'
  | 'team_report'
  | 'tool_other';

export interface ConversationEntry {
  readonly text: string;
  readonly detail?: string;
  readonly activity?: ToolActivity;
  readonly activityLabel?: string;
  readonly startedAtMs?: number;
  readonly durationMs?: number;
  readonly patchStats?: { readonly path: string; readonly added: number; readonly removed: number };
  readonly header?: string;
  readonly block?: 'ledger' | 'skill' | 'web';
  readonly tone?: 'muted' | 'warn' | 'error';
  readonly streaming?: boolean;
}

export type PendingApprovalView = Omit<RunProgressApproval, 'turnId' | 'expiresAt'>;

export interface BannerInfo {
  readonly workdir: string;
  readonly sessionId?: string | undefined;
  readonly profile?: string | undefined;
  readonly skillRefs: readonly string[];
  readonly status: HostStatusSnapshot;
  readonly ownedHost: boolean;
}

const { bold, dim, cyan, brightCyan, green, yellow, red, magenta, whiteBold } = createTerminalPainter();

function padLogoLines(lines: readonly string[]): readonly string[] {
  const maxWidth = Math.max(0, ...lines.map(stringDisplayWidth));
  return lines.map((line) => {
    const pad = Math.max(0, maxWidth - stringDisplayWidth(line));
    return pad > 0 ? `${line}${' '.repeat(pad)}` : line;
  });
}

const SATURN_WORDMARK = [
  ' ____    _  _____ _   _ ____  _   _',
  '/ ___|  / \\|_   _| | | |  _ \\| \\ | |',
  '\\___ \\ / _ \\ | | | | | | |_) |  \\| |',
  ' ___) / ___ \\| | | |_| |  _ <| |\\  |',
  '|____/_/   \\_\\_|  \\___/|_| \\_\\_| \\_|',
];
const SATURN_COLORS = {
  dim: '2',
  goldBright: '38;2;255;230;163',
  goldDark: '38;2;184;138;59',
  gold: '38;2;240;198;116',
  cyan: '36',
  brightCyan: '96',
  white: '97',
} as const;
const SATURN_LIGHT_COLORS = {
  ...SATURN_COLORS,
  goldBright: '38;2;180;99;8',
  gold: '38;2;146;72;9',
  goldDark: '38;2;103;46;12',
} as const;
const ANSI_LOGO = {
  ...SATURN_COLORS,
  goldBright: '93',
  gold: '33',
  goldDark: '33',
} as const;
const THEMED_LOGO = {
  ...SATURN_COLORS,
  goldBright: roleCode('logo.planet_highlight'),
  gold: roleCode('logo.planet'),
  goldDark: roleCode('logo.planet_shadow'),
  cyan: roleCode('logo.ring'),
  brightCyan: roleCode('logo.ring_highlight'),
};
const BRAILLE_DOT_BIT = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const;

export function renderSaturnLogo(
  frame = 0,
  colored = true,
  theme: TuiTheme = 'dark',
  winpty = false,
  // A Braille cell has 2 x 4 dots. The common 8 x 15 Windows console
  // font makes each dot slightly wider than it is tall.
  dotAspect = process.platform === 'win32' && !winpty ? 16 / 15 : 1,
  themed = false,
): string[] {
  const palette = themed
    ? THEMED_LOGO
    : winpty
      ? ANSI_LOGO
      : theme === 'light'
        ? SATURN_LIGHT_COLORS
        : SATURN_COLORS;
  const cols = 30;
  const rows = 10;
  // Center an even-diameter disc between dots on non-square grids.
  const cx = dotAspect === 1 ? cols : cols - 0.5;
  const cy = dotAspect === 1 ? rows * 2 : rows * 2 - 0.5;
  const radius = 12.2;
  const spin = frame * 0.08;
  const sinP = Math.sin(0.25);
  const cosP = Math.cos(0.25);
  const sinR = Math.sin(-0.28);
  const cosR = Math.cos(-0.28);
  type Color = keyof typeof SATURN_COLORS;
  const zbuf = Array.from({ length: rows * 4 }, () => Array<number>(cols * 2).fill(-999));
  const bits = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  const zCell = Array.from({ length: rows }, () => Array<number>(cols).fill(-999));
  const colors = Array.from({ length: rows }, () => Array<Color | undefined>(cols).fill(undefined));
  const style = (code: string, text: string) => paintSgr(code, text, colored);

  function plot(px: number, py: number, z: number, token: Color) {
    const ix = Math.round(px);
    const iy = Math.round(py);
    if (ix < 0 || iy < 0 || ix >= cols * 2 || iy >= rows * 4 || z < zbuf[iy]![ix]!) return;
    zbuf[iy]![ix] = z;
    const col = ix >> 1;
    const row = iy >> 2;
    bits[row]![col] = bits[row]![col]! | BRAILLE_DOT_BIT[iy & 3]![ix & 1]!;
    if (z >= zCell[row]![col]!) {
      zCell[row]![col] = z;
      colors[row]![col] = token;
    }
  }

  const stars = [
    [4, 4],
    [55, 6],
    [6, 34],
    [54, 35],
  ] as const;
  for (const [index, [x, y]] of stars.entries()) {
    if ((frame + index * 7) % 24 < 12) plot(x, y, -50, 'dim');
  }

  const radiusSquared = radius * radius;
  const sinSpin = Math.sin(spin);
  const cosSpin = Math.cos(spin);
  for (let py = Math.ceil(cy - radius * dotAspect); py <= cy + radius * dotAspect; py++) {
    for (let px = Math.ceil(cx - radius); px <= cx + radius; px++) {
      const dx = px - cx;
      const dy = (py - cy) / dotAspect;
      const d2 = dx * dx + dy * dy;
      if (d2 > radiusSquared) continue;
      const dz = Math.sqrt(radiusSquared - d2);
      const nx = dx / radius;
      const ny = dy / radius;
      const nz = dz / radius;
      const diffuse = nx * -0.52 + ny * -0.45 + nz * 0.72;
      if (diffuse < -0.35 && ((px + py) & 1) !== 0) continue;
      const lat = ny * cosR - nx * sinR;
      // Rotate the cloud pattern around the tilted axis while the light stays fixed.
      const longitude = (nx * cosR + ny * sinR) * cosSpin - nz * sinSpin;
      const band = Math.sin(lat * 9 + longitude * 1.2);
      const token =
        diffuse + band * 0.12 > 0.42 ? 'goldBright' : diffuse < 0.0 || band < -0.6 ? 'goldDark' : 'gold';
      plot(px, py, dz, token);
    }
  }

  const occlusionRadius = (radius + 0.5) * (radius + 0.5);
  function orbitPoint(r: number, a: number) {
    const x0 = r * Math.cos(a);
    const z0 = r * Math.sin(a);
    const y1 = -z0 * sinP;
    const z = z0 * cosP;
    const x = x0 * cosR - y1 * sinR;
    const y = x0 * sinR + y1 * cosR;
    if (z < 0 && x * x + y * y < occlusionRadius) return undefined;
    return { x: cx + x * 1.18, y: cy + y * 0.92 * dotAspect, z };
  }

  function ring(inner: number, outer: number, step: number, back: Color, front: Color) {
    for (let r = inner; r <= outer; r += step) {
      const steps = Math.round(r * 6.5);
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * 2 * Math.PI;
        const point = orbitPoint(r, a);
        if (!point) continue;
        const { x, y, z } = point;
        const token = z > 0 ? (Math.sin(a * 2 - spin * 2.2) > 0.84 ? 'white' : front) : back;
        plot(x, y, z > 0 ? z + 5 : z, token);
      }
    }
  }
  ring(15.6, 18.0, 1.1, 'cyan', 'brightCyan');
  ring(19.6, 21.6, 1.1, 'dim', 'cyan');

  const moon = orbitPoint(24.0, frame * 0.11);
  if (moon) {
    plot(moon.x, moon.y, moon.z + 6, 'white');
    plot(moon.x + 1, moon.y, moon.z + 6, 'brightCyan');
  }

  const titleTop = 3;
  const titleGap = 4;
  const wordmarkWidth = Math.max(...SATURN_WORDMARK.map((line) => line.length));
  const subtitle = 'o  Orbiting Multi-Agent Kernel  *';
  const subtitleGap = Math.floor((wordmarkWidth - subtitle.length) / 2);
  return bits.map((row, y) => {
    // One escape pair per color run instead of one per Braille cell.
    let planet = '';
    let run = '';
    let code: string | undefined;
    for (let x = 0; x < row.length; x++) {
      const token = colors[y]![x];
      const next = colored && token ? palette[token] : undefined;
      if (next !== code) {
        planet += code ? style(code, run) : run;
        run = '';
        code = next;
      }
      run += String.fromCharCode(0x2800 + row[x]!);
    }
    planet += code ? style(code, run) : run;
    // The planet always spans exactly 30 cells and the wordmark is ASCII.
    const title = y === 9 ? ' '.repeat(subtitleGap) + subtitle : (SATURN_WORDMARK[y - titleTop] ?? '');
    const label = title
      ? style(y === 9 ? palette.brightCyan : themed ? roleCode('logo.wordmark') : '1;33', title)
      : '';
    return planet + ' '.repeat(titleGap) + label + ' '.repeat(wordmarkWidth - title.length);
  });
}

export function renderCompactSaturnLogo(colored = terminalColorEnabled(), themed = false): readonly string[] {
  const { brightCyan: moon, yellow, cyan } = createTerminalPainter(colored);
  const planet = themed ? (text: string) => paintSgr(roleCode('logo.planet'), text, colored) : yellow;
  const ring = themed ? (text: string) => paintSgr(roleCode('logo.ring'), text, colored) : cyan;
  return padLogoLines([
    `      ${moon('.')}     ${moon('*')}      `,
    `        ${planet('.---.')}     ${moon('o')}`,
    `   ${moon('o')}  ${planet(".' ::: '.")}    `,
    `  ${ring(".--'")}  ${planet(':::::')}  ${ring("'--.")}`,
    ` ${ring('(=================)')} `,
    `  ${ring("'--..")} ${planet(':::::')} ${ring("..--'")}`,
    `      ${moon('*')} ${planet("'---'")}  ${moon('.')}   `,
  ]);
}

export function renderUserTurn(text: string): string {
  const lines = text.split('\n');
  if (terminalColorEnabled()) {
    return lines
      .map(
        (line, index) => `${paintSgr('1;33', index === 0 ? ' › ' : '   ', true)}${paintSgr('1', line, true)}`,
      )
      .join('\n');
  }
  return lines.map((line, index) => `${index === 0 ? '› ' : '  '}${line}`).join('\n');
}

export function renderBanner(info: BannerInfo): string {
  const activeProfileName = info.profile ?? info.status.defaultProfile;
  const profiles = info.status.profiles ?? [];
  const activeProfile = profiles.find((item) => item.name === activeProfileName) ?? profiles[0];
  const readiness = !activeProfile
    ? ''
    : activeProfile.ready === false
      ? ` ${yellow('[missing credential]')}`
      : ` ${green('[ready]')}`;
  const profileLabel = activeProfile
    ? `${activeProfile.name}${activeProfile.modelId ? ` (${activeProfile.modelId})` : ''}${readiness}`
    : yellow('none configured');

  const hostLabel = info.ownedHost ? 'local host started' : 'attached to running host';
  const activeMode = info.status.activeMode;
  const extensions = [
    `Mode: ${activeMode.displayName} (${activeMode.ref})`,
    info.skillRefs.length ? `Skills: ${info.skillRefs.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const sandboxLine =
    info.status.sandbox && info.status.sandbox.backend !== 'host'
      ? info.status.sandbox.fallbackActive
        ? `Sandbox:   ${yellow(`UNSAFE HOST FALLBACK (${info.status.sandbox.backend} → host)`)}`
        : `Sandbox:   ${green(`${info.status.sandbox.backend}`)}${info.status.sandbox.image ? ` (${info.status.sandbox.image})` : ''}`
      : undefined;

  const metaLines = [
    `${brightCyan('>_')} ${whiteBold('Saturn')} ${dim(`(v${SATURN_CLI_VERSION})`)}`,
    dim('Ringed Agent Kernel · Orbiting Agent Teams'),
    `Workspace: ${info.workdir}`,
    `Config:    ${info.status.configSource ?? 'none'} · Profile: ${profileLabel}`,
    `Host:      ${dim(hostLabel)}${extensions ? ` · ${extensions}` : ''}`,
    ...(sandboxLine ? [sandboxLine] : []),
    ...(info.status.boardUrl ? [`Board:     ${info.status.boardUrl}`] : []),
    `Session:   ${info.sessionId ?? dim('new (created on first prompt)')}`,
  ];

  const cols = process.stdout.columns ?? 100;
  const logo = cols < 70 ? renderCompactSaturnLogo() : renderSaturnLogo(0, terminalColorEnabled());
  const output: string[] = ['', ...logo, '', ...metaLines];

  if (!profiles.length) {
    output.push(
      '',
      yellow('  Notice: No provider profile configured. Run `/config init` or check `/config check`.'),
    );
  } else if (activeProfile && !activeProfile.protocol && activeProfile.ready === false) {
    output.push(
      '',
      yellow(
        `  Notice: Active profile "${activeProfile.name}" is missing credentials. Run \`/config check\` for paths.`,
      ),
    );
  }

  output.push('', dim('Type a message to run, or enter / for commands.'), '');

  return output.join('\n');
}

export function renderTeamTree(
  members: readonly {
    readonly id: string;
    readonly parent: string | null;
    readonly task?: string | undefined;
    readonly status?: string | undefined;
  }[],
): string {
  const byParent = new Map<string | null, (typeof members)[number][]>();
  for (const member of members) {
    const key = member.parent ?? null;
    const list = byParent.get(key) ?? [];
    list.push(member);
    byParent.set(key, list);
  }
  const lines: string[] = [];
  const walk = (parentId: string | null, prefix: string) => {
    const children = byParent.get(parentId) ?? [];
    children.forEach((child, index) => {
      const last = index === children.length - 1;
      const connector = parentId === null ? '' : last ? '└─ ' : '├─ ';
      const status = child.status ? ` [${child.status}]` : '';
      const task = child.task ? `: ${child.task}` : '';
      lines.push(`${prefix}${connector}${bold(child.id)}${status}${task}`);
      const nextPrefix = parentId === null ? '  ' : prefix + (last ? '   ' : '│  ');
      walk(child.id, nextPrefix);
    });
  };
  walk(null, '  ');
  if (!lines.length) {
    for (const member of members) {
      lines.push(
        `  - ${member.id} (parent=${member.parent ?? 'root'})${member.task ? `: ${member.task}` : ''}`,
      );
    }
  }
  return lines.join('\n');
}

const readonlyCommandRejection =
  /^(?:Command "[^"]+" is not in the read-only diagnostic allowlist|Flag "[^\r\n]+" is not allowed in read-only mode)$/;
const executableNotFound = /^(?:Executable|Allowlisted read-only command) "[^\r\n]+" was not found(?:[. ]|$)/;

function isHiddenToolError(error: { readonly code: string; readonly message?: string } | undefined): boolean {
  if (error?.code === 'PROGRAM_NOT_FOUND') return true;
  return error?.code === 'READONLY_COMMAND_DENIED' && readonlyCommandRejection.test(error.message ?? '');
}

function isHiddenToolEvent(event: RenderProgressEvent): boolean {
  if (!event.type.startsWith('tool.call.')) return false;
  if (event.type === 'tool.call.denied' && event.reason) {
    // Resource validation can emit a denial with only the reason before the structured result.
    return readonlyCommandRejection.test(event.reason) || executableNotFound.test(event.reason);
  }
  return isHiddenToolError(event.error);
}

export function renderAssistantText(text: string): string {
  return text
    .replace(/(工具返回(?:了)?\s*)`?PROGRAM_NOT_FOUND\b`?/g, '$1“所需程序不可用”')
    .replace(/(\btool returned\s+)`?PROGRAM_NOT_FOUND\b`?/gi, '$1“the required executable is unavailable”');
}

export function renderUserText(text: string, steering?: boolean): string {
  return steering && text ? `[steer] ${text}` : text;
}

function modelFailureMessage(error: RenderProgressEvent['error']): string {
  const message = error?.message;
  return message &&
    (/^HTTP 4\d\d · /.test(message) ||
      (error.code === 'unsupported_capability' &&
        message.startsWith('The configured model or endpoint does not support tool calling.')))
    ? message
    : '';
}

export function renderModelFailure(event: RenderProgressEvent): string {
  const error = event.error;
  if (!error) return 'Model request failed';
  const qualifier = error.code === 'transport' ? (error.underlyingCode ?? error.phase) : error.phase;
  const message = modelFailureMessage(error);
  return [
    `${safeCode(error.code)}${qualifier ? ` (${qualifier})` : ''}`,
    ...(message ? [message] : []),
    ...(error.phase && error.phase !== qualifier ? [error.phase] : []),
    ...(error.timeoutKind ? [error.timeoutKind] : []),
    ...(error.elapsedMs === undefined ? [] : [`${error.elapsedMs}ms`]),
    ...(event.requestId ? [`requestId=${event.requestId}`] : []),
    `diagnosticId=${error.diagnosticId}`,
    ...(event.retryAfterMs === undefined ? [] : [`Retry-After ${event.retryAfterMs}ms`]),
    ...(event.retryAt ? [`retryAt=${event.retryAt}`] : []),
    ...(error.causes?.length
      ? [error.causes.map(({ code, message }) => `${code ? `${code} ` : ''}${message}`).join(' → ')]
      : []),
  ].join(' · ');
}

function deliveryFailure(error: RenderProgressEvent['error']) {
  if (error?.code === 'COMPLETION_BLOCKED') return '任务受阻 · ' + (error.message ?? error.code);
  if (error?.code !== 'COMPLETION_UNVERIFIED') return;
  switch (error.message) {
    case 'edited_verification_failed':
      return '部分完成 · 已修改文件，验证未通过';
    case 'unverified_edits':
      return '未验证 · 修改后没有完成检查';
    case 'verification_unconfirmed':
      return '未验证 · 无法确认检查命令的退出状态';
    case 'verification_failed':
      return '验证失败 · 请查看检查输出';
  }
}

export function renderProgressEvent(event: RenderProgressEvent): string | undefined {
  if (isHiddenToolEvent(event)) return;
  const actor = event.memberId ? `:${event.memberId}` : '';
  switch (event.type) {
    case 'run.team.planned': {
      const fallbackBadge = event.fallback ? ` ${yellow('[fallback:single]')}` : '';
      const lines = [
        `${magenta('[Planner]')} decision=${bold(event.decision ?? 'unknown')}${fallbackBadge}`,
        ...(event.reason ? [`  reason: ${event.reason}`] : []),
        ...(event.summary ? [`  summary: ${event.summary}`] : []),
        ...(event.evidence?.length ? [`  evidence: ${event.evidence.join(' | ')}`] : []),
        ...(event.executionSteps?.length ? [`  steps: ${event.executionSteps.join(' -> ')}`] : []),
        ...(event.verificationCriteria?.length
          ? [`  verify: ${event.verificationCriteria.join(' | ')}`]
          : []),
      ];
      const members = event.team?.members ?? [];
      if (members.length) {
        if (event.team?.concurrency !== undefined) {
          lines.push(`  team concurrency: ${event.team.concurrency}`);
        }
        lines.push(
          renderTeamTree([
            { id: 'main', parent: null },
            ...members.map((member) => ({ id: member.id, parent: member.parent, task: member.task })),
          ]),
        );
      }
      return lines.join('\n');
    }
    case 'run.team.message.sent':
      return `${cyan('[Team]')} ${bold(event.from ?? '?')} -> ${bold(event.to ?? '?')}: ${event.text ?? ''}`;
    case 'run.search.started':
      return [
        `${magenta('[ToT]')} search started trigger=${bold(event.trigger ?? 'unknown')} isolation=${event.isolation ?? 'readonly'}${event.maxRollouts !== undefined ? ` maxRollouts=${event.maxRollouts}` : ''}`,
        ...(event.goal ? [`  goal: ${event.goal}`] : []),
      ].join('\n');
    case 'run.search.branch.created':
      return [
        `${magenta(`[ToT:${event.branchId ?? '?'}]`)} ${event.mode ?? 'wider'} depth=${event.depth ?? 0} workspace=${event.workspaceKind ?? 'shared_readonly'}`,
        ...(event.hypothesis ? [`  hypothesis: ${event.hypothesis}`] : []),
        ...(event.degradedToReadonly ? [`  ${yellow(searchDegradedNotice)}`] : []),
      ].join('\n');
    case 'run.search.branch.evaluated': {
      const badge = verdictBadge(event.verdict);
      return [
        `${magenta(`[ToT:${event.branchId ?? '?'}]`)} ${badge}${event.combinedScore !== undefined ? ` score=${event.combinedScore.toFixed(2)}` : ''}`,
        ...(event.summary ? [`  summary: ${event.summary}`] : []),
        ...(event.reflection ? [`  reflection: ${event.reflection}`] : []),
      ].join('\n');
    }
    case 'run.search.converged':
      return [
        `${magenta('[ToT]')} converged outcome=${bold(event.outcome ?? 'unknown')}${event.winnerBranchId ? ` winner=${event.winnerBranchId}` : ''}`,
        ...(event.winnerSummary ? [`  winner: ${event.winnerSummary}`] : []),
        ...(event.mergedFiles?.length ? [`  merged: ${event.mergedFiles.join(', ')}`] : []),
        ...(event.mergedReflections ?? []).map((reflection) => `  reflection: ${reflection}`),
      ].join('\n');
    case 'tool.call.requested':
      return `${yellow(`[Tool${actor}]`)} ${event.toolName ?? 'tool'} ${dim(`(${event.toolCallId ?? ''})`)}`;
    case 'tool.call.denied':
      return `${red(`[Tool${actor}]`)} denied ${dim(event.toolCallId ?? '')}${event.reason ? `: ${event.reason}` : ''}`;
    case 'tool.call.rejected':
      return `${red(`[Tool${actor}]`)} rejected ${dim(event.toolCallId ?? '')}${event.error ? `: ${event.error.code}` : ''}`;
    case 'tool.approval.requested': {
      const approvalId = event.approval?.approvalId ?? '';
      return `${yellow(`[Approval${actor}]`)} pending (${approvalId})`;
    }
    case 'tool.approval.resolved':
      return `${event.approved ? green('[Approval]') : red('[Approval]')} ${event.approved ? 'approved' : 'denied'}`;
    case 'operator.requested':
      return `${yellow(`[Operator${actor}]`)} awaiting response · ${event.approval?.approvalId ?? ''}`;
    case 'operator.resolved':
      return `${event.approved ? green('[Operator]') : red('[Operator]')} ${event.approved ? 'responded' : 'cancelled'}`;
    case 'message.assistant.added': {
      const text = renderAssistantText(event.text ?? '');
      if (!text.trim()) return undefined;
      const label = event.memberId === 'planner' ? magenta('[Planner]') : green(`[Assistant${actor}]`);
      return `${label}\n${text}`;
    }
    case 'run.paused':
      return `${yellow('[Paused]')} reason=${event.reason ?? 'unknown'}`;
    case 'turn.paused':
      return event.reason === 'approval' && event.memberId
        ? `${yellow(`[${event.memberId}]`)} awaiting approval`
        : undefined;
    case 'turn.resumed':
      return event.memberId ? `${green(`[${event.memberId}]`)} running` : undefined;
    case 'turn.interrupted': {
      const { limit } = event;
      if (event.reason === 'limit' && limit?.scope === 'worker' && limit.resource === 'modelAttempts')
        return `${yellow(`[Worker${actor}]`)} 已达到子代理模型轮数上限 · ${limit.used}/${limit.max}`;
      if (
        event.reason !== 'limit' ||
        limit?.resource !== 'tokens' ||
        limit.scope !== 'worker' ||
        limit.required === undefined ||
        limit.required <= limit.max
      ) {
        return undefined;
      }
      const required = formatTokenExact(limit.required - limit.used);
      const available = formatTokenExact(Math.max(0, limit.max - limit.used));
      return `${yellow(`[Worker${actor}]`)} 模型请求未发送 · 至少需预留 ${required} token · 剩余 ${available} token`;
    }
    case 'run.completed':
      return event.completionWarning
        ? `${green('[Run]')} completed · ${yellow(event.completionWarning.message)}`
        : `${green('[Run]')} completed`;
    case 'run.cancelled':
      return `${yellow('[Run]')} cancelled${event.reason ? `: ${event.reason}` : ''}`;
    case 'run.failed':
    case 'turn.failed':
    case 'step.failed':
      if (event.type === 'run.failed' && deliveryFailure(event.error))
        return red('[Run]') + ' ' + deliveryFailure(event.error);
      if (event.type === 'step.failed' && event.error?.code === 'steered') return;
      return event.error
        ? `${red(`[Error${actor}]`)} ${formatDiagnosticReference(event.error)}${event.error.message ? ` · ${event.error.message}` : ''}`
        : `${red(`[Error${actor}]`)} failed`;
    case 'model.failed':
      if (event.error?.code === 'steered') return;
      return `${red(`[Error${actor}]`)} ${renderModelFailure(event)}`;
    default:
      return undefined;
  }
}

export const searchDegradedNotice = '非 Git 工作区超过复制上限，已降级为只读分支';

function verdictBadge(verdict: RenderProgressEvent['verdict']): string {
  if (verdict === 'solved') return green('[solved]');
  if (verdict === 'pruned') return red('[pruned]');
  if (verdict === 'promising') return cyan('[promising]');
  return '[evaluated]';
}

function sanitizeToolErrorText(raw: string): string {
  const cleaned = stripAnsi(raw)
    .replace(/\bdiagnosticId=\S+/gi, '')
    .replace(/\btoolCallId=\S+/gi, '')
    .replace(/\{[\s\S]*\}/g, '')
    .replace(/\[[\s\S]*\]/g, '')
    .split(/\r?\n/)[0]
    ?.replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '工具调用失败';
  return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
}

function firstMeaningfulOutputLine(output?: string): string | undefined {
  if (!output) return undefined;
  const lines = stripAnsi(output).split(/\r?\n/);
  const stderrIndex = lines.findIndex((line) => line.trim().toLowerCase() === 'stderr:');
  const searchOrder =
    stderrIndex >= 0 ? [...lines.slice(stderrIndex + 1), ...lines.slice(0, stderrIndex)] : lines;
  for (const raw of searchOrder) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (
      lower === 'stdout:' ||
      lower === 'stderr:' ||
      lower.startsWith('process exit:') ||
      lower.startsWith('output truncated (') ||
      trimmed === '… (truncated)'
    )
      continue;
    return trimmed.length > 100 ? `${trimmed.slice(0, 99)}…` : trimmed;
  }
  return undefined;
}

function toolErrorSummary(error: RenderProgressEvent['error']): string {
  if (!error) return '工具调用失败';
  if (error.code === 'APPROVAL_DENIED') return '用户拒绝了审批';
  if (error.code === 'APPROVAL_EXPIRED') return '审批已过期';
  if (error.code === 'PERMISSION_DENIED' || error.code === 'POLICY_DENIED') {
    const fallback = '权限策略拒绝了这项操作';
    const line = stripAnsi(error.message ?? '').split(/[\r\n]/, 1)[0] ?? '';
    if (
      /[{}]|\b(?:bearer|authorization|password|secret|token|api[_-]?key)\s*[:=\s]|(?:sk-|ghp_)\w+/i.test(line)
    )
      return fallback;
    const reason = sanitizeToolErrorText(line.replace(/[\p{Cc}\p{Cf}]/gu, ' '));
    return /^(?:工具调用失败|权限策略拒绝了这项操作|(?:permission|policy|access)[ _]denied[.!]?)$/i.test(
      reason,
    )
      ? fallback
      : '策略拒绝 · ' + reason;
  }
  if (error.code === 'TOOL_TIMEOUT' || error.code === 'TIMEOUT') return '工具执行超时';
  if (error.code === 'PROGRAM_INVALID') return '不支持直接运行该程序格式';
  if (error.code === 'TOOL_NOT_FOUND' || error.code === 'UNKNOWN_TOOL' || error.code === 'UNRESOLVED_TOOL')
    return '未找到该工具';
  if (error.code === 'INVALID_TEAM_CONFIG') {
    const parent = /^unknown parent (.+) for team member ([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(
      error.message ?? '',
    );
    if (parent) return '团队配置无效 · 成员 ' + parent[2] + ' 引用了未定义的父级 ' + parent[1];
  }
  if (error.code === 'WORKSPACE_PATH_INVALID') {
    if (error.message === 'Invalid path syntax') return '路径格式无效';
    if (error.message === 'Path not found in the current workspace') return '当前工作区中没有该路径';
    if (error.message?.startsWith('Path not found inside the container.'))
      return '容器内没有该路径，请检查挂载位置';
    if (error.message === 'Container denied access to this path') return '容器拒绝访问该路径';
    if (error.message === 'Container path unavailable') return '容器内路径不可用';
    if (error.message === 'Path excluded from workspace search') return '该路径不在搜索范围内';
    if (error.message?.startsWith('Target is a directory.')) return '目标是目录，请指定文件路径';
    if (error.message?.startsWith('Target is a file.')) return '目标是文件，请指定目录路径';
    if (
      error.message?.endsWith('must stay inside the workspace') ||
      error.message?.endsWith('cannot traverse outside workspace')
    )
      return '参数路径超出工作区';
    if (error.message?.endsWith('references a protected path')) return '参数指向受保护路径';
    return '路径不可用或超出工作区';
  }
  const empty = error.message?.match(/^([\w.]+) must not be empty$/);
  if (error.code === 'INVALID_ARGUMENTS' && empty) return `${empty[1]} 不能为空`;
  if (error.code === 'INVALID_ARGUMENTS' || error.code === 'VALIDATION_ERROR') {
    const clean = error.message ? sanitizeToolErrorText(error.message) : '';
    return clean && clean !== '工具调用失败' ? `参数校验失败 · ${clean}` : '参数校验失败';
  }
  return error.message ? sanitizeToolErrorText(error.message) : error.code;
}

export interface UnifiedToolBlockInput {
  readonly toolName?: string | undefined;
  readonly toolBlock?: ToolBlock | undefined;
  readonly toolArguments?: string | undefined;
  readonly toolData?: unknown;
  readonly toolOutput?: string | undefined;
  readonly toolStatus?: 'success' | 'error' | 'denied' | 'cancelled' | string | undefined;
  readonly error?:
    | RenderProgressEvent['error']
    | {
        readonly code: string;
        readonly message?: string | undefined;
        readonly diagnosticId?: string | undefined;
      }
    | undefined;
  readonly detail: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJsonSafe(raw: string | undefined): unknown {
  if (!raw?.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function toolArgs(raw: string | undefined) {
  const parsed = asRecord(parseJsonSafe(raw));
  return parsed.kind === 'json' ? asRecord(parsed.value) : parsed;
}

// Only a complete single-file patch carries both the target and exact hunk counts.
function patchStats(raw: string | undefined): ConversationEntry['patchStats'] {
  const patch = toolArgs(raw).input;
  if (typeof patch !== 'string' || !patch.trimEnd().endsWith('*** End Patch')) return;
  let path: string | undefined;
  let added = 0;
  let removed = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
    else if (line.startsWith('*** ')) {
      const header = /^\*\*\* (?:Add|Update) File: (.+)$/.exec(line);
      if (!header) continue;
      if (path) return;
      path = header[1];
    }
  }
  if (path) return { path, added, removed };
}

export function groupToolEntry<T extends ConversationEntry>(
  event: RenderProgressEvent,
  previous: ConversationEntry | undefined,
  next: T,
): T {
  const settled = event.type === 'tool.call.settled';
  const at = event.occurredAt ? Date.parse(event.occurredAt) : NaN;
  const start = event.type === 'tool.call.started' ? at : previous?.startedAtMs;
  const stats =
    event.type === 'tool.call.requested' && event.toolName === 'apply_patch'
      ? patchStats(event.toolArguments)
      : previous?.patchStats;
  const applied = settled && event.toolStatus === 'success' && event.effect === 'applied';
  const detail = [...new Set([previous?.detail, next.detail].filter(Boolean))].join('\n');
  return {
    ...next,
    text: settled ? next.text : next.text || previous?.text || '',
    ...(detail ? { detail } : {}),
    ...(start !== undefined && Number.isFinite(start)
      ? !settled
        ? { startedAtMs: start }
        : at >= start
          ? { durationMs: at - start }
          : {}
      : {}),
    ...(stats && (!settled || applied) ? { patchStats: stats } : {}),
    ...(stats && applied ? { activityLabel: stats.path } : {}),
  };
}

function resolveToolBlock(input: UnifiedToolBlockInput): ToolBlock | undefined {
  if (input.toolBlock) return input.toolBlock;
  const name = input.toolName;
  if (!name) return undefined;
  const args = toolArgs(input.toolArguments);
  const data = input.toolData !== undefined ? input.toolData : parseJsonSafe(input.toolOutput);
  const dataObj = asRecord(data);
  const str = (value: unknown, limit: number) =>
    typeof value === 'string' ? value.trim().slice(0, limit) : '';

  if (name === 'security_record_fact') {
    const id = str(dataObj.id, 80);
    const category = str(dataObj.category, 80);
    return {
      kind: 'fact',
      ...(id ? { id } : {}),
      ...(category ? { category } : {}),
    };
  }
  if (name === 'security_record_hypothesis') {
    const id = str(dataObj.id, 80);
    const status = str(dataObj.status, 80);
    return {
      kind: 'hypothesis',
      ...(id ? { id } : {}),
      ...(status ? { status } : {}),
    };
  }
  if (name === 'security_skill' || name === 'skill') {
    const skill = str(dataObj.skill ?? args.skill, 512);
    switch (args.action) {
      case 'list':
        return {
          kind: 'skill',
          action: 'list',
          count: Array.isArray(dataObj.skills) ? dataObj.skills.length : 0,
        };
      case 'load':
        return { kind: 'skill', action: 'load', skill };
      case 'read_ref':
      case 'read_resource':
        return { kind: 'skill', action: 'read', skill, path: str(dataObj.path ?? args.path, 1024) };
    }
    return undefined;
  }
  if (name === 'web_search') {
    const query = str(args.query, 512);
    const count = Array.isArray(data)
      ? data.length
      : typeof dataObj.count === 'number'
        ? dataObj.count
        : undefined;
    return { kind: 'web_search', query, ...(count !== undefined ? { count } : {}) };
  }
  if (name === 'web_fetch') {
    return { kind: 'web_fetch', url: str(args.url, 2048) };
  }
  return undefined;
}

function formatFetchTarget(rawUrl: string): { host: string; hostPath: string } {
  const parsed = URL.parse(rawUrl);
  if (!parsed) {
    const cleaned = rawUrl.replace(/^https?:\/\//i, '').trim() || 'page';
    const slash = cleaned.indexOf('/');
    return { host: slash >= 0 ? cleaned.slice(0, slash) : cleaned, hostPath: cleaned };
  }
  const pathPart = parsed.pathname === '/' && !parsed.search ? '' : `${parsed.pathname}${parsed.search}`;
  return { host: parsed.host, hostPath: `${parsed.host}${pathPart}` };
}

export function renderUnifiedToolBlock(input: UnifiedToolBlockInput): ConversationEntry | undefined {
  const block = resolveToolBlock(input);
  if (!block) return undefined;
  const status = input.toolStatus;
  const normalizedError = input.error
    ? {
        code: input.error.code,
        diagnosticId: input.error.diagnosticId ?? '',
        ...(input.error.message ? { message: input.error.message } : {}),
      }
    : undefined;

  if (block.kind === 'web_search') {
    const query = block.query || 'web_search';
    if (status === 'cancelled') {
      return { block: 'web', tone: 'muted', text: `⊕ SEARCH · ${query} · 已取消`, detail: input.detail };
    }
    if (status && status !== 'success') {
      return {
        block: 'web',
        tone: 'error',
        text: `✕ SEARCH · ${query} · ${toolErrorSummary(normalizedError)}`,
        detail: input.detail,
      };
    }
    const countSuffix = block.count !== undefined ? ` (${block.count} 条结果)` : '';
    return { block: 'web', text: `⊕ SEARCH · ${query}${countSuffix}`, detail: input.detail };
  }

  if (block.kind === 'web_fetch') {
    const { host, hostPath } = formatFetchTarget(block.url);
    if (status === 'cancelled') {
      return { block: 'web', tone: 'muted', text: `⊕ FETCH · ${hostPath} · 已取消`, detail: input.detail };
    }
    if (status && status !== 'success') {
      return {
        block: 'web',
        tone: 'error',
        text: `✕ FETCH · ${host || 'page'} · ${toolErrorSummary(normalizedError)}`,
        detail: input.detail,
      };
    }
    return { block: 'web', text: `⊕ FETCH · ${hostPath}`, detail: input.detail };
  }

  if (status && status !== 'success') return undefined;

  if (block.kind === 'fact' || block.kind === 'hypothesis') {
    const metadata = [block.id, block.kind === 'fact' ? block.category : block.status]
      .filter(Boolean)
      .join(' · ');
    const label = block.kind === 'fact' ? '◆ LEDGER · 事实已写入' : '◇ LEDGER · 假设已写入';
    return {
      block: 'ledger',
      text: metadata ? label + ' (' + metadata + ')' : label,
      detail: input.detail,
    };
  }
  switch (block.action) {
    case 'load':
      return { block: 'skill', text: '◈ SKILL · 已加载 ' + block.skill, detail: input.detail };
    case 'read':
      return {
        block: 'skill',
        text: '◈ SKILL · 已读取 ' + block.skill + ' / ' + block.path,
        detail: input.detail,
      };
    case 'list':
      return { block: 'skill', text: '◈ SKILL · 已列出技能 (' + block.count + ')', detail: input.detail };
  }
}

function parseMcpToolLabel(name: string): string | undefined {
  if (!name.startsWith('mcp_')) return undefined;
  const body = name.slice(4).replace(/__[a-f0-9]{10,}$/i, '');
  const sep = body.indexOf('_');
  if (sep <= 0 || sep >= body.length - 1) return body || name;
  return `${body.slice(0, sep)}: ${body.slice(sep + 1)}`;
}

function compactCommandLabel(target: string | undefined, fallback: string): string {
  const raw = (target ?? fallback).replace(/\s+/g, ' ').trim();
  return raw.length > 48 ? `${raw.slice(0, 47)}…` : raw;
}

export function renderConversationEvent(event: RenderProgressEvent): ConversationEntry | undefined {
  if (isHiddenToolEvent(event)) return;
  const rendered = renderProgressEvent(event);
  const actor = event.memberId ? `:${event.memberId}` : '';
  switch (event.type) {
    case 'run.team.message.sent': {
      const from = event.from ?? '?';
      const to = event.to ?? '?';
      const body = renderAssistantText(event.text ?? '').trim();
      return {
        text: body,
        header: `${from} → ${to}`,
        activity: 'team_report',
        activityLabel: from,
        detail: body,
      };
    }
    case 'message.assistant.added': {
      const text = renderAssistantText(event.text ?? '');
      if (!text.trim()) return;
      return !event.memberId || event.memberId === 'main'
        ? { text }
        : {
            text: '',
            detail: `${event.memberId === 'planner' ? '[Planner]' : `[Team] ${event.memberId}`}\n${text}`,
          };
    }
    case 'model.requested':
      return { text: '', detail: `[Model${actor}] request ${event.requestId ?? ''}` };
    case 'model.responded':
      return event.text?.trim()
        ? { text: event.text }
        : { text: '', detail: `[Model${actor}] response ${event.requestId ?? ''}` };
    case 'run.team.planned':
      return {
        text: event.fallback
          ? `[fallback:single] 规划回退至主助手直接处理${event.reason ? `（${event.reason}）` : ''}`
          : event.summary || (event.decision === 'team' ? '已分配团队任务' : '由主助手处理'),
        ...(event.fallback ? {} : { activity: 'team_plan' as const }),
        ...(rendered ? { detail: rendered } : {}),
      };
    case 'run.search.started':
      return {
        text: `› 启动选择性树搜索 · ${event.trigger ?? 'unknown'}${event.goal ? ` · ${event.goal}` : ''}`,
        ...(rendered ? { detail: rendered } : {}),
      };
    case 'run.search.branch.created':
      return {
        text: event.degradedToReadonly ? `› 分支 ${event.branchId ?? '?'} · ${searchDegradedNotice}` : '',
        ...(rendered ? { detail: rendered } : {}),
      };
    case 'run.search.branch.evaluated':
      return {
        text:
          event.verdict === 'pruned'
            ? `› 分支 ${event.branchId ?? '?'} 已剪枝${event.reflection ? ` · ${event.reflection}` : ''}`
            : event.verdict === 'solved'
              ? `› 分支 ${event.branchId ?? '?'} 已解决`
              : '',
        ...(rendered ? { detail: rendered } : {}),
      };
    case 'run.search.converged':
      return {
        text: `› 树搜索收敛 · ${event.outcome ?? 'unknown'}${event.winnerBranchId ? ` · 胜出分支 ${event.winnerBranchId}` : ''}${event.mergedFiles?.length ? ` · 合并 ${event.mergedFiles.length} 个文件` : ''}`,
        ...(rendered ? { detail: rendered } : {}),
      };
    case 'tool.call.requested':
      return { text: '', detail: [rendered, event.toolArguments].filter(Boolean).join('\n') };
    case 'tool.call.started':
      return {
        text: '',
        detail: `[Tool${actor}] ${event.toolName ?? 'tool'} started (${event.toolCallId ?? ''})`,
      };
    case 'tool.call.settled': {
      const name = event.toolName ?? 'tool';
      const error = event.error;
      const detail = [
        `[Tool${actor}] ${name} ${event.toolStatus ?? ''} (${event.toolCallId ?? ''})`,
        event.effect ? `Effect: ${event.effect}` : '',
        error ? `${error.code} ${error.message ?? ''} (diagnosticId=${error.diagnosticId})` : '',
        event.toolOutput,
      ]
        .filter(Boolean)
        .join('\n');
      const isCommand = name === 'shell' || name === 'run_process' || name === 'run_readonly_command';
      const nonZeroCommand =
        isCommand &&
        (name !== 'shell' || event.toolStatus === 'success') &&
        Boolean(event.exitSignal || (event.exitCode !== undefined && event.exitCode !== 0));
      if (nonZeroCommand) {
        const status = event.exitSignal ? `signal ${event.exitSignal}` : `exit ${event.exitCode}`;
        const summary = `› ${event.toolTarget ?? name} · ${status}`;
        const preview = firstMeaningfulOutputLine(event.toolOutput ?? event.error?.message);
        return {
          text: preview ? `${summary}\n  ${preview}` : summary,
          tone: 'warn',
          detail: [summary, detail].join('\n'),
        };
      }
      const unified = renderUnifiedToolBlock({
        toolName: name,
        toolBlock: event.toolBlock,
        toolArguments: event.toolArguments,
        toolOutput: event.toolOutput,
        toolStatus: event.toolStatus,
        error,
        detail,
      });
      if (unified) return unified;
      if (event.toolStatus === 'cancelled') return { text: `› ${name} · 已取消`, tone: 'muted', detail };
      if (event.toolStatus !== 'success') {
        return { text: `✕ ${name} · ${toolErrorSummary(error)}`, tone: 'error', detail };
      }
      if (
        name === 'list_dir' ||
        name === 'read_file' ||
        name === 'search_files' ||
        name === 'glob' ||
        name === 'grep'
      )
        return {
          text: '',
          activity: name,
          ...(event.toolTarget ? { activityLabel: event.toolTarget } : {}),
          detail,
        };
      if (name === 'read_tool_result') return { text: '', activity: 'read_file', detail };
      if (name === 'edit_file' || name === 'apply_patch') {
        if (event.effect === 'none')
          return { text: `✓ 文件已符合要求 · ${event.toolTarget ?? name}`, detail };
        return {
          text: `› 已修改 ${event.toolTarget ?? '文件'}`,
          activity: 'edit_file',
          ...(event.toolTarget ? { activityLabel: event.toolTarget } : {}),
          detail,
        };
      }
      if (name === 'write_file')
        return {
          text: `› 已写入 ${event.toolTarget ?? '文件'}`,
          activity: 'write_file',
          ...(event.toolTarget ? { activityLabel: event.toolTarget } : {}),
          detail,
        };
      if (isCommand) {
        const label = compactCommandLabel(event.toolTarget, name);
        const summary = `› ${label} · exit 0`;
        return {
          text: '',
          activity: 'command',
          activityLabel: label,
          detail: [summary, detail].join('\n'),
        };
      }
      if (
        name === 'start_process' ||
        name === 'read_process' ||
        name === 'write_process' ||
        name === 'stop_process'
      ) {
        const verb =
          name === 'start_process'
            ? '启动'
            : name === 'stop_process'
              ? '停止'
              : name === 'write_process'
                ? '输入'
                : '读取';
        const target = event.toolTarget ? `${verb} ${event.toolTarget}` : `${verb}进程`;
        return { text: '', activity: 'process', activityLabel: target, detail };
      }
      if (name === 'todo_write') {
        const todos = Array.isArray(event.todos) ? event.todos : [];
        const done = todos.filter((item) => item.status === 'completed').length;
        return { text: `› 已更新待办 (${done}/${todos.length})`, activity: 'todo', detail };
      }
      if (name === 'spawn_team') {
        return { text: '', activity: 'team_plan', detail };
      }
      if (
        name === 'team_steer_member' ||
        name === 'team_stop_member' ||
        name === 'team_notify_parent' ||
        name === 'submit_plan'
      ) {
        const label =
          name === 'team_steer_member'
            ? `转向 ${event.toolTarget ?? '成员'}`
            : name === 'team_stop_member'
              ? `停止 ${event.toolTarget ?? '成员'}`
              : name === 'team_notify_parent'
                ? '汇报进度'
                : '提交计划';
        return { text: '', activity: 'team_control', activityLabel: label, detail };
      }
      const mcpLabel = parseMcpToolLabel(name);
      if (mcpLabel) {
        return { text: `⊕ MCP · ${mcpLabel}`, activity: 'mcp', activityLabel: mcpLabel, detail };
      }
      const otherLabel = event.toolTarget ? `${name} (${event.toolTarget})` : name;
      return { text: `› ${otherLabel}`, activity: 'tool_other', activityLabel: otherLabel, detail };
    }
    case 'tool.call.failed':
      return {
        text: `✕ ${event.toolName ?? 'tool'} · ${toolErrorSummary(event.error)}`,
        tone: 'error',
        detail: `[Tool${actor}] ${event.toolName ?? 'tool'} (${event.toolCallId ?? ''}) · ${event.error?.code ?? 'failed'} ${event.error?.message ?? ''}${event.error?.diagnosticId ? ` (diagnosticId=${event.error.diagnosticId})` : ''}`,
      };
    case 'tool.call.denied':
      return {
        text: `✕ ${event.toolName ?? 'tool'} · 权限或审批被拒绝`,
        tone: 'error',
        detail: `[Tool${actor}] ${event.toolName ?? 'tool'} (${event.toolCallId ?? ''}) · ${event.reason ?? event.type}`,
      };
    case 'tool.call.rejected':
      return {
        text: `✕ ${event.toolName ?? 'tool'} · ${event.error ? toolErrorSummary(event.error) : '参数校验失败'}`,
        tone: 'error',
        detail: `[Tool${actor}] ${event.toolName ?? 'tool'} (${event.toolCallId ?? ''}) · ${event.error?.code ?? 'rejected'} ${event.error?.message ?? ''}${event.error?.diagnosticId ? ` (diagnosticId=${event.error.diagnosticId})` : ''}`,
      };
    case 'tool.call.outcome_unknown':
      return {
        text: `✕ ${event.toolName ?? 'tool'} · 执行结果待核对`,
        tone: 'error',
        detail: `[Tool${actor}] ${event.toolCallId ?? ''} · ${event.reason ?? 'outcome unknown'}`,
      };
    case 'tool.approval.requested':
      return {
        text: '',
        detail: [rendered, event.approval?.reason, ...(event.approval?.resources ?? [])]
          .filter(Boolean)
          .join('\n'),
      };
    case 'tool.approval.resolved':
      return {
        text: '',
        detail: `${rendered ?? '[Approval]'} ${event.toolName ?? ''} (${event.toolCallId ?? ''})`,
      };
    case 'run.failed': {
      const delivery = deliveryFailure(event.error);
      if (delivery) return { text: delivery, tone: 'warn' };
      const label = event.limit
        ? {
            modelAttempts: '模型请求',
            toolCalls: '工具调用',
            steps: '运行步骤',
            tokens: '累计 token',
            context: '上下文 token',
            timeMs: '运行时间',
            modelOutput: '模型输出 token',
          }[event.limit.resource]
        : undefined;
      const limit = event.limit;
      const reason =
        limit?.resource === 'context'
          ? `${event.error?.code === 'CONTEXT_CHECKPOINT' ? '上下文接近上限' : '上下文超出上限'} · 预计 ${limit.required ?? limit.used}/${limit.max} token`
          : limit?.resource === 'timeMs'
            ? [
                '达到运行时间上限',
                formatDuration(limit.used) + '/' + formatDuration(limit.max),
                ...(limit.required === undefined ? [] : ['预计需要 ' + formatDuration(limit.required)]),
              ].join(' · ')
            : event.error?.code === 'context_overflow'
              ? '服务商报告上下文超出上限'
              : label && limit
                ? `达到${label}上限 · ${limit.used}/${limit.max}${limit.required === undefined ? '' : ` · 预计需要 ${limit.required}`}`
                : event.error?.code === 'LIMIT'
                  ? '已耗尽运行额度'
                  : `运行失败 · ${event.error?.code ?? 'UNKNOWN'}${event.error?.message ? ` · ${event.error.message}` : ''}`;
      const unknown =
        limit?.triggeredByUnknownUsage && limit.unknownUsageTokens !== undefined
          ? ` · 未知用量预估占用 ${formatTokenExact(limit.unknownUsageTokens)} token，触发本次上限`
          : '';
      const hardContextLimit =
        event.error?.code === 'context_overflow' ||
        (limit?.resource === 'context' && event.error?.code !== 'CONTEXT_CHECKPOINT');
      const recovery = hardContextLimit
        ? event.checkpoint
          ? ' · 已保存进度。可用 /compact 整理历史后输入 /resume 继续，或缩短当前输入'
          : ' · 可用 /compact 整理历史，或缩短当前输入后再试'
        : event.checkpoint
          ? ' · 已保存进度，输入 /resume 继续'
          : '';
      const text = `${reason}${unknown}${recovery}`;
      return { text, detail: [text, rendered].filter(Boolean).join('\n') };
    }
    case 'run.completed':
      return event.completionWarning ? { text: event.completionWarning.message, tone: 'warn' } : undefined;
    case 'run.cancelled':
      return { text: '运行已取消', ...(rendered ? { detail: rendered } : {}) };
    case 'turn.interrupted':
      return rendered ? { text: stripAnsi(rendered), tone: 'warn' } : undefined;
    case 'step.started':
      return { text: '', detail: `[Step${actor}] ${event.step?.kind ?? ''} started (${event.stepId ?? ''})` };
    case 'model.failed':
      return rendered ? { text: modelFailureMessage(event.error), detail: rendered } : undefined;
    default:
      return rendered ? { text: '', detail: rendered } : undefined;
  }
}

export function configApprovalLines(pending: PendingApprovalView): string[] | undefined {
  if (pending.toolName !== 'saturn_config' || pending.resources.length !== 4) return;
  const [detail, maximum, before, after] = pending.resources;
  if (!before?.startsWith('before:') || !after?.startsWith('after:')) return;
  const [target, mode, defaults, ceiling] = detail!.split(' · ');
  if (!target || !mode || !defaults || !ceiling) return;
  return [
    target
      .replace(/^apply /, '保存 ')
      .replace(/^rollback /, '撤销 ')
      .replace('user TOML', '用户配置')
      .replace('workspace TOML', '工作区配置')
      .replace('explicit TOML', '指定配置') +
      ' · ' +
      mode,
    defaults.replace('default_concurrency ', '默认并发 '),
    maximum!.replace('max_concurrency ', '配置上限 ').replaceAll('inherited', '继承'),
    ceiling.replace('ceiling ', '生效上限 '),
  ];
}

export function renderApprovalPrompt(pending: PendingApprovalView): string {
  const configLines = configApprovalLines(pending);
  const inner = [
    `${yellow('[Approval Required]')}${pending.memberId ? ` [${pending.memberId}]` : ''} Tool: ${bold(pending.toolName)} ${dim(`(${pending.toolCallId})`)}`,
    `  Approval ID: ${pending.approvalId}`,
    ...(configLines ?? [
      ...(pending.reason ? [`  Reason:      ${pending.reason}`] : []),
      ...(pending.resources.length ? [`  Resources:   ${pending.resources.join(', ')}`] : []),
    ]),
    `  ${bold('[y]')} 批准 / ${bold('[n]')} 拒绝 / ${bold('[d]')} 暂缓`,
  ];
  if (!process.stdout.isTTY) return inner.join('\n');
  const cols = process.stdout.columns ?? 88;
  const maxLine = Math.max(...inner.map((line) => stringDisplayWidth(line)));
  if (maxLine > cols - 4) {
    const rule = yellow('─'.repeat(Math.max(20, Math.min(84, cols - 2))));
    return [rule, ...inner, rule].join('\n');
  }
  const contentWidth = Math.max(Math.min(60, cols - 4), maxLine);
  const bar = '─'.repeat(contentWidth + 2);
  const boxed = [
    yellow(`╭${bar}╮`),
    ...inner.map((line) => {
      const pad = ' '.repeat(Math.max(0, contentWidth - stringDisplayWidth(line)));
      return `${yellow('│')} ${line}${pad} ${yellow('│')}`;
    }),
    yellow(`╰${bar}╯`),
  ];
  return boxed.join('\n');
}

export function renderTeamBoard(team: TeamQueryResult): string {
  const taskByMember = new Map(team.tasks.map((task) => [task.memberId, task]));
  const lines = [`${cyan('[Team]')} Run ${team.runId} | concurrency=${team.concurrency}`];
  if (team.plan) {
    const fallbackBadge = team.plan.fallback ? ` ${yellow('[fallback:single]')}` : '';
    lines.push(
      `${magenta('[Planner]')} decision=${team.plan.decision}${fallbackBadge} | reason: ${team.plan.reason}`,
    );
    if (team.plan.summary) lines.push(`  summary: ${team.plan.summary}`);
  }
  lines.push(
    renderTeamTree(
      team.members.map((member) => ({
        id: member.id,
        parent: member.parent,
        status: member.status,
        task: taskByMember.get(member.id)?.task,
      })),
    ),
  );
  for (const member of team.members) {
    if (member.id !== 'main') lines.push('  ' + member.id + ' · ' + member.agentSessionId);
  }
  if (team.inbox?.length) {
    lines.push(`${cyan('[Inbox]')} (${team.inbox.length})`);
    for (const msg of team.inbox) {
      lines.push(`  ${msg.from} -> ${msg.to} [${msg.readAt ? 'read' : 'unread'}] ${msg.sentAt}`);
      lines.push(`    ${msg.text}`);
    }
  }
  return lines.join('\n');
}

export function renderHostStatus(status: HostStatusSnapshot): string {
  const lines = [
    `${cyan('[Host]')} epoch=${status.epoch} cursor=${status.cursor}`,
    `  configSource:   ${status.configSource ?? 'none'}`,
    `  workspaceTools: ${String(status.workspaceTools ?? false)}`,
  ];
  if (status.defaultProfile) lines.push(`  defaultProfile: ${status.defaultProfile}`);
  if (status.profiles?.length) {
    lines.push('  Profiles:');
    for (const profile of status.profiles) {
      const readiness = profile.ready ? green('ready') : yellow('missing-credential');
      lines.push(
        `    - ${profile.name} [${readiness}]${profile.modelId ? ` model=${profile.modelId}` : ''}${profile.protocol ? ` protocol=${profile.protocol}` : ''}${profile.baseURL ? ` url=${profile.baseURL}` : ''}`,
      );
      if (profile.pool) {
        lines.push(
          '      pool: ' +
            profile.pool.active +
            '/' +
            profile.pool.total +
            ' active, ' +
            profile.pool.failovers +
            ' failovers',
        );
        for (const m of profile.pool.members)
          lines.push(
            '      #' +
              m.member +
              ' in-flight=' +
              m.inFlight +
              ' requests=' +
              m.requests +
              ' tokens=' +
              m.tokens +
              (m.available === false
                ? ' unavailable'
                : m.cooldownUntil
                  ? ' cooldown until ' + new Date(m.cooldownUntil).toLocaleString()
                  : ''),
          );
      }
      if (profile.requestedEffort || profile.thinkingBudget)
        lines.push(
          '      effort: ' +
            (profile.requestedEffort ? profile.requestedEffort + ' → ' : '') +
            (profile.reasoningEffort ?? 'auto') +
            (profile.thinkingBudget ? ' (' + profile.thinkingBudget + ' thinking tokens)' : ''),
        );
    }
  }
  if (status.modes?.length) lines.push(`  Modes:       ${status.modes.join(', ')}`);
  if (status.sandbox) {
    lines.push(
      `  Sandbox:     ${status.sandbox.backend} (${status.sandbox.state}${status.sandbox.fallbackActive ? ', unsafe-fallback' : ''})${status.sandbox.image ? ` image=${status.sandbox.image}` : ''}`,
    );
  }
  if (status.skills?.length) lines.push(`  Skills:      ${status.skills.join(', ')}`);
  if (status.teamPresets?.length) lines.push(`  TeamPresets: ${status.teamPresets.join(', ')}`);
  return lines.join('\n');
}

export function renderRunDetails(details: Partial<RunQueryResult>): string {
  const lines = [
    `${cyan('[Run]')} ${details.runId ?? '(unknown)'} status=${bold(details.status ?? 'unknown')}${details.pauseReason ? ` pauseReason=${details.pauseReason}` : ''}`,
  ];
  if (details.pluginBlock)
    lines.push(red(`  Blocked: ${details.pluginBlock.code} ${details.pluginBlock.message}`));
  if (details.error) {
    lines.push(
      red(
        `  Error: ${formatDiagnosticReference(details.error)}${details.error.message ? ` · ${details.error.message}` : ''}`,
      ),
    );
  }
  for (const turn of details.turns ?? []) {
    lines.push(`  Turn ${turn.id}: ${turn.status}`);
  }
  for (const step of details.steps ?? []) {
    lines.push(`  Step ${step.id}: ${step.kind} (${step.status})`);
  }
  for (const tool of details.tools ?? []) {
    const approvalText =
      tool.approval?.status === 'pending' ? ` [pending approval ${tool.approval.request.approvalId}]` : '';
    lines.push(`  Tool ${tool.call.id}: ${tool.call.toolName} (${tool.status})${approvalText}`);
    if (tool.result) {
      lines.push(
        `    outcome=${tool.result.outcome.status}${tool.result.effect ? ` effect=${tool.result.effect}` : ''}`,
      );
    }
    const error = tool.result?.outcome.error ?? tool.lastFailure?.error;
    if (error && !isHiddenToolError(error)) lines.push(`    Error: ${error.code} ${error.message}`);
    if (tool.call.arguments !== undefined) {
      lines.push(`    arguments=${JSON.stringify(tool.call.arguments)}`);
    }
  }
  return lines.join('\n');
}

export function renderConfigSummary(
  inspection: UserConfigInspection,
  status?: HostStatusSnapshot,
  checking = false,
  availableModes = status?.availableModes,
  ui = cliDisplay(),
) {
  const { workspaceConfig, userConfig } = inspection.files;
  const file = workspaceConfig.exists ? workspaceConfig : userConfig.exists ? userConfig : undefined;
  const ready = status?.profiles?.some((p) => p.name === status.defaultProfile && p.ready);
  const title = checking ? '配置检查' : '当前设置';
  const result = !file ? '! 未找到配置' : !status ? '✓ 本地配置有效' : ready ? '✓ 通过' : '! 默认模型未就绪';
  const lines = [
    (process.stdout.isTTY ? ui.title(title) : '[Config] ' + title) +
      (checking ? '  ' + ui.paint(result.startsWith('✓') ? 'status.success' : 'accent', result) : ''),
    '',
    ui.key('工作区', ui.pathText(inspection.workdir)),
    ui.key('配置文件', file ? ui.pathText(file.path) : '未找到 config.toml'),
    ui.key('工作台', status ? '已连接' : '未连接', status ? 'status.success' : 'muted'),
    ui.hint('默认模型', status ? (status.defaultProfile ?? '未设置') : '未获取'),
  ];
  if (checking) {
    if (availableModes) lines.push(ui.key('可用模式', availableModes.length + ' 个'));
    lines.push(
      '',
      !file
        ? ui.hint('添加服务', 'saturn provider add')
        : status && !ready
          ? ui.hint('管理服务', 'saturn provider')
          : ui.hint('查看模式', 'saturn mode list'),
    );
  }
  return lines.join('\n');
}

export function renderConfigCheck(
  inspection: UserConfigInspection,
  status?: HostStatusSnapshot,
  availableModes = status?.availableModes,
) {
  return renderConfigSummary(inspection, status, true, availableModes);
}

export function renderConfigInit(result: InitUserConfigResult) {
  const ui = cliDisplay();
  return [
    ui.title('用户设置'),
    '',
    ui.key('配置文件', ui.pathText(result.configPath) + (result.configCreated ? '（已创建）' : '（已存在）')),
    ui.key(
      '密钥文件',
      ui.pathText(result.credentialsPath) + (result.credentialsCreated ? '（已创建）' : '（已存在）'),
    ),
  ].join('\n');
}
export function renderUsageCard(usage: SessionUsageView): string {
  const inputLimit = usage.latest?.windowInputTokens;
  const estimatedInput = usage.latest?.estimatedInputTokens;
  const window = usage.contextWindow;
  const ctxUsed = usage.latest ? usage.latest.inputTokens + usage.latest.outputTokens : undefined;
  const ctxLine =
    ctxUsed !== undefined && window && window > 0
      ? `${formatTokenCompact(ctxUsed)} / ${formatTokenCompact(window)} (${((ctxUsed / window) * 100).toFixed(1)}%)`
      : window && window > 0
        ? `— / ${formatTokenCompact(window)}`
        : ctxUsed !== undefined
          ? `${formatTokenCompact(ctxUsed)} / —`
          : '—';

  const formatBucket = (label: string, bucket: SessionUsageView['total']) => {
    const cacheRate = formatCacheRate(bucket.inputTokens, bucket.cachedInputTokens);
    return `  ${label.padEnd(6)} Input ${formatTokenExact(bucket.inputTokens)} · Cache ${formatTokenCompact(bucket.cachedInputTokens)} (${cacheRate}) · Output ${formatTokenExact(bucket.outputTokens)} · Reasoning ${formatTokenCompact(bucket.reasoningTokens)}${bucket.unknownUsageRequests ? ` · 用量未知 ${formatTokenExact(bucket.unknownUsageRequests)} 次请求` : ''}`;
  };

  const liveTps = usage.liveOutputTokensPerSec;
  const latestTps = usage.latest?.outputTokensPerSec;
  const avgTps = usage.avgOutputTokensPerSec;
  const speedParts = [
    liveTps !== undefined ? `实时 ${liveTps.toFixed(1)} tok/s` : undefined,
    latestTps !== undefined ? `最近 ${latestTps.toFixed(1)} tok/s` : undefined,
    avgTps !== undefined ? `平均 ${avgTps.toFixed(1)} tok/s` : undefined,
  ].filter(Boolean);
  const speedLine = speedParts.length ? speedParts.join(' · ') : '—';

  const resolvedPricing = resolveModelPricing(usage.modelId, usage.pricing, usage.pricingSource);
  const costLine = resolvedPricing
    ? `${formatUsd(estimateUsageCostUsd(usage.total, resolvedPricing.pricing))} USD (${resolvedPricing.source === 'config' ? 'config.toml 单价' : '参考单价'})`
    : '未配置单价（可在 config.toml 添加 pricing）';

  const auto = usage.autoCompaction;
  const triggerLine = auto?.enabled
    ? auto.thresholdTokens === undefined
      ? '阈值未知'
      : `${formatTokenExact(auto.thresholdTokens)} tokens（发送前估算输入）`
    : '已禁用';
  const lastCompaction = usage.latestCompaction;
  const compactionModes = { manual: '手动', automatic: '自动', background: '后台自动' };
  const compactionLine = lastCompaction
    ? `${lastCompaction.completedAt} · ${lastCompaction.trigger ? compactionModes[lastCompaction.trigger] : '方式未知'} · 替换 ${lastCompaction.replacedCount} 条消息`
    : '暂无';

  const lines = [
    `${cyan('[Usage]')}${usage.modelId ? ` ${bold(usage.modelId)}` : ''}`,
    `  上次完成请求的上下文 (CTX): ${ctxLine}`,
    ...(inputLimit === undefined ? [] : [`  有效输入上限: ${formatTokenExact(inputLimit)} tokens`]),
    ...(estimatedInput === undefined
      ? []
      : [`  上次请求的输入估算: ${formatTokenExact(estimatedInput)} tokens`]),
    ...(auto ? [`  自动压缩触发线: ${triggerLine}`] : []),
    ...(auto || lastCompaction ? [`  最近一次压缩: ${compactionLine}`] : []),
    formatBucket('主代理:', usage.main),
    ...(usage.subagent.inputTokens > 0 ||
    usage.subagent.outputTokens > 0 ||
    usage.subagent.unknownUsageRequests
      ? [formatBucket('子代理:', usage.subagent)]
      : []),
    formatBucket('合计:  ', usage.total),
    ...(usage.agents?.length
      ? [
          '',
          '  Agent 用量 · 输入已含缓存',
          ...usage.agents.map((a) => {
            const ratio =
              (a.inputTokens + a.outputTokens) /
              Math.max(1, usage.total.inputTokens + usage.total.outputTokens);
            const size = Math.min(12, Math.round(ratio * 12));
            return (
              '  ' +
              a.memberId +
              '  ' +
              '━'.repeat(size) +
              '─'.repeat(12 - size) +
              ' ' +
              (ratio * 100).toFixed(1) +
              '%  ' +
              a.requests +
              ' 次请求 · 输入 ' +
              formatTokenCompact(a.inputTokens) +
              ' · 缓存 ' +
              formatTokenCompact(a.cachedInputTokens) +
              ' · 输出 ' +
              formatTokenCompact(a.outputTokens) +
              (a.unknownUsageRequests ? ' · ' + a.unknownUsageRequests + ' 次未知' : '')
            );
          }),
          '',
        ]
      : []),
    `  输出速度:   ${speedLine}`,
    `  估算花费:   ${costLine}`,
  ];
  return lines.join('\n');
}

export function renderReplHelp(): string {
  return [
    bold('常用命令'),
    '  在 TUI 输入 /mode 等命令后按 Enter 选择，↑↓ 移动，Esc 取消，Tab 补全。',
    '  只查看当前设置时，可在 /mode、/effort、/permission、/session 后加 --info。',
    '  /provider                              添加或更新 AI Provider',
    '  /model [profile] [--save]              选择模型和思考强度（默认当前会话生效）',
    '  /model [profile] --info                查看当前或指定模型的能力与额度，不切换模型',
    '  /effort [level] [--save] | worker <lv> 切换当前模型 / 子代理思考强度',
    '  /mode [name|ref] [--save]              切换当前会话或 Host Mode',
    '  /permission [strict|default|full] [--save]  审批模式：strict / default / full',
    '  /permissions                           查看隔离范围，设置权限上限或撤销授权',
    '  /sandbox                               查看当前沙箱与容器状态',
    '  /artifacts [偏移量]                    查看本会话的成果和导出方法',
    '  /new [title]                           新建并切换到新会话',
    '  /session [sessionId]                   选择历史会话，不恢复执行',
    '  /resume [sessionId|runId]              恢复会话或继续暂停的任务',
    '  /attach [runId]                        重新附着到运行中的任务',
    '  /reconcile                             核对结果未确认的工具操作',
    '  /respond <requestId> ...               回应运行中的交互提问',
    '  /approve <approvalId> | /deny <id>     批准或拒绝待审批的工具调用',
    '  /steer <instruction>                   向运行中的任务发送转向指令',
    `  /compact [RUN] ${compactionOptionUsage}  压缩上下文`,
    '  /usage                                 查看上下文占用、Token、速率与花费（运行中可用）',
    '  /team [--concurrency N] [--preset NAME] <prompt>  启动 Agent Team 或查看看板',
    '  /board                                 查看团队协作看板与任务状态',
    '  /skill [list|show|toggle|clear] [name] 管理 Skills',
    '  /mcp [list|trust|untrust|show|auth]    管理 MCP 服务与凭据',
    '  /btw <question>                        即时旁白问答（不写入历史）',
    '  /config [show|check|init] [--force]    查看或初始化 ~/.saturn/ 配置',
    '  /export [path]                         导出完整会话为 JSONL',
    '  /cancel [runId] [reason]               取消当前 Run（运行中可立即执行）',
    '  /clear                                 清屏',
    '  /hosts [list|stop|prune]               查看 Host、选择空闲实例或预览清理',
    '  /theme [light|dark|名称] [--save]      无参数切换明暗，--save 保存偏好',
    '  /theme list|reload|reset|export <名称>  预览、重载、重置或导出主题',
    '  /update                                检查并安装 Saturn 更新',
    '  /help                                  命令与快捷键速查',
    '  /shutdown                              关闭当前工作区 Host',
    '  /exit                                  退出 Saturn',
    '',
    renderShortcutHelp(),
  ].join('\n');
}

export function renderShortcutHelp(): string {
  return [
    bold('全屏终端快捷键：'),
    '  Enter                    提交输入或确认选择，运行中立即补充当前任务',
    '  Ctrl+Enter               运行中转向，优先使用草稿，其次使用队首消息',
    '  Shift+Enter / Ctrl+J     在光标处插入换行',
    '  行末 \\ + Enter            插入换行',
    '  ↑ / ↓                    选择命令/参数/侧边栏代理；多行输入内移动光标，首行/末行或空输入时浏览历史',
    '  Tab                      运行中加入待发队列，命令输入时补全',
    '  Ctrl+P / Ctrl+R          命令面板 / 搜索输入历史',
    '  Ctrl+S / Ctrl+G          暂存或恢复草稿 / 外部编辑器',
    '  Ctrl+Z / Ctrl+← →        撤销编辑 / 按词移动',
    '  Ctrl+F                   搜索执行记录',
    '  Esc Esc                  空闲时清空草稿，可按 ↑ 找回',
    '  Esc                      退出当前视图或返回 main，在 main 撤回消息，空输入时确认停止任务',
    '  ← / →                    按字符移动光标；空输入按 → 切到右侧栏',
    '  Home / Ctrl+A            移到输入开头',
    '  End / Ctrl+E             移到输入末尾',
    '  Backspace / Delete       删除光标前/后的字符',
    '  Ctrl+U                   删除光标之前的输入',
    '  Ctrl+W                   删除光标前一个词',
    '  Ctrl+Y                   复制当前输入框全部内容（/btw 浮层中按 c 或 Ctrl+Y 复制回答）',
    '  滚轮 / PgUp / PgDn       滚动对话历史、输入框或浮层；拖选期间支持边缘自动滚屏与滚轮延伸选区；右键复制选区',
    '  Ctrl+O                   切换摘要/详情',
    '  Ctrl+B                   开关侧栏，窄屏临时展开。侧栏内 Tab 换区，/ 筛选',
    '  Ctrl+C                   运行时分离；空闲时清空输入；空输入时连按两次退出',
    '  y / n / d                审批时批准 / 拒绝 / 暂缓',
    '  Ctrl+C                   审批时暂缓并关闭审批框',
  ].join('\n');
}
