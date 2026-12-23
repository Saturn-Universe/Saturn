import type { JsonValue, SessionSurface, SurfaceItem, ToolCallId, ToolOutcome, TurnId } from './contracts.js';
import { estimateStringTokens } from './token-estimator.js';

export const DEFAULT_PRUNER_MAX_TOOL_CHARS = 8192;
export const DEFAULT_PRUNER_HEAD_CHARS = 2048;
export const DEFAULT_PRUNER_TAIL_CHARS = 1024;
export const DEFAULT_PRUNER_MIN_RECENT_STEPS = 2;
export const DEFAULT_PRUNER_TAIL_WINDOW_RATIO = 0.16;

export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.78;
export const DEFAULT_COMPACTION_MAX_HEADROOM_TOKENS = 65536;
export const DEFAULT_COMPACTION_HEADROOM_RATIO = 0.22;
export const DEFAULT_SUMMARY_PREFLIGHT_WINDOW_RATIO = 0.75;
export const DEFAULT_SUMMARY_MAX_HALVINGS = 3;

export const compactionFailureReasons = [
  'no_safe_prefix',
  'gateway_generate_unavailable',
  'preflight_window_insufficient',
  'incomplete_summary',
  'empty_summary',
  'summary_coverage_incomplete',
  'summary_not_shorter',
  'summary_timeout',
  'summary_cancelled',
  'summary_context_overflow',
  'summary_call_failed',
] as const;
export type CompactionFailureReason = (typeof compactionFailureReasons)[number];

export interface ContextPressureOptions {
  readonly thresholdRatio?: number;
  readonly thresholdTokens?: number;
  readonly maxHeadroomTokens?: number;
  readonly headroomRatio?: number;
}

export interface ToolResultPrunerOptions {
  readonly contextWindow?: number;
  readonly minRecentSteps?: number;
  readonly tailWindowRatio?: number;
  readonly maxToolResultChars?: number;
  readonly headChars?: number;
  readonly tailChars?: number;
}

export interface SurfaceUnit {
  readonly kind: 'user' | 'step';
  readonly turnId: TurnId;
  readonly items: readonly SurfaceItem[];
  readonly estimatedChars: number;
  readonly estimatedTokens: number;
}

export interface CompactionPrefixSelection {
  readonly units: readonly SurfaceUnit[];
  readonly items: readonly SurfaceItem[];
  readonly estimatedChars: number;
  readonly lastTurnId: TurnId;
  readonly splitsLastTurn: boolean;
}

export function contextCompactionThreshold(
  contextWindow: number,
  inputBudget: number,
  options?: ContextPressureOptions,
): number {
  const ratio = options?.thresholdRatio ?? DEFAULT_COMPACTION_THRESHOLD_RATIO;
  const maxHeadroom = options?.maxHeadroomTokens ?? DEFAULT_COMPACTION_MAX_HEADROOM_TOKENS;
  const headroomRatio = options?.headroomRatio ?? DEFAULT_COMPACTION_HEADROOM_RATIO;
  const minHeadroom = Math.min(maxHeadroom, Math.floor(inputBudget * headroomRatio));
  return Math.min(
    options?.thresholdTokens ?? Infinity,
    Math.floor(contextWindow * ratio),
    inputBudget - minHeadroom,
  );
}

export function shouldTriggerCompaction(
  usedTokens: number,
  contextWindow: number,
  options?: ContextPressureOptions,
  inputBudget = contextWindow,
): boolean {
  return (
    Number.isFinite(usedTokens) &&
    Number.isFinite(contextWindow) &&
    Number.isFinite(inputBudget) &&
    contextWindow > 0 &&
    inputBudget > 0 &&
    usedTokens >= contextCompactionThreshold(contextWindow, inputBudget, options)
  );
}

export function estimateTextTokens(chars: number): number {
  return Math.max(0, Math.ceil(chars / 3.5));
}

export function estimateItemChars(item: SurfaceItem): number {
  const m = item.message;
  switch (m.role) {
    case 'user':
      return m.content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 64), 16);
    case 'assistant': {
      const contentLen = m.content.reduce(
        (sum, part) => sum + (part.type === 'text' ? part.text.length : 64),
        16,
      );
      const callLen = m.toolCalls.reduce((sum, call) => {
        const argLen =
          call.arguments.kind === 'json'
            ? JSON.stringify(call.arguments.value).length
            : call.arguments.raw.length;
        return sum + call.toolName.length + argLen + 32;
      }, 0);
      return contentLen + callLen;
    }
    case 'tool':
      return JSON.stringify(m.result.outcome).length + 32;
  }
}

function estimateItemTokens({ message }: SurfaceItem): number {
  if (message.role === 'tool') return 10 + estimateStringTokens(JSON.stringify(message.result.outcome));
  const content = message.content.reduce(
    (sum, part) => sum + (part.type === 'text' ? estimateStringTokens(part.text) : 4096),
    10,
  );
  if (message.role === 'user') return content;
  return message.toolCalls.reduce(
    (sum, call) =>
      sum +
      estimateStringTokens(call.toolName) +
      estimateStringTokens(
        call.arguments.kind === 'json' ? JSON.stringify(call.arguments.value) : call.arguments.raw,
      ) +
      10,
    content,
  );
}

export function groupSurfaceUnits(activeItems: readonly SurfaceItem[]): readonly SurfaceUnit[] {
  const units: SurfaceUnit[] = [];
  let i = 0;
  while (i < activeItems.length) {
    const current = activeItems[i]!;
    if (current.message.role === 'user') {
      const chars = estimateItemChars(current);
      units.push({
        kind: 'user',
        turnId: current.message.turnId,
        items: [current],
        estimatedChars: chars,
        estimatedTokens: estimateItemTokens(current),
      });
      i += 1;
      continue;
    }
    if (current.message.role === 'assistant') {
      const callIds = new Set(current.message.toolCalls.map((call) => call.id));
      const groupItems: SurfaceItem[] = [current];
      let j = i + 1;
      while (j < activeItems.length && callIds.size > 0) {
        const candidate = activeItems[j]!;
        if (candidate.message.role === 'tool' && callIds.has(candidate.message.result.toolCallId)) {
          groupItems.push(candidate);
          j += 1;
        } else {
          break;
        }
      }
      const chars = groupItems.reduce((sum, item) => sum + estimateItemChars(item), 0);
      units.push({
        kind: 'step',
        turnId: current.message.turnId,
        items: groupItems,
        estimatedChars: chars,
        estimatedTokens: groupItems.reduce((sum, item) => sum + estimateItemTokens(item), 0),
      });
      i = j;
      continue;
    }
    // Defensive fallback if an orphan tool item appears in synthetic tests.
    const chars = estimateItemChars(current);
    units.push({
      kind: 'step',
      turnId: current.message.turnId,
      items: [current],
      estimatedChars: chars,
      estimatedTokens: estimateItemTokens(current),
    });
    i += 1;
  }
  return units;
}

export function selectProtectedTailStart(
  units: readonly SurfaceUnit[],
  options?: Pick<ToolResultPrunerOptions, 'contextWindow' | 'minRecentSteps' | 'tailWindowRatio'>,
): number {
  if (!units.length) return 0;
  const minRecentSteps = Math.max(0, options?.minRecentSteps ?? DEFAULT_PRUNER_MIN_RECENT_STEPS);
  const tailWindowRatio = options?.tailWindowRatio ?? DEFAULT_PRUNER_TAIL_WINDOW_RATIO;
  const tailTokenBudget =
    options?.contextWindow && options.contextWindow > 0
      ? Math.floor(options.contextWindow * tailWindowRatio)
      : 0;

  let protectedSteps = 0;
  let protectedTokens = 0;
  let start = units.length;

  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i]!;
    if (protectedSteps < minRecentSteps) {
      start = i;
      protectedTokens += unit.estimatedTokens;
      if (unit.kind === 'step') protectedSteps += 1;
      continue;
    }
    if (tailTokenBudget > 0 && protectedTokens + unit.estimatedTokens <= tailTokenBudget) {
      start = i;
      protectedTokens += unit.estimatedTokens;
      if (unit.kind === 'step') protectedSteps += 1;
      continue;
    }
    break;
  }
  return start;
}

export function pruneTextMiddle(
  text: string,
  maxChars = DEFAULT_PRUNER_MAX_TOOL_CHARS,
  headChars = DEFAULT_PRUNER_HEAD_CHARS,
  tailChars = DEFAULT_PRUNER_TAIL_CHARS,
): { readonly text: string; readonly prunedChars: number } {
  if (text.length <= maxChars) return { text, prunedChars: 0 };
  const safeHead = Math.max(64, Math.min(headChars, Math.floor(maxChars * 0.5)));
  const safeTail = Math.max(64, Math.min(tailChars, Math.floor(maxChars * 0.35)));
  if (safeHead + safeTail >= text.length) return { text, prunedChars: 0 };
  const head = text.slice(0, safeHead);
  const tail = text.slice(text.length - safeTail);
  const prunedChars = text.length - head.length - tail.length;
  const marker = `\n...[pruned ${prunedChars} chars; full output stored locally]...\n`;
  if (head.length + marker.length + tail.length >= text.length) return { text, prunedChars: 0 };
  return { text: `${head}${marker}${tail}`, prunedChars };
}

function pruneDataStrings(
  data: JsonValue | undefined,
  maxChars: number,
  headChars: number,
  tailChars: number,
): { readonly data: JsonValue | undefined; readonly prunedChars: number } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { data, prunedChars: 0 };
  let prunedTotal = 0;
  let changed = false;
  const next: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string' && value.length > maxChars) {
      const result = pruneTextMiddle(value, maxChars, headChars, tailChars);
      next[key] = result.text;
      if (result.prunedChars > 0) {
        prunedTotal += result.prunedChars;
        changed = true;
      }
    } else {
      next[key] = value;
    }
  }
  return { data: changed ? next : data, prunedChars: prunedTotal };
}

export function pruneToolOutcome(
  outcome: ToolOutcome,
  options?: Pick<ToolResultPrunerOptions, 'maxToolResultChars' | 'headChars' | 'tailChars'>,
): { readonly outcome: ToolOutcome; readonly prunedChars: number } {
  const maxChars = options?.maxToolResultChars ?? DEFAULT_PRUNER_MAX_TOOL_CHARS;
  const headChars = options?.headChars ?? DEFAULT_PRUNER_HEAD_CHARS;
  const tailChars = options?.tailChars ?? DEFAULT_PRUNER_TAIL_CHARS;

  if (outcome.status === 'success') {
    let totalPruned = 0;
    let contentChanged = false;
    const content = outcome.content.map((part) => {
      if (part.type !== 'text' || part.text.length <= maxChars) return part;
      const pruned = pruneTextMiddle(part.text, maxChars, headChars, tailChars);
      if (pruned.prunedChars > 0) {
        totalPruned += pruned.prunedChars;
        contentChanged = true;
        return { ...part, text: pruned.text };
      }
      return part;
    });
    const prunedData = pruneDataStrings(outcome.data, maxChars, headChars, tailChars);
    totalPruned += prunedData.prunedChars;
    if (!contentChanged && prunedData.prunedChars === 0) return { outcome, prunedChars: 0 };
    return {
      outcome: {
        ...outcome,
        content,
        ...(prunedData.data === undefined ? {} : { data: prunedData.data }),
      },
      prunedChars: totalPruned,
    };
  }

  let totalPruned = 0;
  const prunedMessage = pruneTextMiddle(outcome.error.message, maxChars, headChars, tailChars);
  totalPruned += prunedMessage.prunedChars;
  const prunedData = pruneDataStrings(outcome.data, maxChars, headChars, tailChars);
  totalPruned += prunedData.prunedChars;
  if (totalPruned === 0) return { outcome, prunedChars: 0 };
  return {
    outcome: {
      ...outcome,
      error: { ...outcome.error, message: prunedMessage.text },
      ...(prunedData.data === undefined ? {} : { data: prunedData.data }),
    },
    prunedChars: totalPruned,
  };
}

const emergencyToolOutputThreshold = 8 * 1024;
const emergencyToolOutputEdgeBytes = 2 * 1024;
const emergencyToolResultFields = [
  'path',
  'spill_path',
  'output_path',
  'artifact',
  'artifact_ref',
  'process_id',
  'status',
  'exitCode',
  'exit_code',
  'termination_confirmed',
] as const;

function emergencyToolOutputPreview(text: string): { text: string; omittedBytes: number } {
  if (text.length <= emergencyToolOutputThreshold / 3) return { text, omittedBytes: 0 };
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= emergencyToolOutputThreshold) return { text, omittedBytes: 0 };
  // Preserve complete UTF-8 characters at both cut points.
  let head = emergencyToolOutputEdgeBytes;
  let tail = bytes.length - emergencyToolOutputEdgeBytes;
  while ((bytes[head]! & 0xc0) === 0x80) head -= 1;
  while ((bytes[tail]! & 0xc0) === 0x80) tail += 1;
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const omittedBytes = tail - head;
  return {
    text: `${decoder.decode(bytes.subarray(0, head))}\n… [${omittedBytes} bytes omitted] …\n${decoder.decode(bytes.subarray(tail))}`,
    omittedBytes,
  };
}

/** Only for explicitly recorded emergency pruning. Ordinary history keeps its original encoding. */
export function pruneEmergencyToolOutcome(
  outcome: ToolOutcome,
  toolCallId: ToolCallId,
  replacingOrdinaryPrune = false,
): { readonly outcome: ToolOutcome; readonly omittedBytes: number } {
  const text =
    outcome.status === 'success'
      ? outcome.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
      : outcome.error.message;
  const output = emergencyToolOutputPreview(text);
  const structured =
    outcome.data === undefined ? undefined : emergencyToolOutputPreview(JSON.stringify(outcome.data));
  const omittedBytes = output.omittedBytes + (structured?.omittedBytes ?? 0);
  if (!omittedBytes) return { outcome, omittedBytes: 0 };
  let data = outcome.data;
  if (structured?.omittedBytes) {
    const original =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Readonly<Record<string, JsonValue>>)
        : undefined;
    data = {
      ...Object.fromEntries(
        emergencyToolResultFields.flatMap((key) => {
          const value = original?.[key];
          return value !== undefined && JSON.stringify(value).length <= 1024 ? [[key, value]] : [];
        }),
      ),
      preview: structured.text,
      tool_call_id: toolCallId,
    };
  }
  const note = `Full tool result retained locally. Read with read_tool_result, tool_call_id=${toolCallId}, byte_offset=0.`;
  const preview: ToolOutcome =
    outcome.status === 'success'
      ? {
          ...outcome,
          ...(data === undefined ? {} : { data }),
          content: output.omittedBytes
            ? [
                { type: 'text', text: `${output.text}\n${note}` },
                ...outcome.content.filter((part) => part.type !== 'text'),
              ]
            : [...outcome.content, { type: 'text', text: note }],
        }
      : {
          ...outcome,
          ...(data === undefined ? {} : { data }),
          error: { ...outcome.error, message: `${output.text}\n${note}` },
        };
  const current = replacingOrdinaryPrune ? pruneToolOutcome(outcome).outcome : outcome;
  return JSON.stringify(preview).length < JSON.stringify(current).length
    ? { outcome: preview, omittedBytes }
    : { outcome, omittedBytes: 0 };
}

export function selectPrunableToolCallIds(
  activeItems: readonly SurfaceItem[],
  options?: ToolResultPrunerOptions,
): ReadonlySet<ToolCallId> {
  const units = groupSurfaceUnits(activeItems);
  const tailStart = selectProtectedTailStart(units, options);
  const prunable = new Set<ToolCallId>();
  for (let i = 0; i < tailStart; i++) {
    for (const item of units[i]!.items) {
      if (item.message.role === 'tool') prunable.add(item.message.result.toolCallId);
    }
  }
  return prunable;
}

export function selectSafeCompactionPrefix(
  surface: SessionSurface,
  options?: Pick<ToolResultPrunerOptions, 'contextWindow' | 'minRecentSteps' | 'tailWindowRatio'> & {
    readonly minPrefixChars?: number;
  },
): CompactionPrefixSelection | undefined {
  if (surface.pendingRequestIds.length > 0) return undefined;
  if (surface.groups.some((group) => !group.complete)) return undefined;
  const active = surface.items.filter((item) => item.active);
  if (active.length < 2) return undefined;

  const units = groupSurfaceUnits(active);
  const tailStart = selectProtectedTailStart(units, options);
  if (tailStart <= 0) return undefined;

  const prefixUnits = units.slice(0, tailStart);
  const prefixItems = prefixUnits.flatMap((unit) => unit.items);
  if (!prefixItems.length) return undefined;

  // Never re-compact a lone existing summary message.
  if (
    prefixItems.length === 1 &&
    surface.items.some((item) => item.supersededBy === prefixItems[0]!.sourceEventId)
  ) {
    return undefined;
  }

  // Require at least 1 completed step (or >= 2 messages) in the prefix so we do not summarize a lone user prompt.
  const hasStep = prefixUnits.some((unit) => unit.kind === 'step');
  if (!hasStep && prefixItems.length < 2) return undefined;

  const estimatedChars = prefixUnits.reduce((sum, unit) => sum + unit.estimatedChars, 0);
  const minPrefixChars = options?.minPrefixChars ?? 256;
  if (estimatedChars < minPrefixChars) return undefined;

  // Double-check no tool group is split by the selected prefix.
  const replacedIds = new Set(prefixItems.map((item) => item.message.id));
  const includedCalls = new Set<ToolCallId>();
  for (const { message } of prefixItems) {
    if (message.role === 'tool') includedCalls.add(message.result.toolCallId);
  }
  const splitsGroup = surface.groups.some(
    (group) =>
      replacedIds.has(group.assistantMessageId) && group.callIds.some((callId) => !includedCalls.has(callId)),
  );
  if (splitsGroup) return undefined;

  const lastTurnId = prefixItems.at(-1)!.message.turnId;
  const splitsLastTurn = active.some(
    (item) => item.message.turnId === lastTurnId && !replacedIds.has(item.message.id),
  );

  return {
    units: prefixUnits,
    items: prefixItems,
    estimatedChars,
    lastTurnId,
    splitsLastTurn,
  };
}
