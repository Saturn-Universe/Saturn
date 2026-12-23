import {
  RuntimeError,
  defaultTeamConcurrency,
  resolveEffectiveTeamConcurrency,
  teamNotifyMessagePrefix,
  validateTeamConfig,
  validateTeamWorkspaces,
  teamMemberIdPattern,
  teamModeSelectorPattern,
  teamRootId,
  validateSpawnTeamRunLimits,
} from '@saturn-universe/core';
import type {
  JsonValue,
  RunId,
  TeamChildWait,
  TeamConfig,
  TeamMemberActionResult,
  ToolBinding,
  ToolContext,
  ToolObservation,
} from '@saturn-universe/core';

export const spawnTeamToolName = 'spawn_team';
export const teamNotifyParentToolName = 'team_notify_parent';
export const teamWaitToolName = 'team_wait';

export type SpawnWorkerChildren = (
  context: ToolContext,
  reason: string,
  team: TeamConfig,
) => Promise<
  { readonly status: 'admitted' | 'replayed' } | { readonly status: 'rejected'; readonly message: string }
>;

export interface SpawnTeamCallerContext {
  readonly memberId: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly modeRef?: string | undefined;
  readonly maxActiveDepth1?: number | undefined;
  readonly activeDepth1Count?: number | undefined;
  readonly maxConcurrentWorkers?: number | undefined;
  readonly requiresWorkspace?: (modeRef: string) => boolean | undefined;
  readonly workSubpath?: string | undefined;
  readonly historicalMemberIds?: ReadonlySet<string>;
  readonly maxRunWorkers?: number;
}

export interface CreateSpawnTeamToolOptions {
  readonly legacyLimits?: boolean;
  /** Preserve the task and reason schema of frozen v5-v8 calls. */
  readonly legacyTaskSchema?: boolean;
  readonly includeSandboxProfile?: boolean;
  readonly includeWorkSubpath?: boolean;
  readonly includeWorkerExecution?: boolean;
  readonly resolveCaller?: (ctx: ToolContext) => Promise<SpawnTeamCallerContext>;
  readonly resolveModeRef?: (selector: string) => string | undefined;
  readonly spawnWorkerChildren?: SpawnWorkerChildren;
}

interface SpawnTeamInput {
  readonly reason?: string;
  readonly concurrency?: number;
  readonly members: readonly {
    readonly id: string;
    readonly parent?: string;
    readonly task: string;
    readonly sandboxProfile?: 'default' | 'readonly' | 'build';
    readonly workSubpath?: string;
    readonly modeRef?: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly limits?: TeamConfig['members'][number]['limits'];
  }[];
}

const MAIN_PARENT_ALIASES = new Set(['coordinator', 'root', 'self']);

export function createSpawnTeamTool(options?: CreateSpawnTeamToolOptions): ToolBinding {
  const includeSandboxProfile = options?.includeSandboxProfile === true;
  const includeWorkSubpath = options?.includeWorkSubpath === true;
  const includeWorkerExecution = options?.includeWorkerExecution === true;
  const resolveModeRef = options?.resolveModeRef;
  const extended = includeSandboxProfile || includeWorkSubpath;
  const legacyLimits = options?.legacyLimits === true;
  const simplified = extended && !legacyLimits && !options?.legacyTaskSchema;
  const dispatch = options?.spawnWorkerChildren;
  const version = dispatch ? 8 : includeWorkerExecution ? 7 : resolveModeRef ? 6 : extended ? 5 : 4;
  return {
    definition: {
      name: spawnTeamToolName,
      version: String(legacyLimits ? version - 3 : simplified ? version + 4 : version),
      description: dispatch
        ? 'Delegate independent parts of your task to background child workers. Give each child a focused task and an ID. Continue your own work immediately. Use team_wait when you need a result before proceeding.'
        : extended
          ? "Default to handling single-file, single-binary, simple linear verification, or short-command tasks directly as a single agent; do NOT spawn workers for simple static checks, a single debugging session, or short validation scripts. Call spawn_team only when the task genuinely contains 2+ time-consuming, independent modules or subsystems (e.g., separate services, frontend/backend splits, or parallel multi-module analysis in a large codebase) where you need parallel coverage while occupied elsewhere. Give each worker a strictly non-overlapping scope and concrete deliverable so teammates do not repeat identical baseline checks. members[].parent is optional and defaults to the current caller ('main' for the main session, or your own member ID for a Depth-1 worker; main-session aliases 'coordinator', 'root', and 'self' automatically normalize to 'main'). End your turn immediately with NO further tool calls after calling this tool so the runtime executes the team workers and returns their reports in the next turn."
          : 'Default to handling single-file, single-binary, simple linear verification, or short-command tasks directly as a single agent; do NOT spawn workers for simple static checks, a single debugging session, or short validation scripts. Call spawn_team only when the task genuinely contains 2+ time-consuming, independent modules or subsystems (e.g., separate services, frontend/backend splits, or parallel multi-module analysis in a large codebase) where you need parallel coverage while occupied elsewhere. Give each worker a strictly non-overlapping scope and concrete deliverable so teammates do not repeat identical baseline checks. End your turn immediately with NO further tool calls after calling this tool so the runtime executes the team workers and returns their reports in the next turn.',
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', minLength: 1, maxLength: 1000 },
          concurrency: { type: 'integer', minimum: 1, ...(legacyLimits ? { maximum: 16 } : {}) },
          members: {
            type: 'array',
            minItems: 1,
            ...(legacyLimits ? { maxItems: 15 } : {}),
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 64 },
                parent: extended
                  ? {
                      type: 'string',
                      minLength: 1,
                      maxLength: 64,
                      description:
                        "Optional parent member ID. Omit to default to the current caller ('main' for the main coordinator, or your own member ID for a Depth-1 worker). For the main coordinator, 'coordinator', 'root', and 'self' normalize to 'main'.",
                    }
                  : { type: 'string', minLength: 1, maxLength: 64 },
                task: simplified
                  ? {
                      type: 'string',
                      minLength: 1,
                      description:
                        'Give a focused assignment. Provide just id and task per worker to use the current caller as parent and runtime defaults for execution.',
                    }
                  : { type: 'string', minLength: 1, maxLength: extended ? 8000 : 4000 },
                ...(resolveModeRef
                  ? {
                      modeRef: {
                        type: 'string',
                        pattern: teamModeSelectorPattern.source,
                        description:
                          'Optional Mode name or versioned reference. Defaults to the parent Mode.',
                      },
                    }
                  : {}),
                ...(includeSandboxProfile
                  ? { sandboxProfile: { type: 'string', enum: ['default', 'readonly', 'build'] } }
                  : {}),
                ...(includeWorkerExecution
                  ? {
                      providerId: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 200,
                        description: 'Optional configured provider ID.',
                      },
                      modelId: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 200,
                        description: 'Optional configured model ID.',
                      },
                      limits: {
                        type: 'object',
                        properties: {
                          maxTotalTokens: { type: 'integer', minimum: 0 },
                          maxTurns: { type: 'integer', minimum: 0 },
                        },
                        additionalProperties: false,
                        description: 'Optional limits for this worker. Use 0 to inherit the Run cap.',
                      },
                    }
                  : {}),
                ...(includeWorkSubpath
                  ? {
                      workSubpath: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 512,
                        description:
                          'Relative directory path under workspace root mounted at container /workspace root. A worker can omit it to inherit its parent worker’s workSubpath.',
                      },
                    }
                  : {}),
              },
              required: extended ? ['id', 'task'] : ['id', 'parent', 'task'],
              additionalProperties: false,
            },
          },
        },
        required: simplified ? ['members'] : ['reason', 'members'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: Boolean(dispatch),
      supportsReconcile: false,
      concurrency: 'serial_per_run',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(input, ctx): Promise<ToolObservation> {
        const caller = options?.resolveCaller
          ? await options.resolveCaller(ctx)
          : { memberId: 'main', depth: 0, maxDepth: 1 };
        if (caller.depth >= caller.maxDepth) {
          return {
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'TEAM_MAX_DEPTH_EXCEEDED',
                message: `Member "${caller.memberId}" at depth ${caller.depth} cannot spawn further sub-teams (maxDepth=${caller.maxDepth})`,
                retryable: false,
              },
            },
          };
        }
        const parsed = input as unknown as SpawnTeamInput;
        const reason =
          simplified && parsed?.reason === undefined && Array.isArray(parsed?.members)
            ? `Delegate to ${parsed.members.length} worker(s) from ${caller.memberId}`
            : typeof parsed?.reason === 'string'
              ? parsed.reason.trim()
              : '';
        if (!reason) return invalidTeam('reason must not be empty');
        if (!Array.isArray(parsed.members) || parsed.members.length === 0) {
          return invalidTeam('members must contain at least one worker');
        }
        const declaredIds = new Set(
          parsed.members
            .map((member) => (typeof member?.id === 'string' ? member.id.trim() : ''))
            .filter(Boolean),
        );
        const members: TeamConfig['members'][number][] = [];
        for (const member of parsed.members) {
          const rawParent = typeof member.parent === 'string' ? member.parent.trim() : '';
          let resolvedParent = rawParent || caller.memberId;
          if (
            caller.memberId === 'main' &&
            MAIN_PARENT_ALIASES.has(resolvedParent.toLowerCase()) &&
            !declaredIds.has(resolvedParent)
          ) {
            resolvedParent = 'main';
          }
          const modeRef =
            typeof member.modeRef === 'string' && teamModeSelectorPattern.test(member.modeRef)
              ? resolveModeRef?.(member.modeRef)
              : undefined;
          if (member.modeRef !== undefined && !modeRef)
            return invalidTeam(`Invalid or unknown modeRef for team member ${member.id}: ${member.modeRef}`);
          members.push({
            id: member.id,
            parent: resolvedParent,
            task: member.task,
            ...(member.sandboxProfile !== undefined ? { sandboxProfile: member.sandboxProfile } : {}),
            ...(member.workSubpath !== undefined ? { workSubpath: member.workSubpath } : {}),
            ...(modeRef !== undefined ? { modeRef } : {}),
            ...(includeWorkerExecution && member.providerId !== undefined
              ? { providerId: member.providerId }
              : {}),
            ...(includeWorkerExecution && member.modelId !== undefined ? { modelId: member.modelId } : {}),
            ...(includeWorkerExecution && member.limits !== undefined ? { limits: member.limits } : {}),
          });
        }
        if (caller.depth === 0 && caller.maxActiveDepth1 !== undefined) {
          const requestedDepth1 = members.filter((member) => member.parent === 'main').length;
          const activeDepth1 = caller.activeDepth1Count ?? 0;
          const availableSlots = Math.max(0, caller.maxActiveDepth1 - activeDepth1);
          if (requestedDepth1 > availableSlots) {
            return invalidTeam(
              `Cannot spawn ${requestedDepth1} Depth-1 worker(s): max_active_depth1 is ${caller.maxActiveDepth1}, currently ${activeDepth1} active Depth-1 worker(s) (${availableSlots} slot(s) available). Spawn at most ${availableSlots} Depth-1 worker(s) now and backfill incrementally as active workers complete.`,
            );
          }
        }
        if (
          parsed.concurrency !== undefined &&
          (!Number.isSafeInteger(parsed.concurrency) || parsed.concurrency < 1)
        )
          return invalidTeam('concurrency must be a positive integer');
        const maxConcurrency =
          caller.maxConcurrentWorkers ?? (legacyLimits ? undefined : defaultTeamConcurrency);
        const concurrency =
          parsed.concurrency === undefined || maxConcurrency === undefined
            ? parsed.concurrency
            : resolveEffectiveTeamConcurrency(parsed.concurrency, {
                teamMaxConcurrency: maxConcurrency,
              });
        const team: TeamConfig = {
          members,
          ...(concurrency !== undefined ? { concurrency } : {}),
          ...(caller.memberId !== 'main' ? { rootId: caller.memberId } : {}),
        };
        try {
          validateTeamConfig(team, {
            rootId: caller.memberId,
            maxDepth: caller.maxDepth - caller.depth,
          });
          if (caller.requiresWorkspace && caller.modeRef)
            validateTeamWorkspaces(team, caller.modeRef, caller.requiresWorkspace, caller.workSubpath);
          if (!dispatch && (caller.historicalMemberIds || caller.maxRunWorkers !== undefined))
            validateSpawnTeamRunLimits(
              team,
              caller.historicalMemberIds ?? new Set(),
              caller.maxRunWorkers ?? Infinity,
            );
        } catch (err) {
          if (err instanceof RuntimeError) {
            return {
              effect: 'none',
              outcome: {
                status: 'error',
                error: { code: err.code, message: err.message, retryable: false },
              },
            };
          }
          throw err;
        }
        if (dispatch) {
          const result = await dispatch(ctx, reason, team);
          if (result.status === 'rejected') return invalidTeam(result.message);
          return {
            effect: 'applied',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: 'Child workers accepted. Continue your own task.' }],
              data: { kind: spawnTeamToolName, memberIds: team.members.map(({ id }) => id) },
            },
          };
        }
        const teamData: { [key: string]: JsonValue } = {
          members: members.map((member) => ({ ...member })),
          ...(concurrency !== undefined ? { concurrency } : {}),
          ...(caller.memberId !== 'main' ? { rootId: caller.memberId } : {}),
        };
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text: `Team spawn recorded with ${team.members.length} worker(s). End your turn immediately so the runtime executes the team workers and returns their reports in the next turn.`,
              },
            ],
            data: {
              kind: spawnTeamToolName,
              reason,
              team: teamData,
            },
          },
        };
      },
    },
  };
}

export function createTeamWaitTool(
  children: (context: ToolContext) => Promise<readonly string[]>,
): ToolBinding {
  return {
    definition: {
      name: teamWaitToolName,
      version: '1',
      description:
        'Yield while you need reports from your direct child workers. Omit memberIds to wait for all direct children. Use mode any to resume as soon as a selected child reports.',
      inputSchema: {
        type: 'object',
        properties: {
          memberIds: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } },
          mode: { type: 'string', enum: ['any', 'all'] },
        },
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 5000,
    },
    handler: {
      async invoke(input, context): Promise<ToolObservation> {
        const direct = await children(context);
        const selection = input as unknown as Partial<TeamChildWait>;
        const memberIds = [...(selection.memberIds ?? direct)];
        if (!memberIds.length || memberIds.some((id) => !direct.includes(id)))
          return invalidTeam('team_wait requires at least one direct child worker belonging to this Run.');
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: 'Waiting for the selected child reports where required.' }],
            data: { kind: teamWaitToolName, memberIds, mode: selection.mode ?? 'all' },
          },
        };
      },
    },
  };
}

function invalidTeam(message: string): ToolObservation {
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', message, retryable: false },
    },
  };
}

export interface TeamNotifyParentCallerContext {
  readonly memberId: string;
  readonly parentId?: string | null;
  readonly depth: number;
  readonly asyncWorker?: boolean;
}

export interface TeamNotifyParentDelivery {
  readonly runId: RunId;
  readonly from: string;
  readonly to: string;
  readonly messageId: string;
  readonly text: string;
  readonly kind?: string;
}

export interface CreateTeamNotifyParentToolOptions {
  readonly resolveCaller?: (ctx: ToolContext) => Promise<TeamNotifyParentCallerContext>;
  readonly notifyParent?: (delivery: TeamNotifyParentDelivery) => Promise<void>;
  readonly asyncWorkers?: boolean;
}

interface TeamNotifyParentInput {
  readonly message: string;
  readonly kind?: string;
}

export function createTeamNotifyParentTool(options?: CreateTeamNotifyParentToolOptions): ToolBinding {
  return {
    definition: {
      name: teamNotifyParentToolName,
      version: options?.asyncWorkers ? '2' : '1',
      description: options?.asyncWorkers
        ? 'Send a non-blocking progress update to your direct parent. Continue your current work after sending it.'
        : 'Depth-1 Worker only: send a lightweight non-blocking incremental update to your parent coordinator (main) without terminating or interrupting your own turn. Use this to report key milestones, remote instance quota/cooldown blocks, or cross-challenge clues.',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', minLength: 1, maxLength: 4000 },
          kind: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description:
              "Optional category label such as 'milestone', 'blocker', 'quota', 'clue', or 'info'.",
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'serial_per_run',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(input, ctx): Promise<ToolObservation> {
        const parsed = input as unknown as TeamNotifyParentInput;
        const message = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
        if (!message || message.length > 4000) {
          return notifyError('INVALID_INPUT', 'message must be a non-empty string up to 4000 characters');
        }
        const rawKind = parsed?.kind;
        if (
          rawKind !== undefined &&
          (typeof rawKind !== 'string' || !rawKind.trim() || rawKind.trim().length > 64)
        ) {
          return notifyError('INVALID_INPUT', 'kind must be a non-empty string up to 64 characters');
        }
        const kind = typeof rawKind === 'string' ? rawKind.trim() : undefined;

        const caller = options?.resolveCaller
          ? await options.resolveCaller(ctx)
          : { memberId: 'main', parentId: null, depth: 0 };
        if (
          (caller.depth !== 1 && !(options?.asyncWorkers && caller.asyncWorker)) ||
          caller.memberId === 'main' ||
          !caller.parentId
        ) {
          return notifyError(
            'TEAM_NOTIFY_FORBIDDEN',
            `team_notify_parent is only available to Depth-1 workers (caller "${caller.memberId}" has depth=${caller.depth})`,
          );
        }

        const callKey =
          (typeof ctx?.executionKey === 'string' && ctx.executionKey.trim()) ||
          (typeof ctx?.attemptId === 'string' && ctx.attemptId.trim()) ||
          `${caller.memberId}:${Date.now()}`;
        const messageId = `${teamNotifyMessagePrefix}${callKey}`;
        const text = kind ? `[${kind}] ${message}` : message;

        await options?.notifyParent?.({
          runId: ctx.runId,
          from: caller.memberId,
          to: caller.parentId,
          messageId,
          text,
          ...(kind ? { kind } : {}),
        });

        return {
          effect: 'applied',
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text: `Incremental notification (${messageId}) sent to ${caller.parentId}. Continue executing your assigned task.`,
              },
            ],
            data: {
              kind: teamNotifyParentToolName,
              from: caller.memberId,
              to: caller.parentId,
              messageId,
              ...(kind ? { notificationKind: kind } : {}),
            },
          },
        };
      },
    },
  };
}

export const teamSteerMemberToolName = 'team_steer_member';
export const teamStopMemberToolName = 'team_stop_member';

export function isTeamMemberControlTool(name: string): boolean {
  return name === teamSteerMemberToolName || name === teamStopMemberToolName;
}

export type TeamMemberAction = (
  ctx: ToolContext,
  memberId: string,
  text: string,
) => Promise<TeamMemberActionResult>;

export function createTeamSteerMemberTool(steer: TeamMemberAction): ToolBinding {
  return createTeamMemberTool(
    teamSteerMemberToolName,
    'Send a corrective instruction to one active team worker. Interrupts inference or waits for the current tool batch to finish.',
    'message',
    steer,
  );
}

export function createTeamStopMemberTool(stop: TeamMemberAction): ToolBinding {
  return createTeamMemberTool(
    teamStopMemberToolName,
    'Stop one active team worker. Provide the reason. The other workers continue, and you receive a report after cleanup.',
    'reason',
    stop,
  );
}

function createTeamMemberTool(
  name: string,
  description: string,
  field: 'message' | 'reason',
  action: TeamMemberAction,
): ToolBinding {
  return {
    definition: {
      name,
      version: '1',
      description,
      inputSchema: {
        type: 'object',
        properties: {
          memberId: { type: 'string', minLength: 1, maxLength: 64 },
          [field]: { type: 'string', minLength: 1, maxLength: 4000 },
        },
        required: ['memberId', field],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(input, ctx): Promise<ToolObservation> {
        const parsed = input as Partial<Record<'memberId' | 'message' | 'reason', unknown>> | null;
        const memberId = parsed?.memberId;
        if (typeof memberId !== 'string' || !teamMemberIdPattern.test(memberId) || memberId === teamRootId)
          return notifyError('INVALID_INPUT', 'memberId must identify a worker in the current Run');
        const value = parsed?.[field];
        const text = typeof value === 'string' ? value.trim() : '';
        if (!text || text.length > 4000)
          return notifyError('INVALID_INPUT', `${field} must be a non-empty string up to 4000 characters`);
        const result = await action(ctx, memberId, text);
        if (result.status === 'forbidden' || result.status === 'invalid_target')
          return notifyError(result.status.toUpperCase(), result.message);
        return {
          effect: result.status === 'accepted' ? 'applied' : 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: result.message }],
            data: { kind: name, memberId, ...result },
          },
        };
      },
    },
  };
}

function notifyError(code: string, message: string): ToolObservation {
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: { code, message, retryable: false },
    },
  };
}
