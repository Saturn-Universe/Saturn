import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  TokenEstimateCalibration,
  groupSurfaceUnits,
  estimateResponsesInputTokens,
} from '@saturn-universe/core';
import type {
  CommandId,
  SessionId,
  ModelGateway,
  ModelRequest,
  ModelResponse,
  SurfaceItem,
  Usage,
} from '@saturn-universe/core';
import { generateCompactionSummary } from '../packages/runtime/src/compaction.js';
import { config, hash, binding, capabilities } from './fixtures/event-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { inProcessModelFixture, nativeResponse } from './fixtures/responses-fixtures.js';

const raw = { inputTokens: 428825, accuracy: 'conservative_estimate' } as const;
const usage: Usage = {
  inputTokens: 489929,
  outputTokens: 10,
  cachedInputTokens: 200000,
  accuracy: 'reported',
};

it('isolates real observations by binding, expires samples and never adds cached input again', () => {
  let now = 0;
  const c = new TokenEstimateCalibration(hash, () => now);
  const estimate = () => c.adjustment(config.model, binding)(raw.inputTokens);
  expect(estimate()).toBe(raw.inputTokens);
  c.observe(config.model, binding, 'g', 'input', raw, usage);
  expect(estimate()).toBe(usage.inputTokens);
  for (const changed of [
    { profileRevision: 'new' },
    { credentialScopeRef: 'new' },
    { endpointFingerprint: 'new' },
    { capabilityDigest: 'new' },
  ])
    expect(c.adjustment(config.model, { ...binding, ...changed })(raw.inputTokens)).toBe(raw.inputTokens);
  for (const changed of [{ providerId: 'new' }, { modelId: 'new' }, { providerSnapshot: 'new' }])
    expect(c.adjustment({ ...config.model, ...changed }, binding)(raw.inputTokens)).toBe(raw.inputTokens);
  expect(c.adjustment(config.model, binding)(300)).toBe(300);
  now = 1799999;
  c.observe(config.model, binding, 'g', 'other', raw, { ...usage, inputTokens: 300000 });
  c.observe(config.model, binding, 'retry', 'input', raw, { ...usage, inputTokens: 300000 });
  expect(estimate()).toBe(usage.inputTokens);
  now++;
  expect(estimate()).toBe(raw.inputTokens);
});

it('rejects anomalous reports, limits sparse evidence and keeps the conservative floor', () => {
  const c = new TokenEstimateCalibration(hash);
  const estimate = () => c.adjustment(config.model, binding)(10000);
  const obs = (i: number, count: number, patch: Partial<Usage> = {}) =>
    c.observe(
      config.model,
      binding,
      String(i),
      String(i),
      { ...raw, inputTokens: 10000 },
      { ...usage, cachedInputTokens: 0, inputTokens: count, ...patch },
    );
  for (const count of [0, -1, NaN, Infinity, 12.5, 300000]) obs(0, count);
  obs(1, 11500, { accuracy: 'estimated' });
  obs(2, 11500, { cachedInputTokens: 12000 });
  c.observe(config.model, binding, '3', '3', { ...raw, accuracy: 'tokenizer' }, usage);
  expect(estimate()).toBe(10000);
  obs(4, 17000);
  expect(estimate()).toBe(11500);
  obs(5, 16500);
  obs(6, 16000);
  expect(estimate()).toBe(12500);
  for (let i = 7; i < 16; i++) obs(i, 7500);
  expect(estimate()).toBe(10000);
});

it('retains a recent comparable long prompt correction across shorter summaries', () => {
  const c = new TokenEstimateCalibration(hash);
  c.observe(
    config.model,
    binding,
    'long',
    'long',
    { ...raw, inputTokens: 800000 },
    { ...usage, inputTokens: 904000 },
  );
  for (let i = 0; i < 5; i++)
    c.observe(
      config.model,
      binding,
      String(i),
      String(i),
      { ...raw, inputTokens: 20000 },
      { ...usage, cachedInputTokens: 0, inputTokens: 19000 },
    );
  const adjust = c.adjustment(config.model, binding);
  expect(adjust(922262)).toBe(Math.ceil(922262 * 1.13));
  expect(adjust(20000)).toBe(20000);
});

it('learns a temporary rejection bound per model, binding and replay mode without changing token counts', () => {
  let now = 0;
  const c = new TokenEstimateCalibration(hash, () => now);
  const threshold = () => c.rejectionThreshold(config.model, binding, false);
  for (const size of [100, NaN, Infinity]) c.observeOverflow(config.model, binding, false, size);
  expect(threshold()).toBe(Infinity);
  for (const size of [820000, 667000, 750000]) c.observeOverflow(config.model, binding, false, size);
  c.observeAcceptance(config.model, binding, false, 532000);
  expect(threshold()).toBe(633650);
  expect(c.adjustment(config.model, binding)(667000)).toBe(667000);
  expect(c.rejectionThreshold(config.model, binding, true)).toBe(Infinity);
  expect(c.rejectionThreshold({ ...config.model, modelId: 'other' }, binding, false)).toBe(Infinity);
  expect(c.rejectionThreshold(config.model, { ...binding, profileId: 'other' }, false)).toBe(Infinity);
  c.observeAcceptance(config.model, binding, false, 667000);
  expect(threshold()).toBe(Infinity);
  c.observeOverflow(config.model, binding, false, 667000);
  now += 30 * 60000;
  expect(threshold()).toBe(Infinity);
});

async function replay(
  contextWindow: number,
  count: number,
  firstEstimate: number = raw.inputTokens,
  reported = usage.inputTokens,
  rejectFirst = false,
) {
  const model = await inProcessModelFixture(nativeResponse());
  let estimate = firstEstimate;
  let rejected = false;
  const gateway: ModelGateway = {
    ...model.gateway,
    async describe(ref) {
      const result = await model.gateway.describe(ref);
      return { ...result, capabilities: { ...result.capabilities, contextWindow } };
    },
    async execute(req, opts) {
      if (rejectFirst && !rejected) {
        rejected = true;
        throw {
          error: { code: 'context_overflow', message: 'Rejected', retryable: false, outcomeUnknown: false },
        };
      }
      const response = await model.gateway.execute(req, opts);
      return { ...response, usage: { ...usage, inputTokens: reported } };
    },
  };
  const runConfig = {
    ...config,
    limits: { ...config.limits, maxTotalTokens: 2_000_000 },
    compaction: { thresholdTokens: 470000, prewarm: false, thresholdRatio: 0.99, headroomRatio: 0 },
  };
  const f = await runtimeHarness({
    providerGateway: gateway,
    config: runConfig,
    tokenCounter: { estimate: async () => ({ ...raw, inputTokens: estimate }) },
  });
  const events = [];
  try {
    const { workspaceId } = await f.input();
    for (let i = 0; i <= count; i++) {
      const session = (await f.runtime.handler.handle(randomUUID() as CommandId, {
        type: 'session.create',
        workspaceId,
        title: 'calibration-' + i,
      })) as { sessionId: SessionId };
      const task = await f.runtime.loop.submit({
        commandId: randomUUID() as CommandId,
        workspaceId,
        sessionId: session.sessionId,
        content: [{ type: 'text', text: 'Offline fixture ' + i }],
        config: runConfig,
      });
      await f.runtime.loop.drive(task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(task.runId)).status).toBe(
        rejectFirst && !i ? 'failed' : 'completed',
      );
      const attempts = await f.store.stateReader.modelAttempts(task.turnId);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.request.budget.estimatedInputTokens).toBe(estimate);
      estimate = raw.inputTokens;
      const stream = await f.store.readStream({ kind: 'run', id: task.runId }, 0, 100);
      const start = stream.find((e) => e.type === 'compaction.started');
      if (i === 0) expect(start).toBeUndefined();
      else events.push(start?.payload);
    }
    return events;
  } finally {
    await f.close();
  }
}

it('trims optional history before repeating a rejected append across independent runs', async () => {
  const model = await inProcessModelFixture(nativeResponse());
  const calls: ModelRequest[] = [];
  const gateway: ModelGateway = {
    ...model.gateway,
    async describe(ref) {
      const info = await model.gateway.describe(ref);
      return { ...info, capabilities: { ...info.capabilities, contextWindow: 640000 } };
    },
    async execute(req, opts) {
      calls.push(req);
      if (req.budget.estimatedInputTokens >= 450000)
        throw {
          error: { code: 'context_overflow', message: 'Rejected', retryable: false, outcomeUnknown: false },
        };
      return model.gateway.execute(req, opts);
    },
  };
  const runConfig = {
    ...config,
    limits: { ...config.limits, maxTotalTokens: 2_000_000 },
    compaction: { thresholdTokens: 470000, prewarm: false },
  };
  const f = await runtimeHarness({
    providerGateway: gateway,
    config: runConfig,
    tokenCounter: {
      estimate: async ({ responses }) => ({
        ...raw,
        inputTokens:
          JSON.stringify(responses.fullInput).includes('older') &&
          JSON.stringify(responses.fullInput).includes('required')
            ? 450000
            : 200000,
      }),
    },
  });
  try {
    const { workspaceId } = await f.input();
    for (let i = 0; i < 2; i++) {
      const { sessionId } = (await f.runtime.handler.handle(randomUUID() as CommandId, {
        type: 'session.create',
        workspaceId,
        title: 'learn-append-' + i,
      })) as { sessionId: SessionId };
      for (const text of ['older', 'required']) {
        const task = await f.runtime.loop.submit({
          commandId: randomUUID() as CommandId,
          workspaceId,
          sessionId,
          content: [{ type: 'text', text }],
          config: runConfig,
        });
        await f.runtime.loop.drive(task.runId, new AbortController().signal);
        expect((await f.store.stateReader.run(task.runId)).status).toBe(
          !i && text === 'required' ? 'failed' : 'completed',
        );
      }
    }
    expect(calls[1]!.responses.decision.kind).toBe('append');
    expect(calls.map((c) => c.budget.estimatedInputTokens)).toEqual([200000, 450000, 200000, 200000]);
    expect(JSON.stringify(calls.at(-1)!.responses.fullInput)).toContain('required');
  } finally {
    await f.close();
  }
});

it('uses a definite overflow below the soft threshold to protect the next independent request', async () => {
  const [event] = await replay(640000, 1, 450000, usage.inputTokens, true);
  expect(event).toMatchObject({
    trigger: 'budget',
    estimatedInputTokens: raw.inputTokens,
    thresholdTokens: 427500,
  });
});

it('applies reported usage to a later independent request before the soft trigger', async () => {
  const count = process.env.SATURN_CALIBRATION_BENCH === '1' ? 30 : 1;
  const events = await replay(640000, count);
  const effective = events.map((event) => event?.estimatedInputTokens ?? raw.inputTokens);
  console.log({
    raw: raw.inputTokens,
    actual: usage.inputTokens,
    samples: count,
    triggered: events.filter(Boolean).length,
    meanAbsoluteError: effective.reduce((n, v) => n + Math.abs(usage.inputTokens - v), 0) / count,
  });
  expect(events).toEqual(
    Array.from({ length: count }, () =>
      expect.objectContaining({
        trigger: 'threshold',
        estimatedInputTokens: usage.inputTokens,
        thresholdTokens: 470000,
      }),
    ),
  );
}, 60000);

it('attempts hard reduction for a predicted overflow and still admits a sole new prompt', async () => {
  const [event] = await replay(460000, 1, 400000, 445000);
  expect(event).toMatchObject({
    trigger: 'budget',
    estimatedInputTokens: Math.ceil((raw.inputTokens * 445000) / 400000),
  });
});

it('ignores usage above the entire model window instead of escalating subsequent prompts', async () => {
  const [event] = await replay(460000, 1);
  expect(event).toBeUndefined();
});

it('preflights and reserves the same corrected estimate without feeding it back as raw input', async () => {
  const c = new TokenEstimateCalibration(hash);
  c.observe(config.model, binding, 'prior', 'prior', raw, usage);
  const calls: ModelRequest[] = [];
  const units = groupSurfaceUnits(
    Array.from({ length: 4 }, (_, i) => ({
      active: true,
      sourceEventId: 'event' + i,
      message: {
        role: 'user',
        id: 'm' + i,
        turnId: 'same',
        content: [{ type: 'text', text: 'material '.repeat(1000) + i }],
      },
    })) as unknown as SurfaceItem[],
  );
  const gateway = {
    describe: async () => ({
      binding,
      capabilities: { ...capabilities, structuredOutput: false, contextWindow: 18000 },
    }),
    generate: async (req: ModelRequest) => {
      calls.push(req);
      return {
        requestId: req.id,
        usage: { ...usage, cachedInputTokens: 0, inputTokens: req.budget.estimatedInputTokens },
        content: [{ type: 'text', text: 'Handoff' }],
        finishReason: 'stop',
        toolCalls: [],
      } as unknown as ModelResponse;
    },
  } as unknown as ModelGateway;
  const input = {
    runId: 'run' as ModelRequest['runId'],
    turnId: 'turn' as ModelRequest['turnId'],
    config,
    units,
    signal: new AbortController().signal,
  };
  const d = { hash, id: randomUUID, gateway };
  const standard = await generateCompactionSummary(d, input);
  const corrected = await generateCompactionSummary(d, { ...input, calibration: c });
  expect(standard).toMatchObject({ ok: true, plan: { halvings: 0 } });
  expect(corrected).toMatchObject({ ok: true, plan: { halvings: 1 } });
  const req = calls[1]!;
  expect(req.budget.estimatedInputTokens).toBe(
    Math.ceil((estimateResponsesInputTokens(req) * usage.inputTokens) / raw.inputTokens),
  );
  expect(req.budget.reservedTotalTokens).toBeLessThanOrEqual(18000);
  expect(c.adjustment(config.model, binding)(10000)).toBe(
    Math.ceil((10000 * usage.inputTokens) / raw.inputTokens),
  );
});
