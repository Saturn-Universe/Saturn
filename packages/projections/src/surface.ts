import type {
  AgentSessionId,
  EventId,
  EventPosition,
  Message,
  ToolCallId,
  RuntimeEvent,
  SessionSurface,
  PersistedModelRequest,
  ResponsesContinuationBlock,
  ModelResponse,
  Hash,
} from '@saturn-universe/core';
import {
  COMPACTION_SUMMARY_MARKER,
  pruneEmergencyToolOutcome,
  pruneToolOutcome,
  RuntimeError,
} from '@saturn-universe/core';

export interface SurfaceState extends SessionSurface {
  readonly requestedCallIds: readonly ToolCallId[];
  readonly requests: Readonly<
    Record<
      string,
      {
        eventId: EventId;
        request: PersistedModelRequest;
        response?: ModelResponse;
        responseEventId?: EventId;
      }
    >
  >;
}
export type SurfaceEvent = RuntimeEvent;

export function initialSurface(agentSessionId: AgentSessionId, start: EventPosition): SurfaceState {
  return {
    agentSessionId,
    lastStreamSeq: 0,
    throughPosition: start,
    items: [],
    groups: [],
    requestedCallIds: [],
    requests: {},
    continuations: [],
    pendingRequestIds: [],
    projectionVersion: 2,
    generation: 1,
  };
}

export function reduceSurface(state: SurfaceState, event: SurfaceEvent, hash?: Hash): SurfaceState {
  if (event.scope.kind !== 'agent_session' || event.scope.agentSessionId !== state.agentSessionId)
    return state;
  if (event.streamSeq <= state.lastStreamSeq) return state;
  if (event.streamSeq !== state.lastStreamSeq + 1)
    throw new RuntimeError('INVALID_TRANSITION', 'surface stream sequence gap');
  if (BigInt(event.position) <= BigInt(state.throughPosition))
    throw new RuntimeError('INVALID_TRANSITION', 'surface position must increase');
  let items = state.items;
  let groups = state.groups;
  let requestedCallIds = state.requestedCallIds;
  let requests = state.requests;
  let continuations = state.continuations;
  let pendingRequestIds = state.pendingRequestIds;
  let lastCompactionSeq = state.lastCompactionSeq;
  let lastToolResultPruningSeq = state.lastToolResultPruningSeq;
  let prunedToolCallIds = state.prunedToolCallIds;
  let prunedEmergencyToolCallIds = state.prunedEmergencyToolCallIds;
  let prunedToolImageCallIds = state.prunedToolImageCallIds;
  switch (event.type) {
    case 'agent_session.created':
      if (state.lastStreamSeq !== 0)
        throw new RuntimeError('INVALID_TRANSITION', 'duplicate agent session creation');
      break;
    case 'message.user.added':
    case 'message.assistant.added': {
      if (groups.some((group) => !group.complete))
        throw new RuntimeError('INVALID_TRANSITION', 'pending tool group');
      validateMessage(event.payload.message, state);
      if (event.payload.message.role === 'assistant' && event.payload.message.toolCalls.length > 0) {
        const calls = event.payload.message.toolCalls;
        const ids = new Set<ToolCallId>();
        const providerIds = new Set<string>();
        const earlierCalls = new Set(groups.flatMap((group) => group.callIds));
        for (const [index, call] of calls.entries()) {
          if (
            call.callIndex !== index ||
            call.assistantMessageId !== event.payload.message.id ||
            ids.has(call.id) ||
            providerIds.has(call.providerCallId) ||
            earlierCalls.has(call.id)
          ) {
            throw new RuntimeError('INVALID_TRANSITION', 'invalid assistant tool calls');
          }
          ids.add(call.id);
          providerIds.add(call.providerCallId);
        }
        groups = [
          ...groups,
          {
            assistantMessageId: event.payload.message.id,
            callIds: calls.map((call) => call.id),
            settledCallIds: [],
            complete: false,
          },
        ];
      }
      items = [
        ...items,
        {
          message: event.payload.message,
          ...(event.type === 'message.user.added' && 'memberId' in event.metadata.actor
            ? { actor: event.metadata.actor }
            : {}),
          sourceEventId: event.id,
          orderSeq: event.streamSeq,
          orderPart: 0,
          active: true,
        },
      ];
      if (event.type === 'message.assistant.added') {
        const entry = requests[event.payload.requestId];
        if (!entry?.response || !entry.responseEventId)
          throw new RuntimeError('INVALID_TRANSITION', 'assistant has no accepted model response');
        const calls = event.payload.message.toolCalls;
        if (
          entry.response.toolCalls.length !== calls.length ||
          entry.response.toolCalls.some(
            (call, i) =>
              call.providerCallId !== calls[i]?.providerCallId ||
              call.toolName !== calls[i]?.toolName ||
              !sameJson(call.arguments, calls[i]?.arguments),
          )
        )
          throw new RuntimeError('INVALID_TRANSITION', 'response calls mismatch');
        const nextEpochId = entry.response.continuation.epochId;
        const previousContinuations = continuations.map((block) =>
          block.state.epochId !== nextEpochId
            ? pruneContinuationBlock(block, { active: block.active, stripReasoningCiphertext: true })
            : block,
        );
        continuations = [
          ...previousContinuations,
          {
            requestEventId: entry.eventId,
            responseEventId: entry.responseEventId,
            assistantMessageId: event.payload.message.id,
            requestPlan: entry.request.responses,
            selectedMessageIds: entry.request.context.selectedMessageIds,
            state: entry.response.continuation,
            usage: entry.response.usage,
            maxOutputTokens: entry.request.maxOutputTokens,
            active: true,
            callBindings: entry.response.toolCalls.map((call, i) => ({
              outputIndex: call.outputIndex,
              providerCallId: call.providerCallId,
              toolCallId: calls[i]!.id,
            })),
          },
        ];
        const { [event.payload.requestId]: _settled, ...remainingRequests } = requests;
        requests = remainingRequests;
      }
      break;
    }
    case 'tool.call.requested': {
      const assistantItem = items.find((item) => item.message.id === event.payload.call.assistantMessageId);
      if (
        !assistantItem ||
        assistantItem.message.role !== 'assistant' ||
        assistantItem.message.turnId !== event.payload.turnId
      )
        throw new RuntimeError('INVALID_TRANSITION', 'missing assistant call');
      const call = assistantItem.message.toolCalls[event.payload.call.callIndex];
      if (
        !call ||
        call.id !== event.payload.call.id ||
        call.providerCallId !== event.payload.call.providerCallId ||
        call.toolName !== event.payload.call.toolName ||
        call.toolVersion !== event.payload.call.toolVersion ||
        !sameJson(call.arguments, event.payload.call.arguments)
      )
        throw new RuntimeError('INVALID_TRANSITION', 'tool request does not match assistant call');
      if (requestedCallIds.includes(call.id))
        throw new RuntimeError('INVALID_TRANSITION', 'duplicate tool request');
      requestedCallIds = [...requestedCallIds, call.id];
      break;
    }
    case 'tool.call.settled': {
      validateMessage(event.payload.message, state);
      const callId = event.payload.message.result.toolCallId;
      if (!requestedCallIds.includes(callId))
        throw new RuntimeError('INVALID_TRANSITION', 'tool call was not requested');
      const groupIndex = groups.findIndex((group) => group.callIds.includes(callId));
      const group = groups[groupIndex];
      if (!group || group.settledCallIds.includes(callId))
        throw new RuntimeError('INVALID_TRANSITION', 'unknown or already settled tool call');
      const assistantItem = items.find((item) => item.message.id === group.assistantMessageId);
      if (!assistantItem || assistantItem.message.role !== 'assistant')
        throw new RuntimeError('INVALID_TRANSITION', 'missing assistant message');
      if (
        assistantItem.message.turnId !== event.payload.message.turnId ||
        assistantItem.message.runId !== event.payload.message.runId
      )
        throw new RuntimeError('INVALID_TRANSITION', 'tool result route mismatch');
      const index = group.callIds.indexOf(callId);
      const settled = new Set([...group.settledCallIds, callId]);
      groups = groups.map((value, i) =>
        i === groupIndex
          ? {
              ...value,
              settledCallIds: group.callIds.filter((id) => settled.has(id)),
              complete: settled.size === group.callIds.length,
            }
          : value,
      );
      items = [
        ...items,
        {
          message: event.payload.message,
          sourceEventId: event.id,
          orderSeq: assistantItem.orderSeq,
          orderPart: index + 1,
          active: true,
        },
      ].sort((a, b) => a.orderSeq - b.orderSeq || a.orderPart - b.orderPart);
      break;
    }
    case 'model.requested': {
      if (groups.some((group) => !group.complete))
        throw new RuntimeError('INVALID_TRANSITION', 'pending tool group');
      const { request } = event.payload;
      requests = { ...requests, [request.id]: { eventId: event.id, request } };
      pendingRequestIds = [...pendingRequestIds, request.id];
      break;
    }
    case 'model.responded': {
      const response = event.payload.response;
      const previous = requests[response.requestId];
      if (!previous || previous.response)
        throw new RuntimeError('INVALID_TRANSITION', 'unknown or duplicate model response');
      requests = { ...requests, [response.requestId]: { ...previous, response, responseEventId: event.id } };
      pendingRequestIds = pendingRequestIds.filter((id) => id !== response.requestId);
      break;
    }
    case 'model.failed': {
      const { [event.payload.requestId]: _failed, ...remainingRequests } = requests;
      requests = remainingRequests;
      pendingRequestIds = pendingRequestIds.filter((id) => id !== event.payload.requestId);
      break;
    }
    case 'surface.tool_results_pruned': {
      const { expectedSurfaceSeq, toolCallIds, emergencyToolCallIds = [], imageCallIds } = event.payload;
      if (expectedSurfaceSeq !== state.lastStreamSeq)
        throw new RuntimeError('VERSION_CONFLICT', 'Tool pruning surface changed');
      if (pendingRequestIds.length || groups.some(({ complete }) => !complete))
        throw new RuntimeError('RUN_BLOCKED', 'Tool pruning requires a settled surface');
      if (!toolCallIds.length && !emergencyToolCallIds.length && !imageCallIds.length)
        throw new RuntimeError('INVALID_TRANSITION', 'Tool pruning must reduce history');
      const outcomes = new Map(
        items.flatMap(({ active, message }) =>
          active && message.role === 'tool'
            ? [[message.result.toolCallId, message.result.outcome] as const]
            : [],
        ),
      );
      const text = new Set(prunedToolCallIds);
      const emergency = new Set(prunedEmergencyToolCallIds);
      const images = new Set(prunedToolImageCallIds);
      for (const id of toolCallIds) {
        const outcome = outcomes.get(id);
        if (!outcome || text.has(id) || emergency.has(id) || !pruneToolOutcome(outcome).prunedChars)
          throw new RuntimeError('INVALID_TRANSITION', 'Tool pruning must reduce active text output');
        text.add(id);
      }
      for (const id of emergencyToolCallIds) {
        const outcome = outcomes.get(id);
        if (
          !outcome ||
          emergency.has(id) ||
          !pruneEmergencyToolOutcome(outcome, id, text.has(id)).omittedBytes
        )
          throw new RuntimeError('INVALID_TRANSITION', 'Emergency tool pruning must reduce active output');
        emergency.add(id);
      }
      for (const id of imageCallIds) {
        const outcome = outcomes.get(id);
        if (
          outcome?.status !== 'success' ||
          images.has(id) ||
          !outcome.content.some((part) => part.type === 'image' && part.artifact.byteLength > 0)
        )
          throw new RuntimeError('INVALID_TRANSITION', 'Tool pruning must reduce active image output');
        images.add(id);
      }
      if (text.size) prunedToolCallIds = [...text];
      if (emergency.size) prunedEmergencyToolCallIds = [...emergency];
      if (images.size) prunedToolImageCallIds = [...images];
      lastToolResultPruningSeq = event.streamSeq;
      break;
    }
    case 'surface.compacted': {
      const c = event.payload.compaction;
      const stepPrefix = c.boundary === 'step_prefix';
      if (stepPrefix && pendingRequestIds.length > 0)
        throw new RuntimeError('INVALID_TRANSITION', 'compaction while model request is in flight');
      const active = items.filter((item) => item.active);
      const prefix = active.slice(0, c.replacedMessageIds.length);
      if (
        c.expectedSurfaceSeq !== state.lastStreamSeq ||
        !prefix.length ||
        prefix.length !== c.replacedMessageIds.length ||
        prefix.some((item, i) => item.message.id !== c.replacedMessageIds[i])
      )
        throw new RuntimeError('INVALID_TRANSITION', 'invalid compaction prefix');
      const ids = new Set(c.replacedMessageIds);
      const settledInPrefix = new Set<ToolCallId>();
      for (const { message } of prefix)
        if (message.role === 'tool') settledInPrefix.add(message.result.toolCallId);
      if (
        groups.some(
          (group) =>
            !group.complete ||
            (ids.has(group.assistantMessageId) && group.callIds.some((id) => !settledInPrefix.has(id))),
        )
      )
        throw new RuntimeError('INVALID_TRANSITION', 'compaction splits tool group');
      const lastTurn = prefix.at(-1)!.message.turnId;
      if (c.replacement.turnId !== lastTurn || c.replacement.runId !== prefix.at(-1)!.message.runId)
        throw new RuntimeError('INVALID_TRANSITION', 'summary provenance mismatch');
      if (!stepPrefix && active.some((item) => item.message.turnId === lastTurn && !ids.has(item.message.id)))
        throw new RuntimeError('INVALID_TRANSITION', 'compaction splits turn');
      if (!hash || hash(prefix.map((item) => item.message)) !== c.sourceDigest)
        throw new RuntimeError('INVALID_TRANSITION', 'compaction digest mismatch');
      validateMessage(c.replacement, state);
      if (
        !c.replacement.content.some(
          (part) => part.type === 'text' && part.text.includes(COMPACTION_SUMMARY_MARKER),
        )
      )
        throw new RuntimeError('INVALID_TRANSITION', 'summary must be background data');
      items = [
        ...items.map((item) =>
          ids.has(item.message.id) ? { ...item, active: false, supersededBy: event.id } : item,
        ),
        {
          message: c.replacement,
          sourceEventId: event.id,
          orderSeq: prefix[0]!.orderSeq,
          orderPart: prefix[0]!.orderPart,
          active: true,
        },
      ].sort((a, b) => a.orderSeq - b.orderSeq || a.orderPart - b.orderPart);
      continuations = continuations.map((block) =>
        pruneContinuationBlock(block, { active: false, stripReasoningCiphertext: true }),
      );
      prunedToolCallIds = prunedToolCallIds?.filter((id) => !settledInPrefix.has(id));
      prunedEmergencyToolCallIds = prunedEmergencyToolCallIds?.filter((id) => !settledInPrefix.has(id));
      prunedToolImageCallIds = prunedToolImageCallIds?.filter((id) => !settledInPrefix.has(id));
      lastCompactionSeq = event.streamSeq;
      break;
    }
    default:
      break;
  }
  return {
    ...state,
    ...(lastCompactionSeq === undefined ? {} : { lastCompactionSeq }),
    ...(lastToolResultPruningSeq === undefined ? {} : { lastToolResultPruningSeq }),
    lastStreamSeq: event.streamSeq,
    throughPosition: event.position,
    items,
    groups,
    requestedCallIds,
    requests,
    continuations,
    pendingRequestIds,
    ...(prunedToolCallIds === undefined ? {} : { prunedToolCallIds }),
    ...(prunedEmergencyToolCallIds === undefined ? {} : { prunedEmergencyToolCallIds }),
    ...(prunedToolImageCallIds === undefined ? {} : { prunedToolImageCallIds }),
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, i) => sameJson(item, right[i]))
    );
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => Object.hasOwn(rightRecord, key) && sameJson(leftRecord[key], rightRecord[key]))
  );
}

function pruneContinuationBlock(
  block: ResponsesContinuationBlock,
  options: { readonly active: boolean; readonly stripReasoningCiphertext: boolean },
): ResponsesContinuationBlock {
  const {
    initialSystemPrompt: _initialSystemPrompt,
    initialBackground: _initialBackground,
    ...minimalPlan
  } = block.requestPlan;
  let changedOutput = false;
  const outputItems = options.stripReasoningCiphertext
    ? block.state.outputItems.map((item) => {
        if (item.kind !== 'reasoning' || item.value.encrypted_content === undefined) return item;
        changedOutput = true;
        const { encrypted_content: _encrypted, ...rest } = item.value;
        return { kind: 'reasoning' as const, value: rest };
      })
    : block.state.outputItems;
  return {
    ...block,
    active: options.active,
    requestPlan: options.stripReasoningCiphertext ? minimalPlan : block.requestPlan,
    state: changedOutput ? { ...block.state, outputItems } : block.state,
  };
}

function validateMessage(message: Message, state: SurfaceState): void {
  if (message.agentSessionId !== state.agentSessionId)
    throw new RuntimeError('INVALID_TRANSITION', 'message belongs to another agent session');
  if (state.items.some((item) => item.message.id === message.id))
    throw new RuntimeError('INVALID_TRANSITION', 'duplicate message ID');
}
