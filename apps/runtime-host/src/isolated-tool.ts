import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RuntimeError } from '@saturn-universe/core';
import type { JsonValue, ToolContext, ToolObservation, ReconciliationDecision } from '@saturn-universe/core';
import type { IsolatedTool, IsolatedToolOptions, IsolatedToolContext } from '@saturn-universe/plugin-sdk';

const limit = 1024 * 1024;

export function createIsolatedTool({ entry, timeoutMs, reconcile }: IsolatedToolOptions) {
  if (
    typeof entry !== 'string' ||
    !entry.startsWith('file:') ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000
  )
    throw new RuntimeError(
      'INVALID_PLUGIN_TOOL',
      'Expected a file URL and a timeout between 1 and 600000 ms',
    );
  fileURLToPath(entry);
  const life = new AbortController();
  let failures = 0,
    active = 0,
    lastError: string | undefined;

  async function call(
    method: 'invoke' | 'reconcile',
    value: JsonValue,
    context: ToolContext,
    key = context.executionKey,
  ) {
    const signal = AbortSignal.any([context.signal, life.signal]);
    signal.throwIfAborted();
    const {
      workspaceId,
      sessionId,
      runId,
      agentSessionId,
      agentId,
      workingDirectory,
      turnId,
      attemptId,
      resources,
    } = context;
    const scope: IsolatedToolContext = {
      workspaceId,
      sessionId,
      runId,
      agentSessionId,
      agentId,
      workingDirectory,
      turnId,
      attemptId,
      executionKey: key,
      ...(resources && { resources }),
    };
    const input = JSON.stringify({ entry, method, value, context: scope });
    if (Buffer.byteLength(input) > limit)
      throw new RuntimeError('PLUGIN_INPUT_LIMIT', 'Isolated tool input exceeds 1 MiB');
    if (active >= 4) throw new RuntimeError('PLUGIN_BUSY', 'Isolated tool worker limit reached');
    active++;
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const env: NodeJS.ProcessEnv = {};
        for (const k of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'PATH'])
          if (process.env[k]) env[k] = process.env[k];
        const child = spawn(
          process.execPath,
          [fileURLToPath(new URL('../dist/isolated-tool-worker.js', import.meta.url))],
          {
            env,
            cwd: workingDirectory,
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
          },
        );
        const chunks: Buffer[] = [];
        let size = 0,
          finished = false;
        const cancel = () => finish('PLUGIN_CANCELLED');
        const timer = setTimeout(() => finish('PLUGIN_TIMEOUT'), timeoutMs);
        function finish(code?: string, reply?: unknown) {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          child.stdin.destroy();
          child.stdout.destroy();
          if (child.exitCode === null) child.kill('SIGKILL');
          if (code) reject(new RuntimeError(code, 'Isolated tool did not return a confirmed result'));
          else resolve(reply);
        }
        signal.addEventListener('abort', cancel, { once: true });
        child.once('error', () => finish('PLUGIN_START_FAILED'));
        child.stdout.once('error', () => finish('PLUGIN_IO_ERROR'));
        child.stdin.once('error', () => finish('PLUGIN_IO_ERROR'));
        child.stdout.on('data', (chunk: Buffer) => {
          if (finished) return;
          size += chunk.length;
          if (size > limit) finish('PLUGIN_OUTPUT_LIMIT');
          else chunks.push(chunk);
        });
        child.once('close', (code) => {
          if (finished) return;
          if (code !== 0) return finish(code === 2 ? 'PLUGIN_OUTPUT_LIMIT' : 'PLUGIN_EXIT');
          try {
            const reply: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (
              !reply ||
              typeof reply !== 'object' ||
              !('result' in reply) ||
              (method === 'invoke' && !reply.result)
            )
              return finish('PLUGIN_INVALID_REPLY');
            finish(undefined, reply.result ?? undefined);
          } catch {
            finish('PLUGIN_INVALID_REPLY');
          }
        });
        child.stdin.end(input);
      });
      lastError = undefined;
      return result;
    } catch (error) {
      failures++;
      lastError = error instanceof RuntimeError ? error.code : 'PLUGIN_EXIT';
      throw new RuntimeError(lastError, 'Isolated tool did not return a confirmed result');
    } finally {
      active--;
    }
  }

  const handler: IsolatedTool = {
    invoke: (input, context) => call('invoke', input, context) as Promise<ToolObservation>,
    ...(reconcile && {
      reconcile: (key: string, context: ToolContext, input: JsonValue) =>
        call('reconcile', input, context, key) as Promise<ReconciliationDecision | undefined>,
    }),
    health: () => ({ active, failures, ...(lastError && { lastError }) }),
  };
  return { handler, dispose: () => life.abort() };
}
