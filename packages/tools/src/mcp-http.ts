import {
  McpError,
  decodeMessage,
  encode,
  isImageToolResult,
  maxImageResultMessageBytes,
  maxMessageBytes,
  modernVersion,
  object,
  requestMessage,
  responseResult,
  serverReply,
} from './mcp-wire.js';
import type { McpTransport, RpcMessage } from './mcp-wire.js';

// Only include recognized schemes and machine-readable codes. Challenge parameters
// and server-provided messages can contain credentials or arbitrary text.
const authSchemes = ['Bearer', 'Basic', 'Digest', 'Negotiate', 'DPoP', 'Mutual', 'AWS4-HMAC-SHA256'];
const httpErrorCodes = new Set([
  'invalid_request',
  'invalid_token',
  'expired_token',
  'missing_token',
  'insufficient_scope',
  'invalid_client',
  'access_denied',
  'unauthorized',
  'forbidden',
  'invalid_grant',
  'server_error',
  'temporarily_unavailable',
  'invalid_session',
  'expired_session',
  'session_expired',
  'session_not_found',
]);
const sessionErrors = new Set(['invalid_session', 'expired_session', 'session_expired', 'session_not_found']);

async function httpFailure(response: Response, stage: string): Promise<McpError> {
  const status = response.status;
  const auth = status === 401 || status === 403;
  const challenge = response.headers.get('www-authenticate')?.trim().split(/\s|,/, 1)[0];
  const scheme = authSchemes.find((item) => item.toLowerCase() === challenge?.toLowerCase());
  let payload: unknown;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json') {
        const timeout = AbortSignal.timeout(500);
        const cancel = () => void reader.cancel().catch(() => {});
        timeout.addEventListener('abort', cancel, { once: true });
        try {
          let text = '';
          let size = 0;
          const decoder = new TextDecoder('utf-8', { fatal: true });
          for (;;) {
            const { done, value } = await reader.read();
            size += value?.length ?? 0;
            if (size > 4096 || timeout.aborted) break;
            text += decoder.decode(value, { stream: !done });
            if (done) {
              payload = JSON.parse(text);
              break;
            }
          }
        } finally {
          timeout.removeEventListener('abort', cancel);
        }
      }
    } catch {
      // Preserve the HTTP failure if the optional diagnostic cannot be read.
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const field = object(payload) ? payload.error : undefined;
  const name = object(field) ? field.code : field;
  const code = typeof name === 'string' && httpErrorCodes.has(name) ? name : undefined;
  const rpcCode =
    !auth && object(payload) && payload.jsonrpc === '2.0' && object(field) && Number.isSafeInteger(field.code)
      ? (field.code as number)
      : undefined;
  const summary = [stage, `HTTP ${status}`, scheme, code].filter(Boolean).join(' · ');
  return new McpError(summary, rpcCode, status, stage, scheme, code);
}

export function httpTransport(
  address: string,
  customHeaders?: Readonly<Record<string, string>>,
  imageResults = false,
): McpTransport {
  const url = new URL(address);
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname === 'localhost' ||
          url.hostname === '[::1]' ||
          (/^127\./.test(url.hostname) && /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname))))
    )
  )
    throw new McpError('MCP endpoint requires HTTPS or loopback HTTP');
  const lifetime = new AbortController();
  let session: string | undefined;
  let nextId = 0;
  let pending = 0;
  let closePromise: Promise<void> | undefined;

  const sanitizedHeaders: Record<string, string> = {};
  if (customHeaders) {
    for (const [key, value] of Object.entries(customHeaders)) {
      if (/^[A-Za-z0-9-]+$/.test(key) && typeof value === 'string' && !/[\r\n\0]/.test(value)) {
        sanitizedHeaders[key] = value;
      }
    }
  }

  function headers(message?: RpcMessage): Record<string, string> {
    const result: Record<string, string> = {
      ...sanitizedHeaders,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    if (session) result['Mcp-Session-Id'] = session;
    if (message?.method !== 'initialize') result['Mcp-Protocol-Version'] = transport.version;
    if (transport.version === modernVersion && typeof message?.method === 'string') {
      result['Mcp-Method'] = message.method;
      if (
        message.method === 'tools/call' &&
        object(message.params) &&
        typeof message.params.name === 'string'
      )
        result['Mcp-Name'] = headerValue(message.params.name);
    }
    return result;
  }
  async function post(message: RpcMessage, signal: AbortSignal, extra?: Record<string, string>) {
    return fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers(message), ...extra },
      body: encode(message),
      signal: AbortSignal.any([signal, lifetime.signal]),
    });
  }
  async function sendOneWay(message: RpcMessage, signal: AbortSignal) {
    const response = await post(message, signal);
    const stage = String(message.method);
    if (!response.ok) throw await httpFailure(response, stage);
    await response.body?.cancel();
    if (response.status !== 202)
      throw new McpError('MCP notification refused', undefined, response.status, stage);
  }
  const transport: McpTransport = {
    version: modernVersion,
    changed: false,
    async request(method, params, signal, extra) {
      signal.throwIfAborted();
      if (pending >= 32) throw new McpError('Too many pending MCP requests');
      pending++;
      const id = ++nextId;
      const abort = () => {
        if (transport.version !== modernVersion && method !== 'initialize' && !lifetime.signal.aborted)
          void transport
            .notify('notifications/cancelled', { requestId: id }, AbortSignal.timeout(1000))
            .catch(() => {});
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        let response: Response;
        try {
          response = await post(requestMessage(transport.version, id, method, params), signal, extra);
        } catch (error) {
          if (error instanceof TypeError && !signal.aborted && !lifetime.signal.aborted)
            transport.changed = true;
          throw error;
        }
        if (!response.ok) {
          const failure = await httpFailure(response, method);
          const expired =
            session &&
            (response.status === 404 ||
              response.status === 410 ||
              (response.status === 400 && !!failure.errorCode && sessionErrors.has(failure.errorCode)));
          if (expired || [408, 499, 500, 502, 503, 504].includes(response.status)) transport.changed = true;
          if (expired)
            throw new McpError(
              'MCP session expired',
              undefined,
              response.status,
              method,
              undefined,
              'session_expired',
            );
          throw failure;
        }
        const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (method === 'initialize') {
          const assigned = response.headers.get('mcp-session-id');
          if (assigned !== null && !/^[\x21-\x7e]{1,512}$/.test(assigned)) {
            await response.body?.cancel();
            throw new McpError('Invalid MCP session id', undefined, response.status, method);
          }
          session = assigned ?? undefined;
        }
        if (!response.body || (media !== 'application/json' && media !== 'text/event-stream')) {
          await response.body?.cancel();
          throw new McpError('Unsupported MCP response', undefined, response.status, method);
        }
        const streamed = media === 'text/event-stream';
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let size = 0;
        let buffer = '';
        const receive = (reply: RpcMessage) => {
          if (size > maxMessageBytes && !isImageToolResult(reply))
            throw new McpError('Oversized MCP response');
          return responseResult(reply, id);
        };
        const receiveLimit =
          imageResults && method === 'tools/call' ? maxImageResultMessageBytes : maxMessageBytes;
        try {
          while (true) {
            const { done, value } = await reader.read().catch((error: unknown) => {
              if (signal.aborted || lifetime.signal.aborted) throw error;
              transport.changed = true;
              throw new McpError('MCP server disconnected');
            });
            size += value?.length ?? 0;
            if (size > receiveLimit) throw new McpError('Oversized MCP response');
            buffer += decoder.decode(value, { stream: !done });
            if (streamed) {
              for (let end; (end = /\r\n\r\n|\n\r\n|\r\n\n|\n\n|\r\r/.exec(buffer)); ) {
                const frame = buffer.slice(0, end.index);
                buffer = buffer.slice(end.index + end[0].length);
                const data = frame
                  .split(/\r\n|\n|\r/)
                  .filter((line) => line.startsWith('data:'))
                  .map((line) => line.slice(5).replace(/^ /, ''))
                  .join('\n');
                if (!data) continue;
                const reply = decodeMessage(data);
                if ('method' in reply) {
                  if (reply.method === 'notifications/tools/list_changed') transport.changed = true;
                  const answer = serverReply(reply);
                  if (answer && transport.version !== modernVersion) await sendOneWay(answer, signal);
                } else return receive(reply);
              }
            }
            if (done) break;
          }
          if (streamed) {
            transport.changed = true;
            throw new McpError('MCP stream ended before its result');
          }
          return receive(decodeMessage(buffer));
        } catch (error) {
          if (error instanceof McpError)
            throw new McpError(
              error.message,
              error.rpcCode,
              response.status,
              method,
              error.authScheme,
              error.errorCode,
              error.rpcErrorData,
              error.rpcErrorMessage,
            );
          if (error instanceof TypeError && !signal.aborted)
            throw new McpError('Invalid MCP HTTP response', undefined, response.status, method);
          throw error;
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      } finally {
        signal.removeEventListener('abort', abort);
        pending--;
      }
    },
    notify(method, params, signal) {
      return sendOneWay({ jsonrpc: '2.0', method, params }, signal);
    },
    close() {
      return (closePromise ??= (async () => {
        lifetime.abort();
        if (session) {
          try {
            const response = await fetch(url, {
              method: 'DELETE',
              headers: headers(),
              redirect: 'error',
              signal: AbortSignal.timeout(1000),
            });
            await response.body?.cancel();
          } catch {
            // The remote process may already have closed its session.
          }
        }
      })());
    },
  };
  return transport;
}

export function headerValue(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && value.trim() === value && !/^=\?base64\?.*\?=$/.test(value))
    return value;
  return '=?base64?' + Buffer.from(value).toString('base64') + '?=';
}
