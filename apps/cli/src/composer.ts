import type {
  DiscoveredSkillSummary,
  HostMcpServerSummary,
  HostProfileSummary,
  ModeSummary,
} from '@saturn-universe/protocol';
import {
  displayGraphemes,
  segmentGraphemes,
  stringDisplayWidth,
  wrapDisplayRanges,
} from './terminal-text.js';

export interface SlashArgOption {
  readonly value: string;
  readonly summary: string;
  readonly current?: boolean | undefined;
  readonly appendSpace?: boolean | undefined;
}

export interface ChoicePrompt {
  readonly page?: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly details?: readonly string[];
  readonly options: readonly {
    readonly id: string;
    readonly label: string;
    readonly meta?: string;
    readonly current?: boolean;
  }[];
}

export interface SlashCommandContext {
  readonly theme?: 'light' | 'dark';
  readonly themeId?: string;
  readonly themeIds?: readonly string[];
  readonly permissionMode?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly workerReasoningEffort?: string | undefined;
  readonly availableReasoningEfforts?: readonly string[] | undefined;
  readonly profileName?: string | undefined;
  readonly modelId?: string | undefined;
  readonly modeRef?: string | undefined;
  readonly activeMode?: ModeSummary | undefined;
  readonly skillRefs: readonly string[];
  readonly disabledSkills?: readonly string[] | undefined;
  readonly configSource?: string | undefined;
  readonly availableProfiles?: readonly HostProfileSummary[] | undefined;
  readonly availableModes?: readonly ModeSummary[] | undefined;
  readonly availableSkills?: readonly string[] | undefined;
  readonly discoveredSkills?: readonly DiscoveredSkillSummary[] | undefined;
  readonly mcpServers?: readonly HostMcpServerSummary[] | undefined;
  readonly availableTeamPresets?: readonly string[] | undefined;
  readonly boardUrl?: string | undefined;
}

export interface SlashCommandHint {
  readonly command: string;
  readonly summary: string;
  readonly takesArgs?: boolean;
  readonly submitWithoutArgs?: boolean;
  readonly currentValue?: (ctx: SlashCommandContext) => string | undefined;
  readonly argOptions?: (args: readonly string[], ctx: SlashCommandContext) => readonly SlashArgOption[];
}

export type PaletteState =
  | {
      readonly kind: 'commands';
      readonly token: string;
      readonly hasSpace: boolean;
      readonly items: readonly (Pick<SlashCommandHint, 'command' | 'summary'> & {
        readonly takesArgs: boolean;
        readonly submitWithoutArgs?: boolean;
        readonly currentBadge: string | undefined;
      })[];
    }
  | {
      readonly kind: 'args';
      readonly command: string;
      readonly currentLabel?: string | undefined;
      readonly prefixArgs: readonly string[];
      readonly partial: string;
      readonly hasSpace: boolean;
      readonly submitWithoutArgs?: boolean | undefined;
      readonly options: readonly SlashArgOption[];
    };

export interface VisualLine {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export const composerTabWidth = 4;

export function composerDisplayText(text: string): string {
  return text.replace(/\t/g, ' '.repeat(composerTabWidth));
}

export function wrapBuffer(buffer: string, innerWidth: number): VisualLine[] {
  return Array.from(wrapDisplayRanges(buffer, innerWidth, composerTabWidth), ({ start, end }) => ({
    text: buffer.slice(start, end),
    startOffset: start,
    endOffset: end,
  }));
}

// At a soft break the cursor belongs to the following row. A hard newline stays on its preceding row.
function visualRowAt(lines: readonly VisualLine[], offset: number): number {
  let low = 0;
  let high = lines.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (lines[mid]!.startOffset <= offset) low = mid;
    else high = mid;
  }
  return low;
}

// One layout per live composer, shared by scrolling, painting and cursor movement.
export class ComposerLayout {
  #buffer: string | undefined;
  #width = 0;
  #rows: VisualLine[] = [];

  rows(buffer: string, width: number): readonly VisualLine[] {
    if (buffer !== this.#buffer || width !== this.#width) {
      this.#rows = wrapBuffer(buffer, width);
      this.#buffer = buffer;
      this.#width = width;
    }
    return this.#rows;
  }

  edit(buffer: string, start: number, end: number, inserted: string): string {
    const next = buffer.slice(0, start) + inserted + buffer.slice(end);
    if (buffer !== this.#buffer) return next;
    const rows = this.#rows;
    let first = visualRowAt(rows, start);
    // Include a preceding soft row: newly joined graphemes can change the break before the edit.
    if (first > 0 && rows[first - 1]!.endOffset === rows[first]!.startOffset) first--;
    const from = rows[first]!.startOffset;
    const newline = buffer.indexOf('\n', end);
    const until = newline < 0 ? buffer.length : newline;
    const last = visualRowAt(rows, until);
    const delta = inserted.length - (end - start);
    const suffix = rows.slice(last + 1);
    rows.length = first;
    for (const row of wrapBuffer(next.slice(from, until + delta), this.#width)) {
      rows.push({ text: row.text, startOffset: from + row.startOffset, endOffset: from + row.endOffset });
    }
    for (const row of suffix) {
      rows.push(
        delta ? { ...row, startOffset: row.startOffset + delta, endOffset: row.endOffset + delta } : row,
      );
    }
    this.#buffer = next;
    return next;
  }
}

export function locateCursor(
  visualLines: readonly VisualLine[],
  cursorOffset: number,
): { row: number; col: number } {
  const row = visualRowAt(visualLines, cursorOffset);
  const line = visualLines[row]!;
  return {
    row,
    col: stringDisplayWidth(composerDisplayText(line.text.slice(0, cursorOffset - line.startOffset))),
  };
}

export function offsetAtColumn(line: VisualLine, column: number): number {
  let width = 0;
  for (const { index, width: cells } of displayGraphemes(line.text, composerTabWidth)) {
    width += cells;
    if (width > column) return line.startOffset + index;
  }
  return line.endOffset;
}

export function prevCharOffset(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  return segmentGraphemes(text).containing(cursor - 1)?.index ?? 0;
}

export function nextCharOffset(text: string, cursor: number): number {
  const current = segmentGraphemes(text).containing(cursor);
  return current ? current.index + current.segment.length : text.length;
}

export function normalizeCursorOffset(text: string, cursor: number): number {
  if (cursor <= 0 || cursor >= text.length) return cursor;
  const current = segmentGraphemes(text).containing(cursor);
  return current && current.index < cursor ? current.index + current.segment.length : cursor;
}

export function prevWordOffset(text: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(text[i - 1]!)) i--;
  return segmentGraphemes(text).containing(i)?.index ?? i;
}

export function isSlashDraft(buffer: string): boolean {
  return buffer.startsWith('/') && !buffer.includes('\n');
}

export function resolvePaletteState(
  buffer: string,
  hints: readonly SlashCommandHint[],
  ctx: SlashCommandContext,
): PaletteState | undefined {
  if (!isSlashDraft(buffer)) return undefined;
  const hasSpace = /\s/.test(buffer);
  const cmdToken = buffer.split(/\s/, 1)[0]!;
  const cmdLower = cmdToken.toLowerCase();
  const matches = hints.filter((item) => item.command.toLowerCase().startsWith(cmdLower));

  const exact =
    hasSpace || matches.length === 1
      ? matches.find((item) => item.command.toLowerCase() === cmdLower)
      : undefined;
  if (exact?.argOptions) {
    const rawArgs = buffer.slice(exact.command.length).trim();
    const words = rawArgs ? rawArgs.split(/\s+/) : [];
    const hasTrailingSpace = /\s$/.test(buffer);
    const partial = hasTrailingSpace ? '' : (words.at(-1) ?? '');
    const prefixArgs = hasTrailingSpace ? words : words.slice(0, -1);
    const partialLower = partial.toLowerCase();
    const options = exact
      .argOptions(prefixArgs, ctx)
      .filter((option) => option.value.toLowerCase().startsWith(partialLower));
    return {
      kind: 'args',
      command: exact.command,
      currentLabel: exact.currentValue?.(ctx),
      prefixArgs,
      partial,
      hasSpace,
      submitWithoutArgs: exact.submitWithoutArgs,
      options,
    };
  }

  return {
    kind: 'commands',
    token: cmdToken,
    hasSpace,
    items: matches.map(({ command, summary, takesArgs, submitWithoutArgs, currentValue }) => ({
      command,
      summary,
      takesArgs: takesArgs ?? false,
      ...(submitWithoutArgs ? { submitWithoutArgs } : {}),
      currentBadge: currentValue?.(ctx),
    })),
  };
}

export function paletteSelection(state: PaletteState | undefined, index: number) {
  const count = state?.kind === 'commands' ? state.items.length : (state?.options.length ?? 0);
  return { count, index: Math.max(0, Math.min(index, count - 1)) };
}

export function resolvePaletteAction(
  state: PaletteState,
  index: number,
  key: 'tab' | 'enter',
  navigated: boolean,
): { readonly kind: 'edit' | 'submit'; readonly text: string } | undefined {
  const selectedIndex = paletteSelection(state, index).index;
  if (state.kind === 'commands') {
    if (key === 'enter' && !navigated && !state.hasSpace) {
      const exact = state.items.find(
        (item) => item.submitWithoutArgs && item.command === state.token.toLowerCase(),
      );
      if (exact) return { kind: 'submit', text: exact.command };
    }
    const selected = state.hasSpace ? undefined : state.items[selectedIndex];
    if (!selected) return undefined;
    if (
      key === 'enter' &&
      selected.submitWithoutArgs &&
      (navigated || selected.command === state.token.toLowerCase())
    )
      return { kind: 'submit', text: selected.command };
    if (
      key === 'enter' &&
      !navigated &&
      selected.command !== state.token.toLowerCase() &&
      ['/shutdown', '/exit', '/clear', '/update', '/checkpoint', '/theme'].includes(selected.command)
    )
      return { kind: 'edit', text: selected.command };
    if (selected.takesArgs) return { kind: 'edit', text: `${selected.command} ` };
    return { kind: key === 'tab' ? 'edit' : 'submit', text: selected.command };
  }

  // Enter submits what was typed. Only explicit navigation accepts a suggestion.
  // In particular a trailing space must never select a value or append --yes.
  if (key === 'enter' && !navigated) return undefined;
  const option = state.options[selectedIndex];
  if (!option) {
    return key === 'tab' && !state.hasSpace ? { kind: 'edit', text: `${state.command} ` } : undefined;
  }
  const text = [state.command, ...state.prefixArgs, option.value].join(' ');
  if (option.appendSpace) return { kind: 'edit', text: `${text} ` };
  return { kind: key === 'tab' ? 'edit' : 'submit', text };
}
