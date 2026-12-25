// Run on either revision with SATURN_COMPACTION_BENCH=1 and vitest run tests/compaction-latency.test.ts.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { ModelRequest, SurfaceCompaction } from '@saturn-universe/core';
import { autoCompactSurface } from '../packages/runtime/src/compaction.js';
import { BackgroundCompaction, hasPayloadPressure } from '../packages/runtime/src/background-compaction.js';
import { binding, capabilities, config, hash } from './fixtures/event-fixtures.js';

const route = {
  kind: 'agent_session',
  workspaceId: 'w',
  sessionId: 's',
  agentSessionId: 'a',
  agentId: 'agent',
  runId: 'r',
} as const;
const facts = ['UTF-8 only', 'report.txt', 'pending review', 'read-1'];
function fixture() {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'x '.repeat(600) + ' UTF-8 only ' + 'y '.repeat(450) }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'pending review' }],
      toolCalls: [
        {
          id: 'read-1',
          assistantMessageId: 'm1',
          toolName: 'read_file',
          toolVersion: '1',
          providerCallId: 'p',
          callIndex: 0,
          arguments: { kind: 'json', value: { path: 'report.txt' } },
        },
      ],
    },
    {
      role: 'tool',
      result: {
        toolCallId: 'read-1',
        effect: 'none',
        outcome: { status: 'success', content: [{ type: 'text', text: 'diagnostic '.repeat(350) }] },
      },
    },
    { role: 'assistant', content: [{ type: 'text', text: 'Verified report.txt' }], toolCalls: [] },
    { role: 'assistant', content: [{ type: 'text', text: 'Export report.' }], toolCalls: [] },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }], toolCalls: [] },
  ];
  const items = messages.map((message, i) => ({
    active: true,
    orderSeq: i + 1,
    orderPart: 0,
    sourceEventId: 'e' + i,
    message: { ...route, id: 'm' + i, turnId: i < 4 ? 'old' : 'next', ...message },
  }));
  const surface = {
    agentSessionId: 'a',
    items,
    groups: [{ complete: true, assistantMessageId: 'm1', callIds: ['read-1'] }],
    pendingRequestIds: [],
    lastStreamSeq: 6,
  };
  let calls = 0;
  let routeChecked: string | undefined;
  let notify!: () => void;
  const prepared = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let saved: SurfaceCompaction | undefined;
  const deps = {
    prewarmTrace: { operationId: () => 'prewarm-op', finish: async () => notify() },
    hash,
    id: () => 'id',
    surface: { read: async () => surface },
    state: {
      turn: async (id: string) => ({ status: id === 'old' ? 'completed' : 'running' }),
      ownedAgentSessions: async (run: string) => {
        routeChecked = run;
        return [];
      },
    },
    journal: {
      event: (type: string, scope: unknown, payload: unknown) => ({ type, scope, payload }),
      append: async (_: string, events: { payload: { compaction: SurfaceCompaction } }[]) => {
        saved = events[0]!.payload.compaction;
        return { events };
      },
    },
    gateway: {
      describe: async () => ({
        binding,
        capabilities: { ...capabilities, structuredOutput: false, contextWindow: 100000 },
      }),
      generate: async (request: ModelRequest) => {
        calls++;
        await delay(50);
        const wire = JSON.stringify(request.messages);
        return {
          finishReason: 'stop',
          toolCalls: [],
          content: [{ type: 'text', text: facts.filter((f) => wire.includes(f)).join(' ') }],
          usage: { inputTokens: 1500, outputTokens: 20, accuracy: 'reported' },
        };
      },
    },
  };
  const input = {
    route,
    turnId: 'next',
    config,
    signal: new AbortController().signal,
    contextWindow: 100000,
    canReadToolResults: true,
    localOnly: false,
    options: { minRecentSteps: 2, tailWindowRatio: 0 },
  };
  return {
    surface,
    input,
    deps,
    prepared,
    result: () => ({
      calls,
      routeChecked,
      text: saved?.replacement.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''),
    }),
    run: async () => {
      const outcome = await autoCompactSurface(deps as never, input as never);
      const text = saved?.replacement.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
      return { calls, outcome, text };
    },
  };
}

it('keeps full constraints, intermediate pending work, paths and result IDs without waiting for a model', async () => {
  const { calls, outcome, text } = await fixture().run();
  expect(outcome).toMatchObject({ compacted: true, replacedCount: 4 });
  expect(calls).toBe(0);
  for (const fact of facts) expect(text).toContain(fact);
  expect(text).not.toContain('diagnostic');
});

it.each(['image', 'missing source', 'unpaired', 'no reader', 'unknown effect', 'too small'])(
  'skips unsafe local history: %s',
  async (reason) => {
    const sample = fixture();
    sample.input.localOnly = true;
    const result = sample.surface.items[2]!.message.result!;
    if (reason === 'image') result.outcome.content[0]!.type = 'image';
    if (reason === 'missing source') sample.surface.items[2]!.sourceEventId = '';
    if (reason === 'unpaired') result.toolCallId = 'other';
    if (reason === 'no reader') sample.input.canReadToolResults = false;
    if (reason === 'unknown effect') result.effect = 'unknown';
    if (reason === 'too small') result.outcome.content[0]!.text = 'ok';
    const { calls, outcome, text } = await sample.run();
    expect(outcome.compacted).toBe(false);
    expect(calls).toBe(0);
    expect(text).toBeUndefined();
  },
);

it('does not commit a remote result after cancellation', async () => {
  const sample = fixture();
  sample.input.canReadToolResults = false;
  const controller = new AbortController();
  sample.input.signal = controller.signal;
  const running = sample.run();
  await delay(5);
  controller.abort();
  const { calls, outcome, text } = await running;
  expect(calls).toBe(1);
  expect(outcome).toEqual({ compacted: false, reason: 'summary_cancelled' });
  expect(text).toBeUndefined();
});

it.skipIf(process.env.SATURN_COMPACTION_BENCH !== '1')(
  'offline completed prefix benchmark',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'saturn-prefix-'));
    const times: number[] = [];
    let summaryCalls = 0,
      correct = 0;
    try {
      for (let i = 0; i < 30; i++) {
        const sample = fixture();
        const start = performance.now();
        const { calls, text, outcome } = await sample.run();
        times.push(performance.now() - start);
        summaryCalls += calls;
        expect(outcome.compacted).toBe(true);
        const path = join(dir, String(i));
        await writeFile(path, facts.filter((f) => text?.includes(f)).join('\n'), 'utf8');
        if ((await readFile(path, 'utf8')) === facts.join('\n')) correct++;
      }
      times.sort((a, b) => a - b);
      console.log({ p50: times[14], p95: times[28], summaryCalls, correct });
      expect(correct).toBe(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);

async function crossingTurn() {
  const sample = fixture();
  const worker = new BackgroundCompaction();
  const input = { ...sample.input, binding, canReadToolResults: false };
  const deps = {
    ...sample.deps,
    prewarmTrace: { ...sample.deps.prewarmTrace, carry: () => true },
  };
  let sent!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const generate = deps.gateway.generate;
  deps.gateway.generate = async (request) => {
    sent();
    return generate(request);
  };
  worker.warm(deps as never, input as never, 75000, 80000);
  await dispatched;
  worker.finish(input.route.agentSessionId as never, input.turnId as never, true);
  const next = {
    ...input,
    signal: new AbortController().signal,
    route: { ...route, runId: 'second' },
    turnId: 'another',
  };
  return { ...sample, worker, next, compact: () => worker.compact(deps as never, next as never) };
}

it('joins a dispatched summary across turns and installs it once on the new route', async () => {
  const sample = await crossingTurn();
  try {
    sample.worker.warm(sample.deps as never, sample.next as never, 75000, 80000);
    expect(await sample.worker.ready(sample.deps as never, sample.next as never)).toBeUndefined();
    expect(sample.result().text).toBeUndefined();
    expect(await sample.compact()).toMatchObject({ compacted: true, sourceOperationId: 'prewarm-op' });
    expect(sample.result()).toMatchObject({ calls: 1, routeChecked: 'second' });
    expect(await sample.worker.ready(sample.deps as never, sample.next as never)).toBeUndefined();
  } finally {
    sample.worker.close();
  }
});

it('never installs a carried result on its own or after a prefix change', async () => {
  const sample = await crossingTurn();
  try {
    await sample.prepared;
    expect(sample.result().text).toBeUndefined();
    sample.surface.items[0]!.sourceEventId = 'other';
    expect(await sample.worker.ready(sample.deps as never, sample.next as never)).toMatchObject({
      compacted: false,
      reason: 'stale_candidate',
    });
    expect(sample.result().text).toBeUndefined();
  } finally {
    sample.worker.close();
  }
});

it.skipIf(process.env.SATURN_TRANSPORT_BENCH !== '1')(
  'measures in-flight cross-turn reuse',
  async () => {
    const rows = [];
    for (let i = 0; i < 20; i++) {
      const sample = await crossingTurn();
      try {
        await delay(30);
        const start = performance.now();
        const outcome = await sample.compact();
        rows.push({ ms: Math.round(performance.now() - start), calls: sample.result().calls });
        expect(outcome.compacted).toBe(true);
        for (const fact of facts) expect(sample.result().text).toContain(fact);
      } finally {
        sample.worker.close();
      }
    }
    console.log(JSON.stringify({ bench: 'warm', rows }));
  },
  10000,
);

async function prewarmed() {
  const sample = fixture();
  const worker = new BackgroundCompaction();
  const input = { ...sample.input, binding, canReadToolResults: false };
  worker.warm(sample.deps as never, input as never, 75_000, 80_000);
  await sample.prepared;
  // The baseline only exposes clear(), and used it unconditionally on turn completion.
  if ('finish' in worker) worker.finish(input.route.agentSessionId as never, input.turnId as never, true);
  else (worker as BackgroundCompaction).clear(input.route.agentSessionId as never, input.turnId as never);
  const next = {
    ...input,
    signal: new AbortController().signal,
    route: { ...route, runId: 'second' },
    turnId: 'followup',
  };
  sample.surface.lastStreamSeq++;
  sample.surface.items.push({
    ...sample.surface.items[5]!,
    sourceEventId: 'new',
    orderSeq: 7,
    message: {
      ...route,
      id: 'new',
      turnId: 'followup',
      role: 'user',
      content: [{ type: 'text', text: 'Export report.' }],
    },
  });
  return { ...sample, worker, next, ready: () => worker.ready(sample.deps as never, next as never) };
}

it('discards a prewarmed summary when a fallback binding is added', async () => {
  const sample = await prewarmed();
  sample.next.config = { ...sample.next.config };
  Object.assign(sample.next.config, {
    summaryFallback: { model: { providerId: 'other', profileRef: 'other@1', modelId: 'backup' }, binding },
  });
  expect(await sample.ready()).toBeUndefined();
  expect(sample.result().text).toBeUndefined();
});

it('adopts a completed summary on a fresh run and signal, allowing tail-only changes', async () => {
  const sample = await prewarmed();
  Object.assign(sample.surface, { prunedEmergencyToolCallIds: ['tail-only'] });
  expect(await sample.ready()).toMatchObject({
    compacted: true,
    sourceOperationId: 'prewarm-op',
    replacedCount: 4,
  });
  expect(sample.result()).toMatchObject({ calls: 1, routeChecked: 'second' });
  expect(await sample.ready()).toBeUndefined();
});

it.each([
  'prunedToolCallIds',
  'prunedEmergencyToolCallIds',
  'prunedToolImageCallIds',
  'pendingRequestIds',
  'group',
  'prefix',
  'sequence',
])('revalidates %s before adopting a cached summary', async (key) => {
  const sample = await prewarmed();
  if (key === 'group') sample.surface.groups[0]!.complete = false;
  else if (key === 'sequence') sample.surface.lastStreamSeq = 4;
  else if (key === 'prefix') sample.surface.items[0]!.sourceEventId = 'changed';
  else Object.assign(sample.surface, { [key]: ['read-1'] });
  expect(await sample.ready()).toMatchObject({ compacted: false, reason: 'stale_candidate' });
  expect(sample.result().text).toBeUndefined();
});

it.skipIf(process.env.SATURN_COMPACTION_BENCH !== '1')(
  'offline cross-turn reuse benchmark',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'saturn-reuse-'));
    let calls = 0,
      correct = 0;
    const times: number[] = [];
    try {
      for (let i = 0; i < 30; i++) {
        const sample = await prewarmed();
        const start = performance.now();
        const outcome =
          (await sample.ready()) ?? (await sample.worker.compact(sample.deps as never, sample.next as never));
        times.push(performance.now() - start);
        const result = sample.result();
        calls += result.calls;
        expect(outcome.compacted).toBe(true);
        expect(result.routeChecked).toBe('second');
        const path = join(dir, i + '.txt');
        await writeFile(path, facts.filter((f) => result.text?.includes(f)).join('\n'), 'utf8');
        if ((await readFile(path, 'utf8')) === facts.join('\n')) correct++;
      }
      times.sort((a, b) => a - b);
      console.log({ p50: times[14], p95: times[28], calls, wastedTokens: (calls - 30) * 1520, correct });
      expect(correct).toBe(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  20000,
);

const bulkHistory = Array.from(
  { length: 12000 },
  (_, i) => 'unit=reader index=' + i + ' elapsed_ms=' + i + ' bytes=750 status=OK',
).join('\n');

it('targets retransmitted history even on local append plans, unless individual rows are required', () => {
  const user = (sourceMessageId: string, text: string) => ({
    role: 'user',
    sourceMessageId,
    content: [{ type: 'text', text }],
  });
  const pressure = (old: string, task: string, kind = 'full') =>
    hasPayloadPressure(
      {
        messages: [user('m0', old), user('m1', task)],
        responses: { decision: { kind } },
      } as never,
      'm1' as never,
    );
  expect(pressure(bulkHistory, 'continue')).toBe(true);
  expect(pressure(bulkHistory, 'continue', 'append')).toBe(true);
  expect(pressure('small', bulkHistory)).toBe(false);
  expect(pressure(bulkHistory, '逐行核对之前的日志')).toBe(false);
  expect(pressure(bulkHistory, 'export all raw records')).toBe(false);
});

function payloadFixture(text = bulkHistory, turnId = 'next') {
  const sample = fixture();
  sample.surface.items[0]!.message.content![0]!.text = 'UTF-8 only\n' + text;
  const worker = new BackgroundCompaction();
  const input = { ...sample.input, binding, turnId, contextWindow: 1_000_000, canReadToolResults: false };
  const deps = sample.deps as never;
  worker.warm(deps, input as never, 480_000, 820_000, false, true);
  return {
    ...sample,
    worker,
    input,
    source: () => worker.readyPayload(deps, input as never),
    ready: () => worker.ready(deps, input as never),
  };
}

it('reuses only finished, inexpensive payload reductions and checks the original prefix on commit', async () => {
  const sample = payloadFixture();
  expect(sample.source()).toBeUndefined();
  await sample.prepared;
  expect(sample.source()).toBe('m0');
  expect(sample.result().calls).toBe(1);
  sample.surface.items[0]!.sourceEventId = 'changed';
  expect(await sample.ready()).toMatchObject({ compacted: false, reason: 'stale_candidate' });
  expect(sample.result().text).toBeUndefined();
  expect(sample.source()).toBeUndefined();
});

it('carries a payload reduction across turns without a second summary call', async () => {
  const sample = payloadFixture();
  await sample.prepared;
  sample.worker.finish('a' as never, 'next' as never, true);
  sample.input.turnId = 'followup';
  sample.input.route = { ...route, runId: 'second' } as never;
  expect(sample.source()).toBe('m0');
  expect(await sample.ready()).toMatchObject({ compacted: true, replacedCount: 4 });
  expect(sample.result().calls).toBe(1);
  for (const fact of facts) expect(sample.result().text).toContain(fact);
  expect(sample.source()).toBeUndefined();
});

it.each(['active', 'opaque', 'row constraint', 'small'])(
  'does not dispatch extra summary work for %s input',
  async (reason) => {
    const text =
      reason === 'opaque'
        ? 'raw opaque text '.repeat(50000)
        : reason === 'row constraint'
          ? '逐行处理\n' + bulkHistory
          : reason === 'small'
            ? 'short'
            : bulkHistory;
    const sample = payloadFixture(text, reason === 'active' ? 'old' : 'next');
    await sample.prepared;
    expect(sample.source()).toBeUndefined();
    expect(sample.result().calls).toBe(0);
    expect(await sample.ready()).toBeUndefined();
    sample.worker.close();
  },
);
