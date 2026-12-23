export * from './contracts.js';
export * from './tool-result-index.js';
export * from './compaction.js';
export * from './execution.js';
export * from './constants.js';
export * from './diagnostics.js';
export * from './event-stream.js';
export * from './mode-selection.js';
export * from './team.js';
export * from './workspace-uri.js';
export * from './runtime-hooks.js';
export * from './telemetry.js';
export * from './tool-definition.js';
export * from './token-estimator.js';
export * from './wait-for-operation.js';
import type {
  ArtifactRef,
  EventPosition,
  AgentSessionOwner,
  ExecutionRoute,
  RunStatus,
  RunState,
  RunTransition,
} from './contracts.js';
import { MAX_EVENT_POSITION } from './constants.js';
import { isTerminalRunStatus } from './contracts.js';
import { RuntimeError } from './diagnostics.js';
const maxPositionLength = MAX_EVENT_POSITION.toString().length;

export function isEventPosition(value: unknown): value is EventPosition {
  return (
    typeof value === 'string' &&
    value.length <= maxPositionLength &&
    /^(0|[1-9][0-9]*)$/.test(value) &&
    BigInt(value) <= MAX_EVENT_POSITION
  );
}

export const eventPositionCodec = {
  parse(value: unknown): EventPosition {
    if (!isEventPosition(value)) throw new RangeError('invalid event position');
    return value;
  },
  fromDatabase(value: bigint): EventPosition {
    if (typeof value !== 'bigint' || value < 0n || value > MAX_EVENT_POSITION)
      throw new RangeError('invalid event position');
    return value.toString() as EventPosition;
  },
  toDatabase(value: EventPosition): bigint {
    return BigInt(value);
  },
};

export function ownerAllowsRoute(owner: AgentSessionOwner, route: ExecutionRoute): boolean {
  if (owner.scope === 'project') return true;
  if (route.sessionId !== owner.sessionId) return false;
  return owner.scope !== 'run' || route.runId === owner.runId;
}

export function transitionRun(status: RunStatus, event: RunTransition): RunStatus {
  switch (event) {
    case 'run.started':
      if (status === 'created') return 'running';
      break;
    case 'run.paused':
      if (status === 'running') return 'paused';
      break;
    case 'run.resumed':
      if (status === 'paused') return 'running';
      break;
    case 'run.cancel_requested':
      if (status === 'created' || status === 'running' || status === 'paused') return 'cancelling';
      break;
    case 'run.completed':
      if (status === 'running') return 'completed';
      break;
    case 'run.failed':
      if (!isTerminalRunStatus(status)) return 'failed';
      break;
    case 'run.cancelled':
      if (status === 'cancelling') return 'cancelled';
      break;
  }
  throw new RuntimeError('INVALID_TRANSITION', `invalid run transition: ${status} -> ${event}`);
}

export function acceptsModelResponse(status: RunStatus): boolean {
  return status === 'running' || status === 'paused';
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(object)
        .filter((key) => object[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonicalJson(object[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

export type Hash = (value: unknown) => string;

export const DEFAULT_SUBAGENT_WALL_TIME_MS = 900_000;
export const DEFAULT_SUBAGENT_MAX_MODEL_ATTEMPTS = 25;

export function isLimited(limit: number | undefined): limit is number {
  return limit !== undefined && limit > 0;
}

export function earlierDeadline(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

export function resolveSubagentWallTimeMs(
  limits: Pick<import('./contracts.js').RuntimeLimits, 'wallTimeMs' | 'subagentWallTimeMs'>,
): number {
  if (limits.subagentWallTimeMs !== undefined) return limits.subagentWallTimeMs;
  if (isLimited(limits.wallTimeMs)) return limits.wallTimeMs;
  return DEFAULT_SUBAGENT_WALL_TIME_MS;
}

export function resolveSubagentMaxModelAttempts(
  limits: Pick<import('./contracts.js').RuntimeLimits, 'subagentMaxModelAttempts'>,
): number {
  return limits.subagentMaxModelAttempts ?? DEFAULT_SUBAGENT_MAX_MODEL_ATTEMPTS;
}

export type StartedRunState = RunState & { readonly deadlineAt: string };

// Execution/recovery boundaries validate once; the frozen deadline survives pauses and restarts.
export function requireStartedRun(state: RunState): StartedRunState {
  if (state.status === 'created' || !state.deadlineAt || !Number.isFinite(Date.parse(state.deadlineAt))) {
    throw new RuntimeError('INVALID_RUN_STATE', 'Started Run requires a persisted deadline');
  }
  return { ...state, deadlineAt: state.deadlineAt };
}

export function validateStartedRun(
  state: RunState,
  limits?: Pick<import('./contracts.js').RuntimeLimits, 'wallTimeMs'>,
): RunState {
  if (limits !== undefined && !isLimited(limits.wallTimeMs)) {
    if (
      state.status === 'created' ||
      (state.deadlineAt !== undefined && !Number.isFinite(Date.parse(state.deadlineAt)))
    ) {
      throw new RuntimeError('INVALID_RUN_STATE', 'Started Run requires a valid started state');
    }
    return state;
  }
  return requireStartedRun(state);
}

export function validateArtifactRef(value: unknown): ArtifactRef {
  if (!value || typeof value !== 'object')
    throw new RuntimeError('ARTIFACT_REF_INVALID', 'artifact reference must be an object');
  const ref = value as Record<string, unknown>;
  if (typeof ref.artifactId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.artifactId))
    throw new RuntimeError('ARTIFACT_REF_INVALID', 'invalid artifactId');
  if (typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256))
    throw new RuntimeError('ARTIFACT_REF_INVALID', 'invalid artifact sha256');
  if (ref.artifactId !== `sha256:${ref.sha256}`)
    throw new RuntimeError('ARTIFACT_REF_INVALID', 'artifactId and sha256 disagree');
  if (
    typeof ref.mediaType !== 'string' ||
    ref.mediaType.length === 0 ||
    ref.mediaType.length > 200 ||
    /\s/.test(ref.mediaType)
  )
    throw new RuntimeError('ARTIFACT_REF_INVALID', 'invalid artifact mediaType');
  if (typeof ref.byteLength !== 'number' || !Number.isSafeInteger(ref.byteLength) || ref.byteLength < 0)
    throw new RuntimeError('ARTIFACT_REF_INVALID', 'invalid artifact byteLength');
  return {
    artifactId: ref.artifactId,
    sha256: ref.sha256,
    mediaType: ref.mediaType,
    byteLength: ref.byteLength,
  };
}
export * from './model-catalog.js';
export * from './reasoning.js';
