import { isIP } from 'node:net';
import { CliError } from './cli-diagnostics.js';
import {
  decodeCommandInput,
  gatewayRoleAllows,
  gatewayWriteTypes,
  hasApprovalIdentity,
} from '@saturn-universe/protocol';
import type { HostCommandInput } from '@saturn-universe/protocol';

// Freeze the public v1 fields independently of changes to the local IPC schema.
const fields = {
  'run.submit': ['input'],
  'agent.message': ['runId', 'agentSessionId', 'content'],
  'agent.followup': ['runId', 'agentSessionId', 'content'],
  'run.steer': ['runId', 'agentSessionId', 'memberId', 'content'],
  'board.action': ['runId', 'grant', 'action'],
  'run.cancel': ['runId', 'reason'],
  'run.resume': ['runId'],
  'tool.approval.resolve': ['decision', 'resume'],
  'operator.respond': ['runId', 'requestId', 'response'],
  'session.create': ['workspaceId', 'title'],
  'session.btw': ['sessionId', 'agentSessionId', 'question'],
  'workspace.query': [],
  'host.status': [],
  'session.list': ['workspaceId', 'limit', 'offset'],
  'session.query': ['sessionId'],
  'session.history': ['sessionId', 'agentSessionId', 'before', 'through', 'limit'],
  'session.history.message': ['sessionId', 'agentSessionId', 'position', 'offset'],
  'session.usage': ['sessionId'],
  'run.query': ['runId'],
  'run.progress': ['runId', 'after', 'limit', 'interactive'],
  'run.timeline': ['runId', 'after'],
  'team.query': ['runId'],
  'team.inbox': ['runId', 'memberId'],
  'surface.query': ['agentSessionId'],
  'context.query': ['runId'],
} satisfies Partial<Record<HostCommandInput['type'], readonly string[]>>;

export class GatewayError extends CliError {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code);
  }
}

export const remoteWrites = new Set<HostCommandInput['type']>(gatewayWriteTypes);
export function decodeRemoteCommand(body: string, role?: 'observer' | 'collaborator' | 'lead') {
  let envelope: ReturnType<typeof decodeCommandInput>;
  try {
    const value = JSON.parse(body);
    if (value?.command?.type === 'run.submit') {
      const { type, sessionId, content, ...other } = value.command;
      if (Object.keys(other).length || typeof content !== 'string' || !content.trim()) throw new Error();
      // The authenticated gateway substitutes its published workspace before IPC.
      value.command = {
        type,
        input: { workspaceId: 'published', sessionId, content: [{ type: 'text', text: content }] },
      };
    }
    envelope = decodeCommandInput(JSON.stringify(value));
  } catch {
    throw new GatewayError(400, 'INVALID_COMMAND');
  }
  const type = envelope.command.type;
  if (!Object.hasOwn(fields, type)) throw new GatewayError(403, 'REMOTE_READ_ONLY');
  if (role && !gatewayRoleAllows(type, role)) throw new GatewayError(403, 'REMOTE_FORBIDDEN');
  const allowed: readonly string[] = fields[type as keyof typeof fields];
  if (
    hasApprovalIdentity(envelope.command) ||
    Object.keys(envelope.command).some((key) => key !== 'type' && !allowed.includes(key))
  )
    throw new GatewayError(400, 'INVALID_COMMAND');
  return envelope;
}

export function isLoopback(hostname: string) {
  if (/^localhost\.?$/i.test(hostname)) return true;
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) === 4) return host.startsWith('127.');
  if (isIP(host) !== 6) return false;
  const canonical = new URL('http://[' + host + ']/').hostname;
  return canonical === '[::1]' || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/i.test(canonical);
}

export function remoteOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new GatewayError(400, 'INVALID_REMOTE_URL');
  }
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)))
  )
    throw new GatewayError(400, 'INVALID_REMOTE_URL');
  return url.origin;
}
