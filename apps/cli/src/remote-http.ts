import { maxReplyBodyBytes } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';
import type { HostTransport } from './client.js';
import { decodeRemoteCommand, remoteOrigin } from './remote-policy.js';

export interface Member {
  memberId: string;
  name: string;
  role: 'observer' | 'collaborator' | 'lead';
}
export interface GatewayInfo {
  serviceVersion: string;
  hostVersion: string;
  member: Member;
  workspace: { workspaceId: string; name: string; mode: string };
  capabilities: string[];
}

export async function remoteRequest(
  origin: string,
  route: string,
  token: string,
  body?: string,
  timeout = 30000,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = timeout > 0 ? AbortSignal.timeout(timeout) : undefined;
  const stop = signal && deadline ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);
  try {
    const response = await fetch(remoteOrigin(origin) + route, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + token,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body === undefined ? {} : { body }),
      ...(stop ? { signal: stop } : {}),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      switch (response.status) {
        case 401:
          throw new CliError('DEVICE_UNAUTHORIZED');
        case 403:
          throw new CliError('REMOTE_FORBIDDEN');
        case 429:
          throw new CliError('HOST_BUSY', undefined, true);
        case 502:
        case 503:
          throw new CliError('HOST_UNAVAILABLE', undefined, true);
        default:
          throw new CliError('INVALID_REPLY');
      }
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxReplyBodyBytes) throw new CliError('INVALID_REPLY');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof CliError) throw error;
    throw new CliError(deadline?.aborted ? 'HOST_TIMEOUT' : 'HOST_DISCONNECTED', undefined, true);
  }
}

export class RemoteHostTransport implements HostTransport {
  readonly origin: string;
  readonly #token: string;
  constructor(origin: string, token: string) {
    this.origin = remoteOrigin(origin);
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new CliError('INVALID_CREDENTIAL');
    this.#token = token;
  }
  async info(): Promise<GatewayInfo> {
    const info = JSON.parse(await remoteRequest(this.origin, '/v1/info', this.#token)) as GatewayInfo;
    if (
      typeof info?.workspace?.workspaceId !== 'string' ||
      !info.workspace.workspaceId ||
      typeof info.workspace.name !== 'string' ||
      typeof info.member?.name !== 'string' ||
      typeof info.member.memberId !== 'string' ||
      !['lead', 'collaborator', 'observer'].includes(info.member.role) ||
      typeof info.hostVersion !== 'string' ||
      typeof info.serviceVersion !== 'string' ||
      typeof info.workspace.mode !== 'string' ||
      !Array.isArray(info.capabilities) ||
      !info.capabilities.every((item) => typeof item === 'string')
    )
      throw new CliError('INVALID_REPLY');
    return info;
  }
  exchange(request: Parameters<HostTransport['exchange']>[0], timeout: number, signal?: AbortSignal) {
    const body = JSON.stringify(request);
    decodeRemoteCommand(body);
    return remoteRequest(this.origin, '/v1/commands', this.#token, body, timeout, signal);
  }
}
