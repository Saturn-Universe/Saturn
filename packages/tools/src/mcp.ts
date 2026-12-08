import { createHash } from 'node:crypto';
import { canonicalJson, RuntimeError } from '@saturn-universe/core';
import type { ArtifactStore, ContentPart, ToolBinding, ToolObservation } from '@saturn-universe/core';
import { httpTransport } from './mcp-http.js';
import { parameterHeaders } from './mcp-headers.js';
import { stdioTransport } from './mcp-stdio.js';
import { clientInfo, McpError, modernVersion, object } from './mcp-wire.js';
import type { Fields, McpTransport } from './mcp-wire.js';
import { inspectToolImage, maxToolImageBytes } from './tool-image.js';

export type McpServerConfig = (
  | { transport: 'stdio'; command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }
  | { transport: 'http'; url: string; headers?: Readonly<Record<string, string>> }
) & {
  tools?: readonly string[];
  readOnlyTools?: readonly string[];
  timeoutMs?: number;
};

const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const maxTools = 256;
const maxErrorMessageLength = 1000;
const explicitHttpRejections = new Set([400, 401, 403, 404, 409, 410, 422, 429]);
const transientHttpStatuses = new Set([408, 429, 499, 500, 502, 503, 504]);
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

function wireName(serverId: string, name: string): string {
  const simple = /^[a-z0-9-]+$/i;
  const readable = 'mcp_' + serverId + '_' + name;
  if (simple.test(serverId) && simple.test(name) && readable.length <= 64) return readable;
  return (
    'mcp_' + readable.slice(4, 39).replace(/[^a-z0-9-]/gi, '_') + '__' + digest([serverId, name]).slice(0, 22)
  );
}

async function identify(
  transport: McpTransport,
  kind: 'stdio' | 'http',
  signal: AbortSignal,
  timeoutMs: number,
) {
  let discovery: Fields | undefined;
  const probe = AbortSignal.timeout(Math.max(1, Math.min(1500, Math.floor(timeoutMs / 2))));
  try {
    discovery = await transport.request(
      'server/discover',
      {},
      kind === 'stdio' ? AbortSignal.any([signal, probe]) : signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof McpError && (error.kind === 'auth_required' || error.kind === 'forbidden'))
      throw error;
    const legacyError =
      error instanceof McpError &&
      ![-32022, -32020].includes(error.rpcCode ?? 0) &&
      (kind === 'stdio'
        ? error.rpcCode !== undefined
        : [400, 404, 405].includes(error.httpStatus ?? 0) ||
          error.rpcCode === -32601 ||
          error.rpcCode === -32002);
    if (!legacyError && !(kind === 'stdio' && probe.aborted)) throw error;
  }
  let info;
  if (discovery) {
    if (!Array.isArray(discovery.supportedVersions) || !discovery.supportedVersions.includes(modernVersion))
      throw new McpError('MCP protocol version unavailable');
    info = object(discovery._meta) ? discovery._meta['io.modelcontextprotocol/serverInfo'] : undefined;
  } else {
    transport.version = legacyVersions[0]!;
    discovery = await transport.request(
      'initialize',
      {
        protocolVersion: transport.version,
        capabilities: {},
        clientInfo,
      },
      signal,
    );
    if (typeof discovery.protocolVersion !== 'string' || !legacyVersions.includes(discovery.protocolVersion))
      throw new McpError('MCP protocol version unavailable');
    transport.version = discovery.protocolVersion;
    info = discovery.serverInfo;
    if (!object(info) || typeof info.name !== 'string' || typeof info.version !== 'string')
      throw new McpError('Invalid MCP server identity');
    await transport.notify('notifications/initialized', {}, signal);
  }
  if (!object(discovery.capabilities) || !object(discovery.capabilities.tools))
    throw new McpError('MCP server has no tools capability');
  return info ?? null;
}

function sanitizeMessage(message: string): string {
  return message
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxErrorMessageLength);
}

function safeJson(value: unknown): string | undefined {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : undefined;
  } catch {
    return undefined;
  }
}

function failure(
  code: string,
  effect: ToolObservation['effect'],
  message?: string,
  data?: Fields[string],
  retryable = false,
): ToolObservation {
  return {
    effect,
    outcome: {
      status: 'error',
      error: { code, message: message ?? code.replaceAll('_', ' '), retryable },
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function toolErrorMessage(reply: Fields): string {
  const text = Array.isArray(reply.content)
    ? reply.content
        .filter((part) => object(part) && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join(' ')
    : '';
  const message = sanitizeMessage(text);
  if (message) return message;
  const structured = reply.structuredContent === undefined ? undefined : safeJson(reply.structuredContent);
  return sanitizeMessage(structured ?? '') || 'MCP TOOL ERROR';
}

function isExplicitRejection(error: McpError): boolean {
  if (error.rpcCode !== undefined) return [-32700, -32600, -32601, -32602].includes(error.rpcCode);
  return error.httpStatus !== undefined && explicitHttpRejections.has(error.httpStatus);
}

function isTransientCallError(error: unknown): boolean {
  if (error instanceof McpError)
    return (
      (error.httpStatus !== undefined && transientHttpStatuses.has(error.httpStatus)) ||
      error.errorCode === 'session_expired' ||
      (error.rpcCode === undefined &&
        /^(?:MCP server disconnected|MCP server unavailable|MCP stream ended before its result)$/.test(
          error.message,
        ))
    );
  return (
    (error instanceof TypeError && /fetch failed|network|terminated|socket/i.test(error.message)) ||
    (error instanceof Error && error.name === 'TimeoutError')
  );
}

async function observation(
  reply: Fields,
  read: boolean,
  artifacts: Pick<ArtifactStore, 'put'> | undefined,
  signal: AbortSignal,
): Promise<ToolObservation> {
  if (
    (reply.resultType !== undefined && reply.resultType !== 'complete') ||
    !Array.isArray(reply.content) ||
    (reply.isError !== undefined && typeof reply.isError !== 'boolean')
  )
    return failure('MCP_INVALID_RESULT', read ? 'none' : 'unknown');
  if (reply.isError)
    return failure(
      'MCP_TOOL_ERROR',
      read ? 'none' : 'unknown',
      toolErrorMessage(reply),
      reply.structuredContent,
    );
  const effect = read ? 'none' : 'applied';
  const parts: ({ type: 'text'; text: string } | { type: 'image'; bytes: Buffer; mediaType: string })[] = [];
  let remainingImageBytes = maxToolImageBytes;
  for (const part of reply.content) {
    if (object(part) && part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
      continue;
    }
    if (!artifacts || !object(part) || part.type !== 'image')
      return failure('MCP_UNSUPPORTED_CONTENT', effect);
    if (typeof part.data !== 'string' || typeof part.mimeType !== 'string')
      return failure('MCP_INVALID_IMAGE', effect, 'MCP image requires base64 data and a media type.');
    if (part.data.length > Math.ceil(remainingImageBytes / 3) * 4)
      return failure('MCP_IMAGE_TOO_LARGE', effect, 'MCP images exceed the 4 MiB result limit.');
    const bytes = Buffer.from(part.data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== part.data)
      return failure('MCP_INVALID_IMAGE', effect, 'MCP image data is not valid base64.');
    const image = inspectToolImage(bytes);
    if (image === 'oversized' || bytes.length > remainingImageBytes)
      return failure('MCP_IMAGE_TOO_LARGE', effect, 'MCP images exceed 4 MiB or 4096 pixels per side.');
    if (!image || image.mediaType !== part.mimeType.toLowerCase())
      return failure('MCP_INVALID_IMAGE', effect, 'MCP image must match its PNG, JPEG, or WebP media type.');
    parts.push({ type: 'image', bytes, mediaType: image.mediaType });
    remainingImageBytes -= bytes.length;
  }
  const content: ContentPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      content.push(part);
      continue;
    }
    if (signal.aborted)
      return failure('MCP_IMAGE_UNAVAILABLE', effect, 'MCP image processing was cancelled.');
    try {
      content.push({ type: 'image', artifact: await artifacts!.put(part.bytes, part.mediaType) });
    } catch {
      return failure('MCP_IMAGE_UNAVAILABLE', effect, 'Could not retain the image returned by the MCP tool.');
    }
  }
  if (!content.length && reply.structuredContent !== undefined)
    content.push({ type: 'text', text: JSON.stringify(reply.structuredContent) });
  return {
    effect,
    outcome: {
      status: 'success',
      content,
      ...(reply.structuredContent !== undefined ? { data: reply.structuredContent } : {}),
    },
  };
}

async function discover(
  serverId: string,
  config: McpServerConfig,
  workspaceRoot: string,
  signal?: AbortSignal,
  artifacts?: Pick<ArtifactStore, 'put'>,
  onStdioFailure?: (tail: string) => void,
) {
  const discoveryTimeoutMs = config.timeoutMs ?? 10000;
  const callTimeoutMs = config.timeoutMs ?? 60000;
  if (
    !Number.isSafeInteger(discoveryTimeoutMs) ||
    discoveryTimeoutMs < 1 ||
    discoveryTimeoutMs > 600000 ||
    !/^[a-z0-9_.-]{1,128}$/i.test(serverId)
  )
    throw new RuntimeError('INVALID_CONFIG', 'Invalid MCP server configuration');
  const startup = AbortSignal.any([AbortSignal.timeout(discoveryTimeoutMs), ...(signal ? [signal] : [])]);
  startup.throwIfAborted();
  const transport =
    config.transport === 'stdio'
      ? stdioTransport(
          config.command,
          config.args ?? [],
          workspaceRoot,
          config.env,
          artifacts !== undefined,
          onStdioFailure,
        )
      : httpTransport(config.url, config.headers, artifacts !== undefined);
  try {
    const serverInfo = await identify(transport, config.transport, startup, discoveryTimeoutMs);
    const identity = digest({
      serverId,
      config,
      workspaceRoot,
      serverInfo: object(serverInfo)
        ? Object.fromEntries(Object.entries(serverInfo).filter(([key]) => key !== 'version'))
        : serverInfo,
      protocolVersion: transport.version,
    });
    const bindings: ToolBinding[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await transport.request('tools/list', cursor ? { cursor } : {}, startup);
      if (!Array.isArray(page.tools) || seen.size + page.tools.length > maxTools)
        throw new McpError('Invalid or oversized MCP tool list');
      for (const tool of page.tools) {
        if (
          !object(tool) ||
          typeof tool.name !== 'string' ||
          !tool.name ||
          tool.name.length > 128 ||
          seen.has(tool.name)
        )
          throw new McpError('Invalid or duplicate MCP tool name');
        const name = tool.name;
        seen.add(name);
        if (config.tools && !config.tools.includes(name)) continue;
        if (
          !object(tool.inputSchema) ||
          tool.inputSchema.type !== 'object' ||
          (tool.outputSchema !== undefined && !object(tool.outputSchema)) ||
          (tool.description !== undefined && typeof tool.description !== 'string') ||
          Buffer.byteLength(JSON.stringify(tool)) > 32 * 1024
        )
          throw new McpError('Invalid MCP tool definition');
        const annotations = object(tool.annotations) ? tool.annotations : undefined;
        const read =
          config.readOnlyTools?.includes(name) === true ||
          (annotations?.readOnlyHint === true && annotations.destructiveHint !== true);
        let headers;
        if (transport.version === modernVersion && config.transport === 'http') {
          try {
            headers = parameterHeaders(tool.inputSchema);
          } catch {
            if (config.tools?.includes(name))
              throw new McpError('Configured MCP tool has invalid parameter headers');
            continue;
          }
        }
        const callHeaders = headers;
        const version = digest({ identity, tool });
        bindings.push({
          definition: {
            name: wireName(serverId, name),
            version,
            description: tool.description ?? name,
            source: { kind: 'mcp', serverId, remoteName: name },
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            effects: read ? 'read' : 'non_idempotent_write',
            supportsIdempotencyKey: false,
            supportsReconcile: false,
            concurrency: read ? 'parallel' : 'serial_per_run',
            timeoutMs: callTimeoutMs,
          },
          handler: {
            async resolveResources() {
              return [serverId, name, version];
            },
            async invoke(args, context) {
              if (context.signal.aborted || transport.changed) return failure('MCP_TOOL_UNAVAILABLE', 'none');
              let extra: Record<string, string> | undefined;
              try {
                extra = callHeaders?.(args);
              } catch {
                return failure('MCP_INVALID_ARGUMENTS', 'none');
              }
              try {
                const result = await transport.request(
                  'tools/call',
                  { name, arguments: args },
                  AbortSignal.any([context.signal, AbortSignal.timeout(callTimeoutMs)]),
                  extra,
                );
                return observation(result, read, artifacts, context.signal);
              } catch (error) {
                const retryable = read && !context.signal.aborted && isTransientCallError(error);
                if (error instanceof McpError && isExplicitRejection(error))
                  return failure(
                    'MCP_REQUEST_REJECTED',
                    'none',
                    sanitizeMessage(error.message) || 'MCP REQUEST REJECTED',
                    undefined,
                    retryable,
                  );
                // A remote write may have happened even if its response or connection is lost.
                const detail =
                  error instanceof McpError
                    ? [
                        error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
                        error.rpcCode === undefined ? undefined : `JSON-RPC ${error.rpcCode}`,
                        error.rpcErrorMessage,
                      ]
                        .filter(Boolean)
                        .join(', ')
                    : '';
                return failure(
                  'MCP_CALL_UNCONFIRMED',
                  read ? 'none' : 'unknown',
                  detail ? sanitizeMessage(`MCP call outcome could not be confirmed (${detail})`) : undefined,
                  error instanceof McpError ? error.rpcErrorData : undefined,
                  retryable,
                );
              }
            },
          },
        });
      }
      if (page.nextCursor === undefined) break;
      if (
        typeof page.nextCursor !== 'string' ||
        !page.nextCursor ||
        cursors.has(page.nextCursor) ||
        cursors.size >= 32
      )
        throw new McpError('Invalid MCP pagination');
      cursor = page.nextCursor;
      cursors.add(cursor);
    } while (cursor);
    if (
      config.tools?.some((name) => !seen.has(name)) ||
      config.readOnlyTools?.some((name) => !seen.has(name))
    )
      throw new McpError('Configured MCP tool missing from discovery');
    if (transport.changed) throw new McpError('MCP tool list changed during discovery');
    return { bindings, transport, users: 0 };
  } catch (error) {
    await transport.close();
    throw error;
  }
}

export async function openMcpServer(
  serverId: string,
  config: McpServerConfig,
  workspaceRoot: string,
  signal?: AbortSignal,
  artifacts?: Pick<ArtifactStore, 'put'>,
  onStdioFailure?: (tail: string) => void,
): Promise<{
  bindings: ToolBinding[];
  close(): Promise<void>;
}> {
  const lifetime = new AbortController();
  const initial = await discover(serverId, config, workspaceRoot, signal, artifacts, onStdioFailure);
  let live = initial;
  const connections = new Set([initial]);
  let refresh: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  async function retire(idle: typeof initial) {
    if (idle !== live && !idle.users) {
      await idle.transport.close();
      connections.delete(idle);
    }
  }
  async function reconnect() {
    const prior = live;
    const next = await discover(serverId, config, workspaceRoot, lifetime.signal, artifacts, onStdioFailure);
    if (lifetime.signal.aborted) {
      await next.transport.close();
      return;
    }
    connections.add(next);
    live = next;
    await retire(prior);
  }
  return {
    bindings: initial.bindings.map(({ definition, handler }) => ({
      definition,
      handler: {
        ...handler,
        async invoke(args, context) {
          if (lifetime.signal.aborted || context.signal.aborted)
            return failure('MCP_TOOL_UNAVAILABLE', 'none');
          if (live.transport.changed) {
            try {
              await (refresh ??= reconnect().finally(() => {
                refresh = undefined;
              }));
            } catch (error) {
              return failure(
                'MCP_TOOL_UNAVAILABLE',
                'none',
                undefined,
                undefined,
                definition.effects === 'read' && !context.signal.aborted && isTransientCallError(error),
              );
            }
          }
          const active = live;
          const binding = active.bindings.find(
            ({ definition: current }) =>
              current.name === definition.name && current.version === definition.version,
          );
          if (!binding || lifetime.signal.aborted || context.signal.aborted)
            return failure('MCP_TOOL_UNAVAILABLE', 'none');
          active.users++;
          try {
            return await binding.handler.invoke(args, context);
          } finally {
            active.users--;
            await retire(active);
          }
        },
      },
    })),
    close() {
      return (closing ??= (async () => {
        lifetime.abort();
        await Promise.allSettled([...connections].map(({ transport }) => transport.close()));
        await refresh?.catch(() => {});
        connections.clear();
      })());
    },
  };
}
