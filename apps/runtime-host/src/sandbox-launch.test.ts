import { describe, expect, it } from 'vitest';
import type { RunId } from '@saturn-universe/core';
import { createSandboxLaunchConfig } from './sandbox-launch.js';

describe('createSandboxLaunchConfig diagnostics', () => {
  it('surfaces Zod field paths on invalid provider outputs and registration errors', async () => {
    const launch = createSandboxLaunchConfig({});
    expect(() =>
      launch.register('my-plugin', '1.0.0', {
        id: 'bad id!',
        scope: 'run',
        resolve: async () => undefined,
      }),
    ).toThrowError(/my-plugin:bad id!.*id must match/);

    launch.register('my-plugin', '1.0.0', {
      id: 'bad-output',
      scope: 'run',
      resolve: async () => ({ proxyUrl: 'not-a-url' }) as never,
    });
    await expect(
      launch.resolve({ runId: 'run-1' as RunId, signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      code: 'SANDBOX_CONFIG_INVALID',
      message: expect.stringMatching(/my-plugin:bad-output.*proxyUrl/),
    });
  });

  it('identifies the timed-out provider when sandbox configuration exceeds deadline', async () => {
    const launch = createSandboxLaunchConfig({}, 25);
    launch.register('slow-plugin', '1.0.0', {
      id: 'slow-provider',
      scope: 'run',
      resolve: async ({ signal }) =>
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });
    await expect(
      launch.resolve({ runId: 'run-2' as RunId, signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      code: 'SANDBOX_CONFIG_TIMEOUT',
      message: expect.stringContaining('slow-plugin:slow-provider'),
    });
  });
});
