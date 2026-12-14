import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { AgentSessionId, RunId, SessionId } from '@saturn-universe/core';
import type { RunDatasetProvider, RunResourceConsumer } from '@saturn-universe/plugin-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRunResources } from './run-resources.js';

let dir: string;
let workspace: string;
let dataset: string;
function pendingDirectory() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const input: RunResourceConsumer = {
  runId: 'run' as RunId,
  sessionId: 'session' as SessionId,
  role: 'main',
  agentSessionId: 'main' as AgentSessionId,
  signal: new AbortController().signal,
};
function provider(options: Partial<RunDatasetProvider> = {}): RunDatasetProvider {
  return {
    id: 'sample',
    kind: 'readonly-dataset',
    containerPath: '/readonly/sample',
    authorize: () => true,
    resolve: () => dataset,
    ...options,
  };
}

beforeEach(async () => {
  await mkdir('.tmp', { recursive: true });
  dir = await realpath(await mkdtemp(path.resolve('.tmp/dataset-')));
  workspace = path.join(dir, 'workspace');
  dataset = path.join(dir, 'dataset');
  await mkdir(workspace);
  await mkdir(dataset);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('acquires once across overlapping joins even if the first caller cancels', async () => {
  const broker = createRunResources(workspace);
  const first = new AbortController();
  const pending = pendingDirectory();
  const resolve = vi.fn(() => pending.promise);
  const unregister = broker.register('plugin', '1', provider({ resolve }));
  const a = broker.grant({ ...input, signal: first.signal }, []);
  const b = broker.grant(
    { ...input, role: 'worker', sandboxProfile: 'readonly', agentSessionId: 'worker' as AgentSessionId },
    [],
  );
  await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
  first.abort();
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  pending.resolve(dataset);
  const grant = await b;
  expect(grant?.mounts).toEqual([{ hostPath: dataset, containerPath: '/readonly/sample' }]);
  await expect(broker.grant({ ...input, sessionId: 'other' as SessionId }, [])).rejects.toMatchObject({
    code: 'RUN_RESOURCE_UNAVAILABLE',
  });
  await broker.grant({ ...input, runId: 'other' as RunId }, []);
  expect(resolve).toHaveBeenCalledTimes(2);
  unregister();
  await expect(grant!.check(input.signal)).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
  broker.dispose();
});

it('cancels in-flight work on teardown, discards late results and re-resolves after restart', async () => {
  const pending = pendingDirectory();
  let acquisition: AbortSignal | undefined;
  const resolve = vi.fn((ctx: { signal: AbortSignal }) => {
    if (acquisition) return dataset;
    acquisition = ctx.signal;
    return pending.promise;
  });
  const broker = createRunResources(workspace);
  broker.register('plugin', '1', provider({ resolve }));
  const waiting = broker.grant(input, []);
  await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
  broker.release(input.runId);
  broker.release(input.runId);
  expect(acquisition?.aborted).toBe(true);
  await expect(waiting).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
  pending.resolve('invalid');
  const restarted = createRunResources(workspace);
  restarted.register('plugin', '1', provider({ resolve }));
  expect((await restarted.grant(input, []))?.mounts[0]?.hostPath).toBe(dataset);
  expect(resolve).toHaveBeenCalledTimes(2);
  restarted.dispose();
});

it('never exposes resolver errors or workspace contents and retries failed resolutions', async () => {
  const broker = createRunResources(workspace);
  const resolve = vi
    .fn<RunDatasetProvider['resolve']>()
    .mockRejectedValueOnce(new Error('fixture-secret'))
    .mockReturnValueOnce(workspace)
    .mockReturnValueOnce(dir)
    .mockReturnValueOnce('relative')
    .mockReturnValue(dataset);
  broker.register('plugin', '1', provider({ resolve }));
  for (let i = 0; i < 4; i++) {
    await expect(broker.grant(input, [])).rejects.toMatchObject({
      code: 'RUN_RESOURCE_UNAVAILABLE',
      message: expect.not.stringMatching(/fixture-secret|workspace|relative/),
    });
  }
  expect((await broker.grant(input, []))?.mounts).toHaveLength(1);
  broker.dispose();
});

it('denies missing consent and rejects conflicting mounts and unresponsive providers', async () => {
  const broker = createRunResources(workspace, 60);
  const resolve = vi.fn(() => dataset);
  const deny = broker.register('plugin', '1', provider({ authorize: () => false, resolve }));
  expect(await broker.grant(input, [])).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
  deny();
  const conflict = broker.register('plugin', '1', provider());
  await expect(
    broker.grant(input, [{ hostPath: dataset, containerPath: '/readonly/sample/sub' }]),
  ).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' });
  conflict();
  broker.register('plugin', '1', provider({ authorize: () => new Promise<boolean>(() => {}) }));
  await expect(broker.grant(input, [])).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
  broker.dispose();
});
