import type {
  HostCommandResults,
  RunProgressPage,
  RunQueryResult,
  TeamQueryResult,
} from '@saturn-universe/protocol';
import type { GatewayStatus } from '@saturn-universe/web-gateway';
import type { CliDiagnostic } from './cli-diagnostics.js';
import type { RenderProgressEvent } from './renderer.js';

export interface CliResult
  extends Partial<RunQueryResult>,
    Pick<
      RunProgressPage,
      | 'completionGuardReason'
      | 'completionWarning'
      | 'draft'
      | 'liveAgents'
      | 'telemetry'
      | 'pendingApprovals'
    >,
    Partial<Pick<TeamQueryResult, 'sessionId' | 'concurrency' | 'members' | 'tasks' | 'inbox' | 'plan'>>,
    Partial<Pick<HostCommandResults['surface.compact'], 'compactionId' | 'replacedCount'>> {
  help?: string;
  workspaceId?: string;
  compacted?: false;
  cursor?: string;
  events?: readonly RenderProgressEvent[];
  epoch?: HostCommandResults['host.status']['epoch'];
  stopping?: HostCommandResults['host.shutdown']['stopping'];
  host?: { status: 'stopped' };
  webGateway?: GatewayStatus;
  webOrgInit?: { username: string; password: string };
  webLogin?: { url: string; pid: number; logPath: string; reused: boolean };
  webShutdown?: { stopped: boolean; alreadyStopped: boolean };
  [key: string]: unknown;
}

export type CliOutput =
  | { ok: true; commandId?: string; type?: string; result: CliResult }
  | { ok: false; type?: string; cursor?: string; error: CliDiagnostic };
