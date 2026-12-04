import type { Context } from '@deepseek-ai/cordis';
import { agentExecutionRole, RuntimeError } from '@saturn-universe/core';
import type { AgentExecutionRole, AgentSessionId, ExecutionEnvironment } from '@saturn-universe/core';

export { primaryAgentRole as primaryRole } from '@saturn-universe/core';

const roles = ['main', 'worker', 'planner', 'search'] as const;
export type AgentScopeRole = AgentExecutionRole;
export type ContributionScope =
  | { readonly kind: 'global' }
  | { readonly kind: 'role'; readonly roles: readonly AgentScopeRole[] }
  | { readonly kind: 'agentSession'; readonly agentSessionId: AgentSessionId };
export interface ContributionTarget {
  readonly role: AgentScopeRole;
  readonly agentSessionId?: AgentSessionId;
}

export const globalScope = { kind: 'global' } as const;
export const mainTarget = { role: 'main' } as const;

export function contributionScopeKey(scope: ContributionScope): string | undefined {
  if (scope.kind === 'global') return undefined;
  return scope.kind === 'role' ? `role:${scope.roles.join(',')}` : `session:${scope.agentSessionId}`;
}

export function validateContributionScope(scope: unknown): ContributionScope {
  if (scope && typeof scope === 'object' && 'kind' in scope) {
    if (scope.kind === 'global') return globalScope;
    if (scope.kind === 'role' && 'roles' in scope && Array.isArray(scope.roles)) {
      const names: unknown[] = [...scope.roles];
      if (names.length && names.every((name) => roles.some((role) => role === name)))
        return { kind: 'role', roles: roles.filter((role) => names.includes(role)) };
    }
    if (
      scope.kind === 'agentSession' &&
      'agentSessionId' in scope &&
      typeof scope.agentSessionId === 'string' &&
      scope.agentSessionId.trim()
    )
      return { kind: 'agentSession', agentSessionId: scope.agentSessionId as AgentSessionId };
  }
  throw new RuntimeError(
    'INVALID_CONTRIBUTION_SCOPE',
    'Expected global, nonempty valid roles, or an Agent session ID',
  );
}

export function matchesScope(scope: ContributionScope, target: ContributionTarget): boolean {
  switch (scope.kind) {
    case 'global':
      return true;
    case 'role':
      return scope.roles.includes(target.role);
    case 'agentSession':
      return scope.agentSessionId === target.agentSessionId;
  }
}

export function executionTarget({
  route: { agentSessionId },
  config,
  membership,
}: ExecutionEnvironment): ContributionTarget {
  return { role: agentExecutionRole(config, membership), agentSessionId };
}

function layer<K, T>(layers: Map<K, Map<string, T>>, id: K): Map<string, T> {
  const existing = layers.get(id);
  if (existing) return existing;
  const created = new Map<string, T>();
  layers.set(id, created);
  return created;
}

export class ScopedLayers<T> {
  private readonly global = new Map<string, T>();
  private readonly byRole = new Map<AgentScopeRole, Map<string, T>>();
  private readonly bySession = new Map<AgentSessionId, Map<string, T>>();

  register(scope: ContributionScope, key: string, value: T): () => void {
    const validated = validateContributionScope(scope);
    const layers =
      validated.kind === 'global'
        ? [this.global]
        : validated.kind === 'role'
          ? validated.roles.map((role) => layer(this.byRole, role))
          : [layer(this.bySession, validated.agentSessionId)];
    if (layers.some((entries) => entries.has(key)))
      throw new RuntimeError(
        'DUPLICATE_SCOPED_CONTRIBUTION',
        `Contribution ${key} already exists in this scope`,
      );
    for (const entries of layers) entries.set(key, value);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const entries of layers) entries.delete(key);
      if (validated.kind === 'agentSession' && !layers[0]!.size)
        this.bySession.delete(validated.agentSessionId);
    };
  }

  resolve(
    { role, agentSessionId }: ContributionTarget,
    include: (value: T) => boolean = () => true,
  ): readonly T[] {
    const result = new Map<string, T>();
    const session = agentSessionId === undefined ? undefined : this.bySession.get(agentSessionId);
    for (const entries of [this.global, this.byRole.get(role), session]) {
      if (!entries) continue;
      for (const key of [...entries.keys()].sort()) {
        const value = entries.get(key)!;
        if (include(value)) result.set(key, value);
      }
    }
    return [...result.values()];
  }

  agentSessionIds(): readonly AgentSessionId[] {
    return [...this.bySession.keys()].sort();
  }
}

type VersionBinding = { readonly id: string; readonly version: string; readonly scopeKey?: string };

export class ScopedVersions<T> {
  private readonly active = new ScopedLayers<VersionBinding>();
  private readonly retained = new Map<
    string,
    {
      value: T;
      scope: ContributionScope;
      stop: () => void;
    }
  >();

  constructor(
    private readonly label: string,
    private readonly conflictCode: string,
  ) {}

  private key({ id, version, scopeKey }: VersionBinding): string {
    return JSON.stringify([id, version, scopeKey]);
  }

  register({ id, version }: VersionBinding, value: T, scope: ContributionScope, active = true) {
    const validated = validateContributionScope(scope);
    const scopeKey = contributionScopeKey(validated);
    const binding = { id, version, ...(scopeKey === undefined ? {} : { scopeKey }) };
    const key = this.key(binding);
    const conflict = () =>
      new RuntimeError(this.conflictCode, `${this.label} ${id}@${version} conflicts with a registration`);
    if (this.retained.has(key)) throw conflict();
    let stop: (() => void) | undefined;
    const activate = () => {
      if (stop) return;
      try {
        stop = this.active.register(validated, id, binding);
      } catch (error) {
        if (error instanceof RuntimeError && error.code === 'DUPLICATE_SCOPED_CONTRIBUTION') throw conflict();
        throw error;
      }
    };
    const deactivate = () => {
      stop?.();
      stop = undefined;
    };
    if (active) activate();
    this.retained.set(key, { value, scope: validated, stop: deactivate });
    return Object.assign(deactivate, { activate });
  }

  list(target: ContributionTarget): readonly VersionBinding[] {
    return this.active.resolve(target);
  }

  agentSessionIds(): readonly AgentSessionId[] {
    return this.active.agentSessionIds();
  }

  resolve(binding: VersionBinding) {
    const entry = this.retained.get(this.key(binding));
    if (!entry)
      throw new RuntimeError(
        'PLUGIN_VERSION_UNAVAILABLE',
        `${this.label} ${binding.id}@${binding.version} is unavailable`,
      );
    return entry;
  }

  release(binding: VersionBinding): boolean {
    const key = this.key(binding);
    this.retained.get(key)?.stop();
    return this.retained.delete(key);
  }

  clear(): void {
    for (const entry of this.retained.values()) entry.stop();
    this.retained.clear();
  }
}

export function onScopedEvent<T>(
  ctx: Context,
  scope: ContributionScope,
  subscribe: (observe: (target: ContributionTarget, event: T) => void) => () => unknown,
  observe: (event: T, target: ContributionTarget) => void,
) {
  const validated = validateContributionScope(scope);
  return ctx.effect(() =>
    subscribe((target, event) => {
      if (matchesScope(validated, target)) observe(event, target);
    }),
  );
}
