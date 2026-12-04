import {
  RuntimeError,
  sameWorkspaceRootUri,
  streamsRequiredForCommit,
  teamRootId,
  validatePlannerConfig,
  validateTeamConfig,
} from '@saturn-universe/core';
import type {
  EventMetadata,
  AdmissionState,
  RunConfig,
  RuntimeCommand,
  CommitReceipt,
  CommandId,
  EventId,
  EventIntent,
  EventType,
  EventDataMap,
  ScopeFor,
  JsonValue,
  WorkspaceId,
  AgentId,
  SessionId,
  SurfaceQuerySnapshot,
  AgentSessionId,
  TeamConfig,
  TeamMemberConfig,
  RunId,
  TurnId,
  MessageId,
} from '@saturn-universe/core';
import type { CommandDependencies } from './command-dependencies.js';
import { fallbackWorkerConfig } from './team-admission.js';
type PrepareAgentConfig = (
  config: RunConfig,
  role: 'main' | 'worker' | 'planner',
  id: AgentSessionId,
) => RunConfig;
type PrepareWorkerConfig = (
  runId: RunId,
  parent: RunConfig,
  team: TeamConfig,
  id: AgentSessionId,
  member: TeamMemberConfig,
) => Promise<RunConfig>;
export function createCommandHandler(d: CommandDependencies) {
  return {
    async handle(
      commandId: CommandId,
      command: RuntimeCommand,
      identity?: { version: 2; hash: string },
      prepareAgentConfig?: PrepareAgentConfig,
      actor: EventMetadata['actor'] = { kind: 'user', id: 'local' },
      prepareWorkerConfig?: PrepareWorkerConfig,
    ): Promise<JsonValue> {
      if (command.type.endsWith('.query'))
        return query(
          (await (d.reader.admission ? d.reader.admission(command) : d.reader.snapshot())).state,
          command,
        );
      if (!['workspace.create', 'session.create', 'run.submit'].includes(command.type))
        throw new RuntimeError('UNSUPPORTED', `M1 does not execute ${command.type}`);
      const commandHash = identity?.hash ?? d.hash(command);
      const previous = await d.receipt(commandId, commandHash);
      if (previous) return result(previous);
      const { state } = await (d.reader.admission ? d.reader.admission(command) : d.reader.snapshot());
      const events = await decide(
        state,
        command,
        d,
        identity?.version,
        prepareAgentConfig,
        prepareWorkerConfig,
      );
      const streams = streamsRequiredForCommit(events);
      const receipt = await d.commit.commit({
        commandId,
        commandHash,
        correlationId: commandId,
        actor,
        expected: [...streams.entries()].map(([key, stream]) => ({
          stream,
          lastSeq: state.streams[key] ?? 0,
        })),
        events,
        hostEpoch: d.epoch,
      });
      return result(receipt);
    },
  };
}
async function decide(
  s: AdmissionState,
  c: RuntimeCommand,
  d: CommandDependencies,
  identityVersion?: 2,
  prepareAgentConfig?: PrepareAgentConfig,
  prepareWorkerConfig?: PrepareWorkerConfig,
): Promise<EventIntent[]> {
  const occurredAt = d.now();
  const event = <T extends EventType>(type: T, scope: ScopeFor<T>, payload: EventDataMap[T]): EventIntent =>
    ({
      id: d.id() as EventId,
      type,
      eventVersion: 1,
      scope,
      payload,
      occurredAt,
      causationId: null,
    }) as EventIntent;
  switch (c.type) {
    case 'workspace.create': {
      if (!sameWorkspaceRootUri(c.rootUri, d.rootUri) || Object.keys(s.workspaces).length)
        throw new RuntimeError('INVALID_TRANSITION', 'workspace already exists or root differs');
      const workspaceId = d.id() as WorkspaceId;
      return [
        event(
          'workspace.created',
          { kind: 'workspace', workspaceId },
          { workspace: { id: workspaceId, rootUri: c.rootUri, status: 'open', createdAt: occurredAt } },
        ),
      ];
    }
    case 'session.create': {
      const w = s.workspaces[c.workspaceId];
      if (!w || w.status !== 'open') throw new RuntimeError('NOT_FOUND', 'Workspace not open');
      const workspaceId = c.workspaceId;
      const agentId = d.id() as AgentId;
      const sessionId = d.id() as SessionId;
      const agentSessionId = d.id() as AgentSessionId;
      return [
        event(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: agentId,
              workspaceId,
              role: 'main',
              defaultScope: 'session',
              modeRef: 'm1',
              createdAt: occurredAt,
            },
          },
        ),
        event(
          'session.created',
          { kind: 'session', workspaceId, sessionId },
          { session: { id: sessionId, workspaceId, title: c.title, status: 'open', createdAt: occurredAt } },
        ),
        event(
          'agent_session.created',
          { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
          {
            agentSession: {
              id: agentSessionId,
              workspaceId,
              agentId,
              owner: { scope: 'session', sessionId },
              status: 'open',
              createdAt: occurredAt,
            },
          },
        ),
        event(
          'session.agent.bound',
          { kind: 'session', workspaceId, sessionId },
          { binding: { sessionId, agentId, agentSessionId, role: 'main' } },
        ),
      ];
    }
    case 'run.submit': {
      const input = c.input;
      const team = input.config.team;
      const planner = input.config.planner;
      if (team !== undefined && planner !== undefined)
        throw new RuntimeError('INVALID_CONFIG', 'team and planner cannot both be set');
      if (team !== undefined) validateTeamConfig(team);
      if (planner !== undefined) {
        validatePlannerConfig(planner);
        if (!input.plannerConfig)
          throw new RuntimeError('INVALID_CONFIG', 'plannerConfig is required when planner is set');
      }
      const session = s.sessions[input.sessionId];
      if (!session || session.workspaceId !== input.workspaceId || session.status !== 'open')
        throw new RuntimeError('NOT_FOUND', 'Session not open');
      const binding = Object.values(s.bindings).find(
        (b) => b.sessionId === input.sessionId && b.role === 'main',
      );
      if (!binding) throw new RuntimeError('INVALID_TRANSITION', 'Session has no main Agent');
      const { agentId, agentSessionId } = binding;
      const mainConfig = prepareAgentConfig?.(input.config, 'main', agentSessionId) ?? input.config;
      const runId = d.id() as RunId;
      const turnId = d.id() as TurnId;
      const messageId = d.id() as MessageId;
      const { workspaceId, sessionId } = input;
      const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
      const agentScope = {
        kind: 'agent_session' as const,
        workspaceId,
        sessionId,
        runId,
        agentId,
        agentSessionId,
      };
      const nextOrdinal =
        Object.values(s.turns)
          .filter((t) => t.agentSessionId === agentSessionId)
          .reduce((max, t) => Math.max(max, t.ordinal), 0) + 1;
      const runEvents = [
        event('run.created', runScope, {
          runId,
          inputMessageId: messageId,
          workingDirectoryUri: input.workingDirectoryUri ?? d.rootUri,
          ...(identityVersion ? { submissionIdentityVersion: identityVersion } : {}),
        }),
        event('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId,
            agentSessionId,
            role: 'main',
            config: mainConfig,
            ...(team ? { teamMemberId: teamRootId } : {}),
          },
        }),
      ];
      const workerEvents: EventIntent[] = [];
      if (team) {
        for (const member of team.members) {
          const agentId = d.id() as AgentId;
          const agentSessionId = d.id() as AgentSessionId;
          const workerConfig = prepareWorkerConfig
            ? await prepareWorkerConfig(runId, mainConfig, team, agentSessionId, member)
            : (() => {
                const config = prepareAgentConfig?.(input.config, 'worker', agentSessionId) ?? input.config;
                return member.providerId !== undefined || member.modelId !== undefined || member.limits
                  ? fallbackWorkerConfig(config, member)
                  : config;
              })();
          workerEvents.push(
            event(
              'agent.created',
              { kind: 'workspace', workspaceId },
              {
                agent: {
                  id: agentId,
                  workspaceId,
                  role: 'worker',
                  defaultScope: 'run',
                  modeRef: workerConfig.modeRef,
                  createdAt: occurredAt,
                },
              },
            ),
            event(
              'agent_session.created',
              { ...agentScope, agentId, agentSessionId },
              {
                agentSession: {
                  id: agentSessionId,
                  workspaceId,
                  agentId,
                  owner: { scope: 'run', sessionId, runId },
                  status: 'open',
                  createdAt: occurredAt,
                },
              },
            ),
            event('run.agent.attached', runScope, {
              membership: {
                runId,
                agentId,
                agentSessionId,
                role: 'worker',
                config: workerConfig,
                teamMemberId: member.id,
              },
            }),
          );
        }
      }
      return [
        ...runEvents,
        ...workerEvents,
        ...(planner && input.plannerConfig
          ? (() => {
              const plannerAgentId = d.id() as AgentId;
              const plannerAgentSessionId = d.id() as AgentSessionId;
              const plannerConfig =
                prepareAgentConfig?.(input.plannerConfig, 'planner', plannerAgentSessionId) ??
                input.plannerConfig;
              return [
                event(
                  'agent.created',
                  { kind: 'workspace', workspaceId },
                  {
                    agent: {
                      id: plannerAgentId,
                      workspaceId,
                      role: 'specialist',
                      defaultScope: 'run',
                      modeRef: plannerConfig.modeRef,
                      createdAt: occurredAt,
                    },
                  },
                ),
                event(
                  'agent_session.created',
                  { ...agentScope, agentId: plannerAgentId, agentSessionId: plannerAgentSessionId },
                  {
                    agentSession: {
                      id: plannerAgentSessionId,
                      workspaceId,
                      agentId: plannerAgentId,
                      owner: { scope: 'run', sessionId, runId },
                      status: 'open',
                      createdAt: occurredAt,
                    },
                  },
                ),
                event('run.agent.attached', runScope, {
                  membership: {
                    runId,
                    agentId: plannerAgentId,
                    agentSessionId: plannerAgentSessionId,
                    role: 'worker',
                    config: plannerConfig,
                  },
                }),
              ];
            })()
          : []),
        event('turn.queued', agentScope, { turnId, ordinal: nextOrdinal, inputMessageId: messageId }),
        event('message.user.added', agentScope, {
          message: { id: messageId, agentSessionId, runId, turnId, role: 'user', content: input.content },
        }),
      ];
    }
    default:
      throw new RuntimeError('UNSUPPORTED', 'command is not implemented');
  }
}
function result(receipt: CommitReceipt): JsonValue {
  const run = receipt.events.find((e) => e.type === 'run.created');
  const turn = receipt.events.find((e) => e.type === 'turn.queued');
  const session = receipt.events.find((e) => e.type === 'session.created');
  const workspace = receipt.events.find((e) => e.type === 'workspace.created');
  return {
    ...(workspace ? { workspaceId: workspace.payload.workspace.id } : {}),
    ...(session ? { sessionId: session.payload.session.id } : {}),
    ...(run ? { runId: run.payload.runId } : {}),
    ...(turn ? { turnId: turn.payload.turnId } : {}),
    cursor: receipt.lastPosition,
  };
}
function query(s: AdmissionState, c: RuntimeCommand): JsonValue {
  let value: unknown;
  switch (c.type) {
    case 'workspace.query':
      value = Object.values(s.workspaces);
      break;
    case 'session.query':
      value = s.sessions[c.sessionId];
      break;
    case 'run.query':
      value = s.runStates[c.runId];
      break;
    case 'surface.query': {
      const surface = s.surfaces[c.agentSessionId];
      value = surface
        ? ({
            agentSessionId: surface.agentSessionId,
            items: surface.items,
            groups: surface.groups,
            lastStreamSeq: surface.lastStreamSeq,
            throughPosition: surface.throughPosition,
          } satisfies SurfaceQuerySnapshot)
        : undefined;
      break;
    }
    default:
      throw new RuntimeError('UNSUPPORTED', 'query is not implemented');
  }
  if (value === undefined) throw new RuntimeError('NOT_FOUND', 'entity not found');
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
