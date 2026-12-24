import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ModelGateway, ModelRequest } from '@saturn-universe/core';
import { ContextTrace, InvocationTrace } from '../packages/runtime/src/request-trace.js';
import { Sqlite } from '../packages/storage/src/driver.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { config } from './fixtures/event-fixtures.js';

it('persists one start and terminal per pressure episode and does not add synthetic model steps', async () => {
  const f = await runtimeHarness({
    config: { ...config, compaction: { thresholdTokens: 1, minPrefixChars: 100000 } },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    await f.store.rebuild();
    await f.reopen();
    const db = new Sqlite(path.join(f.root, 'runtime.sqlite'), { readonly: true });
    try {
      const events = db
        .prepare(
          "SELECT event_type,causation_id,json_extract(payload_json,'$.operationId') AS op FROM events_decoded WHERE event_type LIKE 'compaction.%' ORDER BY position",
        )
        .all();
      expect(events).toEqual([
        { event_type: 'compaction.started', causation_id: expect.any(String), op: expect.any(String) },
        { event_type: 'compaction.completed', causation_id: expect.any(String), op: events[0]?.op },
      ]);
      expect(
        db
          .prepare(
            "SELECT json_extract(payload_json,'$.thresholdTokens') AS threshold, json_extract(payload_json,'$.estimatedInputTokens') AS estimate FROM events_decoded WHERE event_type='compaction.started'",
          )
          .all(),
      ).toEqual([{ threshold: 1, estimate: 20 }]);
      expect(db.prepare('SELECT purpose,dispatched,first_token_ms FROM model_attempt_timings').all()).toEqual(
        [{ purpose: 'main', dispatched: 1, first_token_ms: expect.any(Number) }],
      );
      expect(await f.store.stateReader.modelAttempts(f.task.turnId)).toHaveLength(1);
    } finally {
      db.close();
    }
  } finally {
    await f.close();
  }
});

it('keeps interrupted summary attempts out of normal model history and redacts provider content', async () => {
  const f = await runtimeHarness();
  try {
    const input = await f.input();
    const { route } = await f.environment.load(f.task.runId);
    const errors = vi.fn();
    const live = vi.fn();
    const d = {
      journal: f.runtime.journal,
      clock: f.clock,
      id: randomUUID,
      logger: { info: vi.fn(), error: errors },
      liveAgents: { update: live, clearAgent: vi.fn() },
    };
    const trace = new ContextTrace(d, input, route);
    trace.start('budget');
    trace.stage('pruning');
    const generate: ModelGateway['generate'] = async (_, opts) => {
      opts.onQueued?.();
      opts.onDispatch?.({ poolMember: 2, queueMs: 7 });
      throw Object.assign(new Error('private-provider-message'), { error: { code: 'rate_limit' } });
    };
    const { gateway } = trace.deps({ ...d, gateway: { ...f.fixture.gateway, generate } }, 'summary');
    const request = {
      id: randomUUID(),
      callGroupId: randomUUID(),
      attempt: 1,
      model: config.model,
    } as ModelRequest;
    await expect(
      gateway.generate(request, { signal: new AbortController().signal, timeoutMs: 1000 }),
    ).rejects.toThrow();
    trace.outcome({ compacted: false, reason: 'summary_timeout' });
    await trace.finish(true, false);
    await trace.finish(false, true);
    expect(errors).not.toHaveBeenCalled();
    expect(live).toHaveBeenCalledWith(input, expect.objectContaining({ activityStage: 'queued' }));
    await f.store.rebuild();
    await f.reopen();
    const db = new Sqlite(path.join(f.root, 'runtime.sqlite'), { readonly: true });
    try {
      expect(
        db
          .prepare('SELECT purpose,dispatched,pool_member,queue_ms,error_code FROM model_attempt_timings')
          .all(),
      ).toEqual([
        { purpose: 'summary', dispatched: 1, pool_member: 2, queue_ms: 7, error_code: 'rate_limit' },
      ]);
      const events = db
        .prepare(
          "SELECT event_type,payload_json FROM events_decoded WHERE event_type LIKE 'compaction.%' ORDER BY position",
        )
        .all();
      expect(events.map((e) => e.event_type)).toEqual([
        'compaction.started',
        'compaction.attempt',
        'compaction.failed',
      ]);
      expect(JSON.stringify(events)).not.toContain('private-provider-message');
      expect(await f.store.stateReader.modelAttempts(f.task.turnId)).toHaveLength(0);
    } finally {
      db.close();
    }
  } finally {
    await f.close();
  }
});

it('carries only dispatched prewarm work and never dispatches another attempt after turn completion', async () => {
  const f = await runtimeHarness();
  try {
    const input = await f.input();
    const { route } = await f.environment.load(f.task.runId);
    const d = {
      journal: f.runtime.journal,
      clock: f.clock,
      id: randomUUID,
      logger: { info: vi.fn(), error: vi.fn() },
    };
    const trace = new ContextTrace(d, input, route);
    let calls = 0;
    const generate: ModelGateway['generate'] = async (_, opts) => {
      calls++;
      opts.onQueued?.();
      expect(prewarmTrace.carry()).toBe(false);
      opts.onDispatch?.({ queueMs: 5 });
      expect(prewarmTrace.carry()).toBe(true);
      throw new Error('first request failed');
    };
    const child = trace.deps({ ...d, gateway: { ...f.fixture.gateway, generate } }, 'prewarm');
    if (!('prewarmTrace' in child)) throw Error('Expected a prewarm trace');
    const { prewarmTrace } = child;
    const request = {
      id: randomUUID(),
      callGroupId: randomUUID(),
      attempt: 1,
      model: config.model,
    } as ModelRequest;
    const options = { signal: new AbortController().signal, timeoutMs: 1000 };
    await expect(child.gateway.generate(request, options)).rejects.toThrow('first request failed');
    await expect(child.gateway.generate({ ...request, attempt: 2 }, options)).rejects.toThrow(
      'Prewarm turn completed',
    );
    await prewarmTrace.finish(false, false);
    expect(calls).toBe(1);
    expect(d.logger.error).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('records queue-only failures separately and takes just the first visible token', () => {
  const trace = new InvocationTrace('worker');
  expect(trace.snapshot('queued')).toMatchObject({ dispatched: false, queueMs: 0 });
  const callbacks = trace.callbacks(vi.fn());
  callbacks.onQueued();
  expect(trace.snapshot()).toMatchObject({ dispatched: false, purpose: 'worker' });
  callbacks.onDispatch({ queueMs: 3 });
  trace.visible();
  const first = trace.snapshot().firstTokenMs;
  trace.visible();
  trace.complete();
  expect(trace.snapshot()).toMatchObject({ dispatched: true, queueMs: 3, firstTokenMs: first });
});
