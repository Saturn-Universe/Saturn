export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}
export async function request<T>(url: string, method = 'GET', value?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { 'X-Saturn-CSRF': '1', ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    if ((response.status === 401 || response.status === 403) && !url.startsWith('/api/auth/'))
      window.dispatchEvent(new Event('saturn-session'));
    throw new RequestError(response.status, data?.error?.code ?? data?.error ?? 'REQUEST_FAILED');
  }
  return data as T;
}
export async function rpc<T>(
  command: { type: string; [key: string]: unknown },
  options: {
    workspaceRoot?: string;
    providerId?: string;
    modeRef?: string;
  } = {},
) {
  const reply = await request<
    | { ok: true; result: T; warnings?: string[] }
    | {
        ok: false;
        error: { code: string; message: string };
      }
  >('/api/rpc', 'POST', { command, ...options });
  if (!reply.ok) throw new RequestError(200, reply.error.code, reply.error.message);
  return reply;
}

export type Role = 'org_admin' | 'member' | 'viewer';
export interface ProviderChoice {
  id: string;
  label: string;
  modelId: string;
}
export interface Identity {
  id: string;
  displayName: string;
  username: string;
  role: Role;
  mustChangePassword: boolean;
  allowedWorkspaces?: string[];
  allowedModes?: string[];
  allowCustomProvider?: boolean;
  providers?: ProviderChoice[];
}
export type Auth =
  | { mode: 'local'; authenticated: boolean; localWorkspaces?: boolean; workspaces?: string[] }
  | { mode: 'org'; authenticated: false }
  | { mode: 'org'; authenticated: true; member: Identity };

export interface Session {
  modeRef?: string;
  latestRunId?: string;
  latestRunStatus?: string;
  id: string;
  workspaceId: string;
  title: string;
  updatedAt: string;
  runCount: number;
}
export interface SessionDetails {
  workspaceId?: string;
  id: string;
  modeRef?: string;
  latestRun?: { id: string; status: string };
}
export interface HistoryMessage {
  requestId?: string;
  runId?: string;
  toolCallId?: string;
  id: string;
  position?: string;
  nextOffset?: number | undefined;
  role: 'user' | 'assistant' | 'tool' | 'thinking';
  text: string;
  toolName?: string;
  toolArguments?: string;
  toolOutput?: string;
  toolStatus?: string;
}
export interface WorkspaceView {
  id: string;
  label: string;
  component:
    | 'conversation'
    | 'activity'
    | 'overview'
    | 'competitions'
    | 'knowledge'
    | 'skills'
    | 'mcp'
    | 'queue'
    | 'files'
    | 'usage';
}
export interface Mode {
  webWorkspace?: {
    version: 1;
    views: WorkspaceView[];
    settings?: { defaultView?: string; compact?: boolean };
  };
  ref: string;
  displayName: string;
}
export interface HostInfo {
  modeTuning?: Record<
    string,
    { group: string; key: string; value: number | string | boolean; max?: number }[]
  >;
  providerReload?: { generation: number; state: 'applied' | 'failed' };
  skills?: string[];
  discoveredSkills?: { name: string; ref?: string; description: string; scope: string }[];
  mcpServers?: { id: string; discovery: string; toolCount: number; transport?: string; scope?: string }[];
  activeMode?: Mode;
  availableModes?: Mode[];
  modelId?: string;
  selectedProfile?: string;
  reasoningEfforts?: string[];
  images?: boolean;
  profiles?: {
    images?: boolean;
    reasoningEfforts?: string[];
    name: string;
    modelId: string;
    ready?: boolean;
  }[];
}
export interface Metrics {
  contextWindow?: number;
  windowInputTokens?: number;
  lastInputTokens?: number;
  lastOutputTokens?: number;
  lastCachedInputTokens?: number;
  outputTokensPerSec?: number;
}
export interface Assignment {
  memberId: string;
  task: string;
  status: string;
  turnId?: string;
}
export interface Agent extends Metrics {
  requestId?: string;
  reasoningSummary?: string;
  memberId?: string;
  phase?: string;
  currentTool?: string;
}
export interface Approval {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  resources?: string[];
  reason?: string;
  memberId?: string;
  operator?: {
    kind: 'text' | 'choice' | 'external';
    prompt: string;
    options?: { id: string; label: string }[];
  };
}
export interface Progress {
  status: string;
  cursor: string;
  hasMore: boolean;
  draft?: { text: string; requestId?: string; revision?: number };
  liveAgents?: Record<string, Agent>;
  telemetry?: Record<string, Metrics>;
  pendingApprovals?: Approval[];
}
export interface SocketEvent {
  type: string;
  subscriptionId: string;
  runId?: string;
  result?: unknown;
  code?: string;
}
export const working = (status: string | undefined) =>
  ['queued', 'running', 'paused', 'cancelling'].includes(status ?? '');

export function follow(
  subscriptions: () => Array<{
    subscriptionId: string;
    modeRef?: string;
    workspaceRoot?: string;
    runId?: string;
    after?: string;
  }>,
  status: (online: boolean) => void,
  update: (events: SocketEvent[]) => void,
  synchronize: () => void,
) {
  let stopped = false;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 500;
  function connect() {
    const url = new URL('/api/ws', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.onopen = () => {
      delay = 500;
      status(true);
      for (const input of subscriptions()) socket?.send(JSON.stringify({ type: 'subscribe', ...input }));
      synchronize();
    };
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { type: string; events?: SocketEvent[] };
        if (message.type === 'events' && Array.isArray(message.events)) update(message.events);
        if (message.type === 'gateway.shutting_down') status(false);
      } catch {
        // The next valid progress snapshot or reconnect repairs the view.
      }
    };
    socket.onclose = () => {
      if (stopped) return;
      status(false);
      synchronize();
      timer = setTimeout(connect, delay + Math.floor(Math.random() * 250));
      delay = Math.min(20_000, delay * 2);
    };
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (socket) {
      // The browser reports a diagnostic if close() interrupts the initial handshake.
      if (socket.readyState === WebSocket.CONNECTING) socket.onopen = () => socket?.close();
      else socket.close();
    }
  };
}

export async function modeSessions(
  root: string,
  modeRef: string | undefined,
  offset = 0,
  folder = 'active',
  search = '',
) {
  if (!modeRef) return [];
  const { result } = await rpc<Session[]>(
    { type: 'session.list', modeRef, folder, ...(search ? { search } : {}), offset, limit: 30 },
    root ? { workspaceRoot: root } : {},
  );
  return result;
}
