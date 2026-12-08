import { spawn } from 'node:child_process';
import {
  McpError,
  decodeMessage,
  encode,
  isImageToolResult,
  maxImageResultMessageBytes,
  maxMessageBytes,
  modernVersion,
  requestMessage,
  responseResult,
  serverReply,
} from './mcp-wire.js';
import type { McpTransport, RpcMessage } from './mcp-wire.js';

const stderrLimit = 4 * 1024;

export function stdioTransport(
  command: string,
  args: readonly string[],
  cwd: string,
  customEnv?: Readonly<Record<string, string>>,
  imageResults = false,
  onFailureStderr?: (tail: string) => void,
): McpTransport {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  if (customEnv) {
    for (const [key, value] of Object.entries(customEnv)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && !value.includes('\0')) {
        env[key] = value;
      }
    }
  }
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<
    number,
    { imageResult: boolean; receive(reply: RpcMessage): void; reject(error: unknown): void }
  >();
  let nextId = 0;
  let failed = false;
  let unexpectedFailure = false;
  let stderr = Buffer.alloc(0);
  let closePromise: Promise<void> | undefined;
  if (onFailureStderr) {
    child.stderr.on('data', (chunk: Buffer) => {
      const tail = chunk.subarray(-stderrLimit);
      stderr = Buffer.concat([stderr.subarray(Math.max(0, stderr.length + tail.length - stderrLimit)), tail]);
    });
  } else {
    child.stderr.resume();
  }
  child.stderr.on('error', () => {});
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => {
      if (!closePromise || unexpectedFailure) {
        const tail = stderr.toString('utf8');
        if (tail) onFailureStderr?.(tail);
      }
      resolve();
    }),
  );
  function fail(error = new McpError('MCP server disconnected')) {
    if (failed) return;
    failed = true;
    unexpectedFailure = !closePromise;
    transport.changed = true;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  child.on('error', () => fail());
  child.stdin.on('error', () => fail());
  child.stdout.on('error', () => fail());
  child.once('close', () => fail());
  function write(message: RpcMessage) {
    if (failed || closePromise || !child.stdin.writable) throw new McpError('MCP server unavailable');
    const line = encode(message) + '\n';
    if (child.stdin.writableLength + Buffer.byteLength(line) > maxMessageBytes * 2)
      throw new McpError('MCP write queue full');
    child.stdin.write(line);
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let fragments: Buffer[] = [];
  let size = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
        size += part.length;
        if (
          size > maxMessageBytes &&
          (size > maxImageResultMessageBytes || ![...pending.values()].some((waiter) => waiter.imageResult))
        )
          throw new McpError('Oversized MCP line');
        fragments.push(part);
        if (end < 0) break;
        const message = decodeMessage(decoder.decode(Buffer.concat(fragments, size)));
        if (
          size > maxMessageBytes &&
          (typeof message.id !== 'number' ||
            !pending.get(message.id)?.imageResult ||
            !isImageToolResult(message))
        )
          throw new McpError('Oversized MCP line');
        fragments = [];
        size = 0;
        offset = end + 1;
        if (typeof message.method === 'string') {
          if (message.method === 'notifications/tools/list_changed') transport.changed = true;
          const reply = serverReply(message);
          if (reply) write(reply);
        } else if (typeof message.id === 'number') {
          pending.get(message.id)?.receive(message);
        } else {
          throw new McpError('Invalid MCP response id');
        }
      }
    } catch (error) {
      fail(error instanceof McpError ? error : new McpError('Invalid MCP UTF-8 response'));
    }
  });

  const transport: McpTransport = {
    version: modernVersion,
    changed: false,
    async request(method, params, signal) {
      signal.throwIfAborted();
      if (pending.size >= 32) throw new McpError('Too many pending MCP requests');
      const id = ++nextId;
      const reply = await new Promise<RpcMessage>((resolve, reject) => {
        const abort = () => {
          try {
            if (method !== 'initialize')
              write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
          } catch {
            // The process may have exited before cancellation was delivered.
          }
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        pending.set(id, {
          imageResult: imageResults && method === 'tools/call',
          receive(message) {
            signal.removeEventListener('abort', abort);
            resolve(message);
          },
          reject(error) {
            signal.removeEventListener('abort', abort);
            reject(error);
          },
        });
        try {
          write(requestMessage(transport.version, id, method, params));
        } catch (error) {
          pending.get(id)!.reject(error);
        }
      }).finally(() => pending.delete(id));
      return responseResult(reply, id);
    },
    async notify(method, params, signal) {
      signal.throwIfAborted();
      write({ jsonrpc: '2.0', method, params });
    },
    close() {
      return (closePromise ??= (async () => {
        child.stdin.end();
        const timer = setTimeout(fail, 250);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      })());
    },
  };
  return transport;
}
