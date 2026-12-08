import type {
  Agent,
  AgentSession,
  Session,
  Workspace,
  Run,
  RunAgent,
  SessionAgentBinding,
  Turn,
  Step,
  RunState,
  PersistedModelRequest,
  ModelResponse,
  ModelError,
  ToolExecution,
  ToolApprovalRequest,
  ToolApprovalDecision,
  ToolResult,
  ToolError,
  ReconciliationDecision,
  EventPosition,
  Usage,
  TeamState,
  SearchTreeState,
} from '@saturn-universe/core';
import type { SurfaceState } from './surface.js';

export interface ModelFact {
  request: PersistedModelRequest;
  stepId: string;
  requestedEventId: string;
  respondedEventId?: string;
  response?: ModelResponse;
  assistantMessageId?: string;
  status: 'requested' | 'responded' | 'failed';
  failure?: ModelError;
  chargedUsage?: Usage;
  legacyEstimatedUsage?: Usage;
  unknownUsagePolicy?: 'none' | 'once_per_group';
  retryAt?: string;
}
export const coreProjectionName = 'core';
export const coreProjectionVersion = 12;
export interface ExecutionFact extends ToolExecution {
  readonly policyVersion: string;
}
export interface ProjectionIndexes {
  readonly stepOrdinalByTurn: Record<string, number>;
  readonly turnOrdinalByAgentSession: Record<string, number>;
  readonly activeModelByAgentSession: Record<string, string>;
  readonly pendingCallIdsByTurn: Record<string, readonly string[]>;
  readonly pendingCallIdsByAgentSession: Record<string, readonly string[]>;
  readonly pendingCallIdsByRun: Record<string, readonly string[]>;
  readonly agentSessionIdsByOwner: Record<string, readonly string[]>;
  readonly agentSessionIdsByWorkspace: Record<string, readonly string[]>;
  readonly membershipIdsByRun: Record<string, readonly string[]>;
  readonly runIdsByWorkspace: Record<string, readonly string[]>;
  readonly runIdsBySession: Record<string, readonly string[]>;
  readonly turnIdsByAgentSession: Record<string, readonly string[]>;
  readonly stepIdsByTurn: Record<string, readonly string[]>;
  readonly callIdsByWorkspace: Record<string, readonly string[]>;
  readonly callIdsByRun: Record<string, readonly string[]>;
  readonly callIdsByAgentSession: Record<string, readonly string[]>;
  readonly callIdsByTurn: Record<string, readonly string[]>;
  readonly modelRequestIdsByAgentSession: Record<string, readonly string[]>;
  readonly modelRequestIdsByCallGroup: Record<string, readonly string[]>;
  readonly modelRequestIdsByTurn: Record<string, readonly string[]>;
  readonly mainBindingBySession: Record<string, string>;
  readonly mainMembershipByRun: Record<string, string>;
  readonly activeTurnByAgentSession: Record<string, string>;
  readonly callIdByAttempt: Record<string, string>;
}
export interface ProjectionState {
  through: EventPosition;
  streams: Record<string, number>;
  streamPositions: Record<string, EventPosition>;
  workspaces: Record<string, Workspace>;
  sessions: Record<string, Session>;
  agents: Record<string, Agent>;
  agentSessions: Record<string, AgentSession>;
  bindings: Record<string, SessionAgentBinding>;
  runs: Record<string, Run>;
  memberships: Record<string, RunAgent>;
  occupancy: Record<string, string>;
  turns: Record<string, Turn>;
  steps: Record<string, Step>;
  runStates: Record<string, RunState>;
  teams: Record<string, TeamState>;
  searches: Record<string, readonly SearchTreeState[]>;
  surfaces: Record<string, SurfaceState>;
  models: Record<string, ModelFact>;
  calls: Record<string, ExecutionFact>;
  approvals: Record<
    string,
    {
      request: ToolApprovalRequest;
      decision?: ToolApprovalDecision;
    }
  >;
  attempts: Record<
    string,
    {
      status: string;
      observation?: unknown;
      retryAt?: string;
      result?: ToolResult;
      error?: ToolError;
      effect?: string;
      reconciliation?: ReconciliationDecision;
    }
  >;
  terminal: Record<string, unknown>;
  indexes: ProjectionIndexes;
}
export function emptyIndexes(): ProjectionIndexes {
  return {
    stepOrdinalByTurn: {},
    turnOrdinalByAgentSession: {},
    activeModelByAgentSession: {},
    pendingCallIdsByTurn: {},
    pendingCallIdsByAgentSession: {},
    pendingCallIdsByRun: {},
    agentSessionIdsByOwner: {},
    agentSessionIdsByWorkspace: {},
    membershipIdsByRun: {},
    runIdsByWorkspace: {},
    runIdsBySession: {},
    turnIdsByAgentSession: {},
    stepIdsByTurn: {},
    callIdsByWorkspace: {},
    callIdsByRun: {},
    callIdsByAgentSession: {},
    callIdsByTurn: {},
    modelRequestIdsByAgentSession: {},
    modelRequestIdsByCallGroup: {},
    modelRequestIdsByTurn: {},
    mainBindingBySession: {},
    mainMembershipByRun: {},
    activeTurnByAgentSession: {},
    callIdByAttempt: {},
  };
}
type ProjectionCollections = Omit<ProjectionState, 'through' | 'indexes'>;
export type ProjectionCollection = keyof ProjectionCollections;

function emptyProjectionCollections(): ProjectionCollections {
  return {
    streams: {},
    streamPositions: {},
    workspaces: {},
    sessions: {},
    agents: {},
    agentSessions: {},
    bindings: {},
    runs: {},
    memberships: {},
    occupancy: {},
    turns: {},
    steps: {},
    runStates: {},
    teams: {},
    searches: {},
    surfaces: {},
    models: {},
    calls: {},
    approvals: {},
    attempts: {},
    terminal: {},
  };
}

export const projectionCollections = Object.freeze(
  Object.keys(emptyProjectionCollections()) as ProjectionCollection[],
);

export function initialProjection(): ProjectionState {
  return {
    through: '0' as EventPosition,
    ...emptyProjectionCollections(),
    indexes: emptyIndexes(),
  };
}
