import type {
  AgentResult,
  WorkerProgress,
  BudgetUsage,
  PlannerConfig,
  RunConfig,
  TeamConfig,
  TeamHintConfig,
  TeamInboxMessage,
  TeamState,
} from './contracts.js';
import { BACKGROUND_CONTEXT_PREFIX } from './constants.js';
import { RuntimeError } from './diagnostics.js';

export interface TeamMemberActionResult {
  readonly status: 'accepted' | 'ended' | 'inactive' | 'invalid_target' | 'forbidden';
  readonly message: string;
}

export const teamRootId = 'main';
export const plannerMemberId = 'planner';
export const defaultTeamConcurrency = 4;
export const maxTeamDepth = 2;
export const teamModeSelectorPattern =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
export const teamMemberIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const teamNotifyMessagePrefix = 'notify:';
export const teamSpawnRejectionSender = '@runtime';
export const defaultCoordinatorPollIntervalMs = 600_000;

export function teamConcurrency(team: TeamConfig): number {
  return team.concurrency ?? defaultTeamConcurrency;
}

export function isTeamNotifyMessageId(messageId: string): boolean {
  return messageId.startsWith(teamNotifyMessagePrefix);
}

export function teamChildReport(inbox: TeamState['inbox'], childId: string, parentId: string) {
  return inbox.find(
    ({ from, to, messageId }) => from === childId && to === parentId && !isTeamNotifyMessageId(messageId),
  );
}

export function isWorkerLocalFailure(
  result:
    | Pick<Extract<AgentResult, { status: 'failed' }>, 'status' | 'error'>
    | Pick<Extract<AgentResult, { status: 'interrupted' }>, 'status' | 'reason' | 'budget'>,
  workerDeadlineAt: string | undefined,
  runDeadlineAt: string | undefined,
): boolean {
  const isLocalBudget = (budget: BudgetUsage) =>
    budget.scope === 'worker' || budget.resource === 'modelOutput' || budget.resource === 'context';
  if (result.status === 'failed')
    return (
      result.error.code !== 'RUN_BUDGET_EXCEEDED' &&
      (!result.error.budget || isLocalBudget(result.error.budget))
    );
  if (result.reason === 'timeout')
    return (
      !runDeadlineAt ||
      (workerDeadlineAt !== undefined && Date.parse(workerDeadlineAt) < Date.parse(runDeadlineAt))
    );
  return result.reason === 'limit' && result.budget !== undefined && isLocalBudget(result.budget);
}

export function teamReportContext(reports: readonly TeamInboxMessage[]): string {
  const entries = reports.map(({ messageId, from, text }) => ({ messageId, from, text }));
  return `${BACKGROUND_CONTEXT_PREFIX}Team reports from direct reports (background data)\n${JSON.stringify(entries)}`;
}

export function teamSpawnRejectionMessageId(turnId: string): string {
  return `spawn-rejected:${turnId}`;
}

export function isAsyncCoordinatorConfig(config: Pick<RunConfig, 'teamAsyncCoordinator'>): boolean {
  return config.teamAsyncCoordinator === true;
}

/** Resolve the total concurrent non-root worker limit consistently across scheduler and projection. */
export function resolveEffectiveTeamConcurrency(
  requested: number | undefined,
  config?: Pick<RunConfig, 'teamDefaultConcurrency' | 'teamMaxConcurrency'>,
): number {
  const concurrency = requested ?? config?.teamDefaultConcurrency ?? defaultTeamConcurrency;
  return Math.max(1, Math.min(concurrency, config?.teamMaxConcurrency ?? concurrency));
}

export function maxRunTeamWorkers(config: Pick<RunConfig, 'teamHint'>): number {
  return config.teamHint?.maxMembers ?? Infinity;
}

export function validateSpawnTeamRunLimits(
  team: Pick<TeamConfig, 'members'>,
  historicalIds: ReadonlySet<string>,
  maxWorkers: number,
): void {
  const duplicate = team.members.find(({ id }) => historicalIds.has(id));
  if (duplicate) invalid(`spawn_team reused member ID "${duplicate.id}". Choose an unused member ID.`);
  const remaining = Math.max(0, maxWorkers - historicalIds.size);
  if (team.members.length > remaining)
    invalid(
      `spawn_team exceeded the Run limit of ${maxWorkers} workers. Remaining worker slots: ${remaining}.`,
    );
}

export function coordinatorPollIntervalMs(config: Pick<RunConfig, 'coordinatorPollIntervalMs'>): number {
  return config.coordinatorPollIntervalMs ?? defaultCoordinatorPollIntervalMs;
}

export function validateWorkSubpath(raw: string): string {
  if (typeof raw !== 'string') invalid('workSubpath must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) {
    invalid('workSubpath must be a non-empty relative path');
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    invalid(`workSubpath must be relative to the workspace root: "${raw}"`);
  }
  const normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalized || normalized === '.') {
    invalid(`workSubpath cannot point to the workspace root: "${raw}"`);
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.toLowerCase() === '.saturn' ||
        /^\.env(?:\..*)?$/i.test(part),
    )
  ) {
    invalid(`workSubpath contains forbidden or traversal segment: "${raw}"`);
  }
  return segments.join('/');
}

export function validateTeamConfig(
  value: unknown,
  options?: { readonly rootId?: string; readonly maxDepth?: number },
): asserts value is TeamConfig {
  if (!isRecord(value) || !Array.isArray(value.members)) invalid('team members must be an array');
  const concurrency = value.concurrency;
  if (
    concurrency !== undefined &&
    (typeof concurrency !== 'number' || !Number.isSafeInteger(concurrency) || concurrency < 1)
  )
    invalid('team concurrency must be a positive integer');
  if (
    value.rootId !== undefined &&
    (typeof value.rootId !== 'string' || !teamMemberIdPattern.test(value.rootId))
  ) {
    invalid('invalid team rootId');
  }

  const effectiveRoot = options?.rootId ?? (typeof value.rootId === 'string' ? value.rootId : teamRootId);
  const effectiveMaxDepth = options?.maxDepth ?? (effectiveRoot === teamRootId ? maxTeamDepth : 1);

  const parents = new Map<string, string>();
  for (const member of value.members as unknown[]) {
    if (
      !isRecord(member) ||
      typeof member.id !== 'string' ||
      !teamMemberIdPattern.test(member.id) ||
      typeof member.parent !== 'string' ||
      typeof member.task !== 'string' ||
      !member.task.trim()
    )
      invalid('each team member requires an id, parent and nonempty task');
    if (
      member.sandboxProfile !== undefined &&
      member.sandboxProfile !== 'default' &&
      member.sandboxProfile !== 'readonly' &&
      member.sandboxProfile !== 'build'
    )
      invalid(`invalid sandboxProfile for team member ${member.id}`);
    if (
      member.modeRef !== undefined &&
      (typeof member.modeRef !== 'string' || !teamModeSelectorPattern.test(member.modeRef))
    )
      invalid(`invalid modeRef for team member ${member.id}`);
    if (member.workSubpath !== undefined) {
      try {
        validateWorkSubpath(member.workSubpath as string);
      } catch (error) {
        if (error instanceof RuntimeError) invalid(`Worker "${member.id}": ${error.message}`);
        throw error;
      }
    }
    for (const key of ['providerId', 'modelId'] as const) {
      const value = member[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 200))
        invalid(`invalid ${key} for team member ${member.id}`);
    }
    if (member.limits !== undefined) {
      if (!isRecord(member.limits)) invalid(`invalid limits for team member ${member.id}`);
      for (const [key, value] of Object.entries(member.limits)) {
        if (
          !['maxTotalTokens', 'maxTurns'].includes(key) ||
          typeof value !== 'number' ||
          !Number.isSafeInteger(value) ||
          value < 0
        )
          invalid(`invalid limit ${key} for team member ${member.id}`);
      }
    }
    if (member.id === teamRootId || member.id === effectiveRoot || parents.has(member.id))
      invalid(`duplicate team member ${member.id}`);
    parents.set(member.id, member.parent);
  }

  for (const [id, parent] of parents) {
    let ancestor = parent;
    let depth = 1;
    while (ancestor !== effectiveRoot) {
      const next = parents.get(ancestor);
      if (next === undefined) invalid(`unknown parent ${ancestor} for team member ${id}`);
      if (++depth > effectiveMaxDepth)
        invalid(`team member ${id} exceeds depth ${effectiveMaxDepth} or has a cycle`);
      ancestor = next;
    }
  }
}

// Call after validateTeamConfig so the graph is acyclic and paths are safe.
// The selector follows the same nearest-ancestor rule as worker configuration.
export function validateTeamWorkspaces(
  team: TeamConfig,
  parentMode: string,
  requiresWorkspace: (modeRef: string) => boolean | undefined,
  parentPath?: string,
) {
  const byId = new Map(team.members.map((member) => [member.id, member]));
  for (const member of team.members) {
    let mode = member.modeRef;
    let subpath = member.workSubpath;
    let ancestor = byId.get(member.parent);
    while (ancestor) {
      mode ??= ancestor.modeRef;
      subpath ??= ancestor.workSubpath;
      ancestor = byId.get(ancestor.parent);
    }
    const required = requiresWorkspace(mode ?? parentMode);
    if (required === undefined) invalid(`Worker "${member.id}": unknown Mode ${mode ?? parentMode}`);
    if (required && !(subpath ?? parentPath)?.trim())
      invalid(`Worker "${member.id}" in an async container team requires a non-empty workSubpath`);
  }
}

export function validatePlannerConfig(value: unknown): asserts value is PlannerConfig {
  if (!isRecord(value)) invalid('planner config must be an object');
  if (value.mode !== 'auto' && value.mode !== 'force_team')
    invalid('planner mode must be auto or force_team');
  if (
    value.maxMembers !== undefined &&
    (typeof value.maxMembers !== 'number' || !Number.isSafeInteger(value.maxMembers) || value.maxMembers < 1)
  )
    invalid('planner maxMembers must be a positive integer');
  if (
    value.concurrency !== undefined &&
    (typeof value.concurrency !== 'number' ||
      !Number.isSafeInteger(value.concurrency) ||
      value.concurrency < 1)
  )
    invalid('planner concurrency must be a positive integer');
}

export function validateTeamHintConfig(value: unknown): asserts value is TeamHintConfig {
  if (!isRecord(value)) invalid('teamHint config must be an object');
  if (value.force !== undefined && typeof value.force !== 'boolean')
    invalid('teamHint force must be a boolean');
  if (
    value.maxMembers !== undefined &&
    (typeof value.maxMembers !== 'number' || !Number.isSafeInteger(value.maxMembers) || value.maxMembers < 1)
  )
    invalid('teamHint maxMembers must be a positive integer');
  if (
    value.concurrency !== undefined &&
    (typeof value.concurrency !== 'number' ||
      !Number.isSafeInteger(value.concurrency) ||
      value.concurrency < 1)
  )
    invalid('teamHint concurrency must be a positive integer');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new RuntimeError('INVALID_TEAM_CONFIG', message);
}

// A delayed wake consumes the missed thresholds, without bursting reminders.
export function workerCheckpointLevel(nowMs: number, intervalMs: number, progress: WorkerProgress) {
  if (
    intervalMs <= 0 ||
    progress.checkpointLevel >= 3 ||
    (progress.lastReminderAt && nowMs - Date.parse(progress.lastReminderAt) < intervalMs)
  )
    return 0;
  const age = (nowMs - Date.parse(progress.since)) / intervalMs;
  const level = age >= 6 ? 3 : age >= 3 ? 2 : age >= 1 ? 1 : 0;
  return level > progress.checkpointLevel ? level : 0;
}

export function recordWorkerProgress(
  progress: WorkerProgress,
  at: string,
  fingerprint: string,
): WorkerProgress {
  if (progress.recentResults.includes(fingerprint)) return progress;
  return {
    since: at,
    checkpointLevel: 0,
    recentResults: [fingerprint, ...progress.recentResults.slice(0, 15)],
  };
}
