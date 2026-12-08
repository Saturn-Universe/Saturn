import {
  pruneEmergencyToolOutcome,
  pruneToolOutcome,
  RuntimeError,
  selectPrunableToolCallIds,
} from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  AutoCompactionOptions,
  RuntimeJournal,
  SurfaceReader,
  ToolCallId,
  ToolOutcome,
  ToolResult,
} from '@saturn-universe/core';

export async function persistToolResultPruning(
  { surface: reader, journal }: { surface: SurfaceReader; journal: RuntimeJournal },
  input: {
    route: AgentExecutionScope;
    contextWindow: number;
    images?: boolean;
    emergency?: boolean;
    options?: Pick<AutoCompactionOptions, 'minRecentSteps' | 'tailWindowRatio'>;
    presentToolResult?: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>;
    signal: AbortSignal;
  },
): Promise<{ changed: boolean; prunedCalls: number }> {
  const unchanged = { changed: false, prunedCalls: 0 };
  if (input.signal.aborted) return unchanged;
  const surface = await reader.read(input.route.agentSessionId);
  if (surface.pendingRequestIds.length || surface.groups.some(({ complete }) => !complete)) return unchanged;
  const active = surface.items.filter(({ active }) => active);
  const textCandidates = input.emergency
    ? new Set(surface.groups.flatMap(({ settledCallIds }) => settledCallIds))
    : selectPrunableToolCallIds(active, { contextWindow: input.contextWindow, ...input.options });
  const imageCandidates = input.images
    ? selectPrunableToolCallIds(active, { ...input.options, tailWindowRatio: 0 })
    : new Set<ToolCallId>();
  const priorText = new Set(surface.prunedToolCallIds);
  const priorEmergency = new Set(surface.prunedEmergencyToolCallIds);
  const priorImages = new Set(surface.prunedToolImageCallIds);
  const toolCallIds: ToolCallId[] = [];
  const emergencyToolCallIds: ToolCallId[] = [];
  const imageCallIds: ToolCallId[] = [];
  for (const { message } of active) {
    if (input.signal.aborted) return unchanged;
    if (message.role !== 'tool') continue;
    const { result } = message;
    const { outcome, toolCallId } = result;
    if (
      imageCandidates.has(toolCallId) &&
      !priorImages.has(toolCallId) &&
      outcome.status === 'success' &&
      outcome.content.some((part) => part.type === 'image' && part.artifact.byteLength > 0)
    )
      imageCallIds.push(toolCallId);
    if (!textCandidates.has(toolCallId) || priorEmergency.has(toolCallId)) continue;
    if (input.emergency) {
      const replacingOrdinaryPrune = priorText.has(toolCallId);
      if (!pruneEmergencyToolOutcome(outcome, toolCallId, replacingOrdinaryPrune).omittedBytes) continue;
      const presented = input.presentToolResult ? await input.presentToolResult(result) : outcome;
      if (
        presented === outcome ||
        pruneEmergencyToolOutcome(presented, toolCallId, replacingOrdinaryPrune).omittedBytes
      )
        emergencyToolCallIds.push(toolCallId);
      continue;
    }
    if (priorText.has(toolCallId) || !pruneToolOutcome(outcome).prunedChars) continue;
    const presented = input.presentToolResult ? await input.presentToolResult(result) : outcome;
    if (presented === outcome || pruneToolOutcome(presented).prunedChars) toolCallIds.push(toolCallId);
  }
  if (input.signal.aborted || (!toolCallIds.length && !imageCallIds.length && !emergencyToolCallIds.length))
    return unchanged;
  const expectedSurfaceSeq = surface.lastStreamSeq;
  try {
    await journal.append(`tool-prune:${input.route.agentSessionId}:${expectedSurfaceSeq}`, [
      journal.event('surface.tool_results_pruned', input.route, {
        expectedSurfaceSeq,
        toolCallIds,
        imageCallIds,
        ...(emergencyToolCallIds.length ? { emergencyToolCallIds } : {}),
      }),
    ]);
  } catch (error) {
    if (
      error instanceof RuntimeError &&
      ['VERSION_CONFLICT', 'IDEMPOTENCY_CONFLICT', 'RUN_BLOCKED'].includes(error.code)
    )
      return unchanged;
    throw error;
  }
  return {
    changed: true,
    prunedCalls: new Set([...toolCallIds, ...emergencyToolCallIds, ...imageCallIds]).size,
  };
}
