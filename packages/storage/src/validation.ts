import {
  RuntimeError,
  streamKey,
  streamsRequiredForScope,
  toolAbortGraceIssue,
  validatePlannerConfig,
  validateTeamConfig,
} from '@saturn-universe/core';
import type { CommitRequest } from '@saturn-universe/core';
import { schemas, roots } from './schema.js';

export function decodeCommit(value: unknown): CommitRequest {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    if (!('commandId' in value) || value.commandId === undefined || value.commandId === '')
      throw new RuntimeError('INVALID_COMMAND', 'missing commandId');
    if (
      !('commandHash' in value) ||
      typeof value.commandHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.commandHash)
    )
      throw new RuntimeError('INVALID_COMMAND', 'invalid commandHash (expected 64 lowercase hex digits)');
  }
  if (!matches(value, roots.CommitRequest))
    throw new RuntimeError('INVALID_COMMAND', 'invalid commit structure');
  const request = value as CommitRequest;
  if (!request.events.length) throw new RuntimeError('INVALID_COMMAND', 'empty event batch');
  if (request.events.length > 1000)
    throw new RuntimeError('INVALID_COMMAND', `event count ${request.events.length} exceeds 1000`);
  const bytes = Buffer.byteLength(JSON.stringify(request));
  if (bytes > 8 * 1024 * 1024)
    throw new RuntimeError('INVALID_COMMAND', `serialized batch size ${bytes} bytes exceeds 8 MiB`);
  const expected = new Set(request.expected.map(({ stream }) => streamKey(stream)));
  if (
    expected.size !== request.expected.length ||
    request.expected.some((item) => !Number.isSafeInteger(item.lastSeq) || item.lastSeq < 0) ||
    !Number.isSafeInteger(request.hostEpoch) ||
    request.hostEpoch < 1
  )
    throw new RuntimeError('INVALID_COMMAND', 'invalid expected versions or epoch');
  const ids = new Set<string>();
  for (const event of request.events) {
    const [stream, runGuard] = streamsRequiredForScope(event.scope);
    if (
      !expected.has(streamKey(stream)) ||
      ids.has(event.id) ||
      !event.id ||
      !Number.isFinite(Date.parse(event.occurredAt))
    )
      throw new RuntimeError('INVALID_COMMAND', 'missing expected stream or invalid event identity/time');
    if (runGuard && !expected.has(streamKey(runGuard)))
      throw new RuntimeError('INVALID_COMMAND', 'missing Run OCC guard');
    validatePayloadNumbers(event);
    ids.add(event.id);
  }
  return request;
}

const zeroAllowedLimitKeys = new Set([
  'maxModelAttempts',
  'maxToolCalls',
  'maxSteps',
  'maxTotalTokens',
  'maxTurns',
  'subagentMaxModelAttempts',
  'wallTimeMs',
  'subagentWallTimeMs',
]);

function validatePayloadNumbers(
  event: import('@saturn-universe/core').EventIntent | import('@saturn-universe/core').RuntimeEvent,
): void {
  const count = (value: number, positive = false) => {
    if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0))
      throw new RuntimeError('INVALID_COMMAND', 'invalid integer count/limit');
  };
  const definition = (value: import('@saturn-universe/core').ToolDefinition) => {
    const issue = toolAbortGraceIssue(value.abortGraceMs);
    if (issue === 'invalid-count') throw new RuntimeError('INVALID_COMMAND', 'invalid integer count/limit');
    if (issue === 'above-limit')
      throw new RuntimeError('INVALID_COMMAND', 'tool abort grace exceeds cleanup limit');
  };
  if (event.type === 'tool.call.requested' && event.payload.definition) definition(event.payload.definition);
  if (event.type === 'run.agent.attached')
    event.payload.membership.config.toolSnapshot?.definitions.forEach(definition);
  const usage =
    'usage' in event.payload
      ? event.payload.usage
      : event.type === 'model.responded'
        ? event.payload.response.usage
        : event.type === 'model.failed'
          ? (event.payload.chargedUsage ?? event.payload.error.usage)
          : undefined;
  if (usage)
    for (const [key, value] of Object.entries(usage))
      if (key !== 'accuracy' && value !== undefined) count(value as number);
  const budget =
    event.type === 'turn.interrupted'
      ? event.payload.budget
      : event.type === 'run.failed' || event.type === 'turn.failed'
        ? event.payload.error.budget
        : undefined;
  if (budget) {
    count(budget.used);
    count(budget.max, true);
    if (budget.required !== undefined) count(budget.required);
    if (budget.unknownUsageTokens !== undefined) count(budget.unknownUsageTokens);
  }
  if (event.type === 'run.agent.attached') {
    const config = event.payload.membership.config;
    for (const [key, value] of Object.entries(config.limits)) {
      if (value !== undefined) count(value, !zeroAllowedLimitKeys.has(key));
    }
    if (config.workerLimits?.maxTotalTokens !== undefined) count(config.workerLimits.maxTotalTokens);
    if (config.workerLimits?.maxTurns !== undefined) count(config.workerLimits.maxTurns);
    const { toolOutcomePolicy: _toolOutcomePolicy, ...retryCounts } = config.retry;
    Object.values(retryCounts).forEach((value) => count(value, true));
    if (config.team !== undefined) validateTeamConfig(config.team);
    if (config.teamMaxDepth !== undefined) count(config.teamMaxDepth, true);
    if (config.agentDepth !== undefined) count(config.agentDepth, false);
    if (config.coordinatorPollIntervalMs !== undefined) count(config.coordinatorPollIntervalMs, false);
    if (config.workerSoftCheckpointMs !== undefined) count(config.workerSoftCheckpointMs, false);
    if (config.teamMaxActiveDepth1 !== undefined) count(config.teamMaxActiveDepth1, true);
    if (config.teamMaxConcurrency !== undefined) count(config.teamMaxConcurrency, true);
    if (config.planner !== undefined) {
      validatePlannerConfig(config.planner);
      if (config.planner.search !== undefined) validateSearchConfig(config.planner.search);
    }
    if (config.continuation?.maxTurns !== undefined) count(config.continuation.maxTurns);
    if (config.search !== undefined) validateSearchConfig(config.search);
  }
  if (event.type === 'run.team.planned') {
    if (event.payload.fallback && event.payload.decision !== 'single')
      throw new RuntimeError('INVALID_COMMAND', 'fallback plan must use single decision');
    if (event.payload.team !== undefined) validateTeamConfig(event.payload.team);
  }
  if (event.type === 'run.search.started') {
    count(event.payload.maxRollouts, true);
    count(event.payload.branchFactor, true);
    count(event.payload.maxDepth, true);
    count(event.payload.concurrency, true);
  }
  if (event.type === 'run.search.branch.created') {
    count(event.payload.depth, true);
  }
  if (event.type === 'run.search.branch.evaluated') {
    const score = (value: number) => {
      if (!Number.isFinite(value) || value < 0 || value > 1)
        throw new RuntimeError('INVALID_COMMAND', 'invalid search score');
    };
    if (event.payload.hardScore !== undefined) score(event.payload.hardScore);
    score(event.payload.softScore);
    score(event.payload.combinedScore);
  }
  if (event.type === 'model.requested') {
    const r = event.payload.request;
    count(r.attempt, true);
    count(r.maxOutputTokens, true);
    count(r.budget.estimatedInputTokens);
    count(r.budget.reservedTotalTokens, true);
    count(r.context.surfaceSeq);
  }
  if (event.type === 'tool.call.started') {
    count(event.payload.attempt.number, true);
    count(event.payload.attempt.hostEpoch, true);
  }
  function validateSearchConfig(search: import('@saturn-universe/core').TreeSearchConfig): void {
    if (search.branchFactor !== undefined) count(search.branchFactor, true);
    if (search.maxRollouts !== undefined) count(search.maxRollouts, true);
    if (search.maxDepth !== undefined) count(search.maxDepth, true);
    if (search.concurrency !== undefined) count(search.concurrency, true);
    if (search.maxBranchSteps !== undefined) count(search.maxBranchSteps, true);
    if (search.maxCopyBytes !== undefined) count(search.maxCopyBytes, true);
    if (
      search.maxBudgetRatio !== undefined &&
      (!Number.isFinite(search.maxBudgetRatio) || search.maxBudgetRatio <= 0 || search.maxBudgetRatio > 1)
    ) {
      throw new RuntimeError('INVALID_COMMAND', 'invalid search maxBudgetRatio');
    }
  }
}

// Stored events are a tagged union. Select its schema once per event and still
// validate every field of that branch, including the tag itself.
function eventSchemasByType() {
  const result = new Map<unknown, number>();
  for (const branch of schemas[roots.V1RuntimeEvent]!.union ?? []) {
    const tag = schemas[branch]!.object?.type;
    if (!tag || tag.optional) return undefined;
    const literal = schemas[tag.type]!.literal;
    if (typeof literal !== 'string' || result.has(literal)) return undefined;
    result.set(literal, branch);
  }
  return result.size ? result : undefined;
}

const eventSchemas = eventSchemasByType();
const properties = schemas.map((shape) => shape.object && Object.entries(shape.object));

function matches(value: unknown, id: number): boolean {
  const shape = schemas[id]!;
  if ('literal' in shape) return value === shape.literal;
  if (shape.kind)
    return shape.kind === 'number'
      ? typeof value === 'number' && Number.isFinite(value)
      : typeof value === shape.kind;
  if (shape.union) return shape.union.some((branch) => matches(value, branch));
  if (shape.array !== undefined)
    return Array.isArray(value) && value.every((item) => matches(item, shape.array!));
  if (shape.object) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    if (
      !properties[id]!.every(
        ([key, property]) =>
          (property.optional && (!Object.hasOwn(object, key) || object[key] === undefined)) ||
          (Object.hasOwn(object, key) && matches(object[key], property.type)),
      )
    )
      return false;
    return Object.entries(object).every(
      ([key, item]) =>
        Object.hasOwn(shape.object!, key) || (shape.index !== undefined && matches(item, shape.index)),
    );
  }
  return false;
}

export function decodeStoredRuntimeEvent(value: unknown): import('@saturn-universe/core').RuntimeEvent {
  const schema =
    eventSchemas && value && typeof value === 'object' && 'type' in value
      ? eventSchemas.get(value.type)
      : roots.V1RuntimeEvent;
  if (schema === undefined || !matches(value, schema))
    throw new RuntimeError('MIGRATION_REQUIRED', 'unknown or invalid event schema');
  const event = value as import('@saturn-universe/core').RuntimeEvent;
  validatePayloadNumbers(event);
  return event;
}
