import { RuntimeError } from './diagnostics.js';
import type { ModelRequest, RuntimeHooks, ToolPermission, ToolPermissionRequest } from './contracts.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

export function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeSnapshot(child);
  }
  return value;
}

export function snapshotToolPermissionRequest(request: ToolPermissionRequest): ToolPermissionRequest {
  const snapshot = structuredClone(request);
  freezeSnapshot(snapshot.arguments);
  Object.defineProperty(snapshot, 'arguments', { writable: false, configurable: false });
  return snapshot;
}

export async function rewriteModelRequest(
  request: ModelRequest,
  hook: NonNullable<RuntimeHooks['beforeModelRequest']>,
): Promise<ModelRequest> {
  const snapshot = structuredClone(request);
  freezeSnapshot(snapshot);
  return applyModelRequestPatch(request, await hook(snapshot));
}

function applyModelRequestPatch(request: ModelRequest, patch: unknown): ModelRequest {
  if (patch === undefined) return request;
  if (!isRecord(patch) || Reflect.ownKeys(patch).some((key) => key !== 'metadata'))
    throw new RuntimeError('INVALID_MODEL_REQUEST_PATCH', 'Model request hooks may only change metadata');
  const metadata = Object.hasOwn(patch, 'metadata') ? patch.metadata : undefined;
  if (metadata === undefined) return request;
  if (!isRecord(metadata) || Object.getOwnPropertySymbols(metadata).length)
    throw new RuntimeError('INVALID_MODEL_REQUEST_PATCH', 'Model request metadata must be a string map');
  const entries = Object.entries(metadata);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === 'string'))
    throw new RuntimeError('INVALID_MODEL_REQUEST_PATCH', 'Model request metadata values must be strings');
  return {
    ...request,
    responsesOptions: { ...request.responsesOptions, metadata: Object.fromEntries(entries) },
  };
}

const severity = { allow: 0, ask: 1, deny: 2 } as const;

export function tightenToolPermission(
  current: ToolPermission,
  proposed: ToolPermission | void,
): ToolPermission {
  if (proposed === undefined) return current;
  const { decision } = proposed;
  if (decision === 'allow') return current;
  if ((decision !== 'ask' && decision !== 'deny') || typeof proposed.reason !== 'string')
    throw new RuntimeError('INVALID_TOOL_PERMISSION', 'Permission hook returned an invalid decision');
  // A validation failure can never replace an actual policy denial, in either hook order.
  if (decision === 'deny' && proposed.code === 'INVALID_ARGUMENTS') {
    if (current.decision === 'deny') return current;
    return { decision, reason: proposed.reason, code: proposed.code };
  }
  if (decision === 'deny' && current.decision === 'deny' && current.code === 'INVALID_ARGUMENTS')
    return { decision, reason: proposed.reason };
  return severity[decision] > severity[current.decision] ? { decision, reason: proposed.reason } : current;
}
