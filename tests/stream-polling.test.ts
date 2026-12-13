import { it, expect, vi } from 'vitest';
import { encodeReply } from '@saturn-universe/protocol';
import { attach } from '../apps/cli/src/attach.js';
import { argumentsFor } from '../apps/cli/src/commands.js';

const waits = vi.hoisted(() => [] as number[]);
vi.mock('node:timers/promises', async (load) => ({
  ...(await load<typeof import('node:timers/promises')>()),
  setTimeout: async (ms: number) => {
    waits.push(ms);
  },
}));

it('polls fresh thinking and text promptly, backs off when unchanged, and flushes completion', async () => {
  const pages = [
    ...['A', 'AB', 'AB', 'AB', 'AB', 'ABC'].map((reasoningSummary) => ({
      liveAgents: { main: { phase: 'thinking', requestId: 'req', reasoningSummary } },
    })),
    ...[1, 2].map((revision) => ({ draft: { requestId: 'req', revision, text: 'ok'.slice(0, revision) } })),
    {},
  ];
  let index = 0;
  const display = vi.fn();
  await attach(
    {
      async exchange({ requestId }) {
        const page = pages[index++];
        return encodeReply({
          requestId,
          ok: true,
          result: {
            runId: 'run',
            status: index === pages.length ? 'completed' : 'running',
            cursor: '1',
            events: [],
            hasMore: false,
            ...page,
          },
        });
      },
    },
    {
      ...argumentsFor(['attach', 'run', '--poll-ms', '100', '--timeout-ms', '0']),
      interactiveProgress: true,
      initialPollMs: 16,
    },
    display,
    new AbortController().signal,
  );
  expect(waits).toEqual([16, 16, 32, 64, 100, 16, 16, 16]);
  expect(display).toHaveBeenCalledTimes(6);
  expect(display).toHaveBeenLastCalledWith(
    expect.objectContaining({ result: expect.objectContaining({ status: 'completed' }) }),
  );
});
