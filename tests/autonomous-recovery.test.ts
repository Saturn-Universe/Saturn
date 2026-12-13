import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openMcpServer } from '@saturn-universe/tools';
import { resolveRetryPolicy } from '../apps/runtime-host/src/runtime-tuning.js';
import { config } from './fixtures/event-fixtures.js';
import { callItem, nativeResponse, textItem } from './fixtures/responses-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';

it('breaks an alternating tool failure loop after asking the model to change approach', async () => {
  let calls = 0;
  let receivedCorrection = false;
  const fixture = await runtimeHarness({
    model(body) {
      receivedCorrection ||= JSON.stringify(body.input).includes('Recent tool calls have all failed');
      calls++;
      const argumentsJson = calls % 2 ? '{"delta":0}' : '{"delta":"bad"}';
      return { response: nativeResponse([callItem('counter', argumentsJson, `no-progress-${calls}`)]) };
    },
  });
  try {
    const { runId } = fixture.task;
    await fixture.runtime.loop.drive(runId, new AbortController().signal);
    const events = await fixture.store.readForRuns([runId], []);
    expect(calls).toBe(10);
    expect(receivedCorrection).toBe(true);
    const failure = events.find((event) => event.type === 'run.failed');
    expect(failure?.payload.error.code).toBe('TOOL_NO_PROGRESS');
  } finally {
    await fixture.close();
  }
});

it('bounds repeated model replies without a tool call or final answer', async () => {
  let calls = 0;
  const fixture = await runtimeHarness({
    model() {
      calls++;
      return { response: nativeResponse([]) };
    },
  });
  try {
    const { runId } = fixture.task;
    await fixture.runtime.loop.drive(runId, new AbortController().signal);
    const events = await fixture.store.readForRuns([runId], []);
    expect(calls).toBe(4);
    const failure = events.find((event) => event.type === 'run.failed');
    expect(failure?.payload.error.code).toBe('MODEL_NO_PROGRESS');
  } finally {
    await fixture.close();
  }
});

it('finishes a long unattended Team Run across tool errors, filtering, a worker failure and an upstream outage', async () => {
  const root = await mkdtemp(path.resolve('.tmp/autonomous-mcp-'));
  const log = path.join(root, 'requests.log');
  const mcp = await openMcpServer(
    'autonomy',
    {
      transport: 'stdio',
      command: process.execPath,
      args: [path.resolve('packages/tools/test/mcp-fixture.mjs'), 'legacy', log],
      tools: ['error'],
    },
    root,
  );
  const epoch = Date.parse('2026-11-10T06:00:00Z');
  const outageStartsAt = 28 * 60_000;
  const outageDuration = 60_000;
  let elapsedMs = 0;
  let healthyRequests = 0;
  let failingRequests = 0;
  let mainRequests = 0;
  let coordinatorContext = '';
  let unknownResult: unknown;
  const filtered = () => ({
    response: nativeResponse([], { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }),
  });
  const f = await runtimeHarness({
    bindings: mcp.bindings,
    config: {
      ...config,
      limits: { ...config.limits, subagentWallTimeMs: 0, wallTimeMs: 30 * 60_000 },
      retry: resolveRetryPolicy(),
      team: {
        concurrency: 2,
        members: [
          { id: 'unavailable', parent: 'main', task: 'UNAVAILABLE_WORKER_TASK' },
          { id: 'healthy', parent: 'main', task: 'HEALTHY_WORKER_TASK' },
        ],
      },
    },
    clock: {
      now: () => new Date(epoch + elapsedMs).toISOString(),
      async delay(ms, signal) {
        signal.throwIfAborted();
        elapsedMs += ms;
      },
    },
    model(body) {
      const input = body.input as readonly { type?: string; call_id?: string; output?: string }[];
      const task = JSON.stringify(input[0]);
      if (task.includes('UNAVAILABLE_WORKER_TASK')) {
        failingRequests++;
        const output = input.find(
          ({ type, call_id }) => type === 'function_call_output' && call_id === 'write_with_uncertain_effect',
        )?.output;
        if (output) unknownResult = JSON.parse(output);
        return failingRequests === 1
          ? {
              response: nativeResponse([callItem('mcp_autonomy_error', '{}', 'write_with_uncertain_effect')]),
            }
          : filtered();
      }
      if (task.includes('HEALTHY_WORKER_TASK')) {
        healthyRequests++;
        if (healthyRequests === 1) elapsedMs = outageStartsAt;
        return elapsedMs < outageStartsAt + outageDuration
          ? { status: 503, response: { error: { code: 'server_error' } } }
          : { response: nativeResponse([textItem('Verified the deliverable by the alternate path')]) };
      }
      coordinatorContext += JSON.stringify(input);
      return ++mainRequests === 1
        ? filtered()
        : { response: nativeResponse([textItem('Completed using the independently verified deliverable')]) };
    },
  }).catch(async (error) => {
    await mcp.close();
    throw error;
  });
  const { runId } = f.task;
  try {
    await f.runtime.loop.drive(runId, new AbortController().signal);
    const run = await f.store.stateReader.run(runId);
    const team = await f.store.stateReader.team!(runId);
    const unavailable = team!.members.find(({ id }) => id === 'unavailable')!;
    expect(run).toMatchObject({ status: 'completed', unresolvedCallIds: [] });
    expect(team!.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'healthy', status: 'completed' }),
        expect.objectContaining({ id: 'unavailable', status: 'failed' }),
      ]),
    );
    expect(failingRequests).toBe(3);
    expect(healthyRequests).toBeGreaterThan(3);
    expect(mainRequests).toBe(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(outageStartsAt + outageDuration);
    expect(elapsedMs).toBeLessThan(30 * 60_000);
    expect(coordinatorContext).toContain('Verified the deliverable by the alternate path');
    expect(coordinatorContext).toContain('unconfirmedTools');
    expect(coordinatorContext).toContain('MCP_TOOL_ERROR');
    expect(unknownResult).toMatchObject({ effect: 'unknown', evidence_ref: expect.any(String) });
    const events = await f.store.readForRuns([runId], []);
    expect(events.some(({ type }) => type === 'run.paused' || type === 'turn.paused')).toBe(false);
    const call = events
      .filter((event) => event.type === 'tool.call.settled')
      .find((event) => event.payload.message.turnId === unavailable.turnId);
    expect(call?.payload.message.result).toMatchObject({
      effect: 'unknown',
      outcome: { status: 'error', error: { code: 'MCP_TOOL_ERROR' } },
    });
    await f.reopen();
    await f.store.rebuild();
    await f.runtime.loop.drive(runId, new AbortController().signal);
    expect(await f.store.stateReader.run(runId)).toEqual(run);
    expect(await f.store.stateReader.team!(runId)).toEqual(team);
    expect(
      (await readFile(log, 'utf8')).split(/\r?\n/).filter((method) => method === 'tools/call'),
    ).toHaveLength(1);
  } finally {
    await f.close();
    await mcp.close();
  }
});

it.each(['miss', 'exitCode', 'exit_code', 'oversized'] as const)(
  'lets the model respond to one batch of ten distinct %s results',
  async (mode) => {
    let turns = 0;
    const f = await runtimeHarness({
      bindings: [
        {
          definition: {
            name: 'probe',
            version: '1',
            description: 'read probe',
            inputSchema: { type: 'object' },
            source: { kind: 'builtin' },
            effects: 'read',
            supportsIdempotencyKey: false,
            supportsReconcile: false,
            concurrency: 'parallel',
            timeoutMs: 1000,
          },
          handler: {
            async invoke(input) {
              if (mode === 'oversized' && (input as { i: number }).i === 0) {
                const data = { checked_pages: 18939, report: 'x'.repeat(2500000) };
                return {
                  effect: 'none',
                  outcome: {
                    status: 'success',
                    data,
                    content: [{ type: 'text', text: JSON.stringify(data) }],
                  },
                };
              }
              return {
                effect: 'none',
                outcome:
                  mode === 'miss'
                    ? {
                        status: 'error',
                        error: { code: 'NO_MATCH', message: 'No matches', retryable: false },
                      }
                    : {
                        status: 'success',
                        content: [{ type: 'text', text: 'Differences found' }],
                        data: { [mode]: 1 },
                      },
              };
            },
          },
        },
      ],
      model() {
        return {
          response: nativeResponse(
            ++turns === 1
              ? Array.from({ length: 10 }, (_, i) => callItem('probe', JSON.stringify({ i }), 'probe-' + i))
              : [textItem('Recovered')],
          ),
        };
      },
    });
    try {
      const id = f.task.runId;
      await f.runtime.loop.drive(id, new AbortController().signal);
      expect(turns).toBe(2);
      if (mode === 'oversized') {
        const feedback = JSON.stringify(f.fixture.requests[1]?.body.input);
        expect(feedback).toContain('TOOL_RESULT_TOO_LARGE');
        expect(feedback).toContain('checked_pages');
        expect(feedback.length).toBeLessThan(100000);
      }
      expect((await f.store.stateReader.run(id)).status).toBe('completed');
    } finally {
      await f.close();
    }
  },
);
