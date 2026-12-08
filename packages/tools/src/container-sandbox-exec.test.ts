import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { createDockerContainerRunner } from './container-sandbox.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

function childResult(code: number, { stdout = '', stderr = '' } = {}) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  queueMicrotask(() => {
    child.emit('spawn');
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    child.emit('close', code, null);
  });
  return child;
}

beforeEach(() => {
  spawn.mockReset();
});

function exec() {
  return createDockerContainerRunner().execInContainer({
    containerId: 'test-container',
    command: ['command'],
    workdir: '/workspace',
    timeoutMs: 5_000,
    signal: new AbortController().signal,
    onStdout() {},
    onStderr() {},
  });
}

it.each(['connection refused', 'connection reset', 'broken pipe', 'unexpected EOF'])(
  'keeps an ordinary command failure reporting %s when Docker inspect succeeds',
  async (detail) => {
    spawn.mockImplementationOnce(() => childResult(7, { stderr: `curl: ${detail}` }));
    spawn.mockImplementationOnce(() => childResult(0, { stdout: '{"Running":true}' }));
    const result = await exec();
    expect(result).toEqual({ launched: true, exitCode: 7, signal: null });
    expect(spawn.mock.calls.map(([, args]) => args[0])).toEqual(['exec', 'inspect']);
  },
);

it('reports a disconnected sandbox only after independent inspection confirms the daemon cannot connect', async () => {
  const stderr = 'error during connect: connection refused';
  spawn.mockImplementationOnce(() => childResult(1, { stderr }));
  spawn.mockImplementationOnce(() => childResult(1, { stderr }));
  spawn.mockImplementationOnce(() => childResult(1, { stderr }));
  const result = await exec();
  expect(result).toMatchObject({
    disconnected: true,
    terminationConfirmed: false,
    confirmTermination: expect.any(Function),
  });
  expect(spawn.mock.calls.map(([, args]) => args[0])).toEqual(['exec', 'inspect', 'exec']);
});

it('confirms termination immediately when inspection reports a stopped container', async () => {
  spawn.mockImplementationOnce(() => childResult(1, { stderr: 'Container test-container is not running' }));
  spawn.mockImplementationOnce(() => childResult(0, { stdout: '{"Running":false}' }));
  const result = await exec();
  expect(result).toMatchObject({ disconnected: true, terminationConfirmed: true });
  expect(spawn.mock.calls.map(([, args]) => args[0])).toEqual(['exec', 'inspect']);
});
