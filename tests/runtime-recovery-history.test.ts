import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ENDED_HISTORY_CONTEXT_PREFIX, estimateResponsesInputTokens } from '@saturn-universe/core';
import type { CommandId, RunConfig, SessionId } from '@saturn-universe/core';
import { recoverRuntime } from '@saturn-universe/runtime';
import { config, hash } from './fixtures/event-fixtures.js';
import { callItem, nativeResponse, textItem } from './fixtures/responses-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';

type ProviderInput = {
  type: string;
  role?: string;
  content?: { text: string }[];
  call_id?: string;
};

it('recovers concurrent Runs from a long SQLite history and applies each surviving tool effect once', async () => {
  const jobs = new Map([
    ['recover long history', 2],
    ['recover another session', 3],
    ['expire during downtime', 5],
  ]);
  const initial = new Map<string, ProviderInput[]>();
  const replay = new Map<string, ProviderInput[]>();
  let release!: () => void;
  const bothRecovering = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await runtimeHarness({
    tokenCounter: {
      async estimate({ replay: _replay, ...input }) {
        // The fixture's reported usage is constant, so estimate the actual retained wire input.
        return {
          inputTokens: estimateResponsesInputTokens(input),
          accuracy: 'conservative_estimate',
        };
      },
    },
    async model(body) {
      const inputs = body.input as ProviderInput[];
      const prompt = [...inputs].reverse().find(({ role }) => role === 'user')?.content?.[0]?.text;
      const delta = prompt === undefined ? undefined : jobs.get(prompt);
      if (prompt !== undefined && delta !== undefined) {
        if (inputs.at(-1)?.type !== 'function_call_output') {
          initial.set(prompt, inputs);
          return {
            response: nativeResponse([callItem('counter', JSON.stringify({ delta }), `call_${delta}`)]),
          };
        }
        replay.set(prompt, inputs);
        await bothRecovering;
        return { response: nativeResponse([textItem(`Completed ${prompt}`)]) };
      }
      return { response: nativeResponse([textItem('Recorded history')]) };
    },
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approve the durable counter write' };
      },
    },
  });
  const signal = new AbortController().signal;
  let recovery: Promise<void> | undefined;
  try {
    const { route } = await f.environment.load(f.task.runId);
    const createSession = async (title: string) =>
      (
        (await f.runtime.handler.handle(randomUUID() as CommandId, {
          type: 'session.create',
          workspaceId: route.workspaceId,
          title,
        })) as { sessionId: SessionId }
      ).sessionId;
    const submit = (sessionId: SessionId, prompt: string, runConfig: RunConfig = config) =>
      f.runtime.loop.submit({
        commandId: randomUUID() as CommandId,
        workspaceId: route.workspaceId,
        sessionId,
        content: [{ type: 'text', text: prompt }],
        config: { ...runConfig, compaction: { enabled: false } },
      });
    await f.runtime.loop.drive(f.task.runId, signal);
    const historyCount = 32;
    const historicalPrompt = (index: number) =>
      `History entry ${index}\n${'Archived material. '.repeat(197)}`;
    for (let index = 0; index < historyCount; index++) {
      const run = await submit(route.sessionId, historicalPrompt(index));
      await f.runtime.loop.drive(run.runId, signal);
      expect((await f.store.stateReader.run(run.runId)).status).toBe('completed');
    }

    const live = await submit(route.sessionId, 'recover long history');
    const peer = await submit(await createSession('Other recovery'), 'recover another session');
    const wallTimeMs = 1000;
    const expired = await submit(await createSession('Expired recovery'), 'expire during downtime', {
      ...config,
      limits: { ...config.limits, wallTimeMs },
    });
    const runs = [live, peer, expired];
    await Promise.all(runs.map(({ runId }) => f.runtime.loop.drive(runId, signal)));
    const paused = await Promise.all(runs.map(({ runId }) => f.store.stateReader.run(runId)));
    expect(paused.map(({ status }) => status)).toEqual(['paused', 'paused', 'paused']);
    const calls = await Promise.all(
      runs.map(async ({ turnId }) => {
        const [pending] = await f.store.toolReader.pending(turnId);
        const approval = pending!.approval!.request;
        await f.runtime.executor.resolveApproval(
          {
            approvalId: approval.approvalId,
            toolCallId: pending!.call.id,
            approved: true,
            decidedAt: f.clock.now(),
            decidedBy: 'test',
            reason: 'Approved before shutdown',
          },
          randomUUID() as CommandId,
        );
        return pending!.call.id;
      }),
    );
    expect(BigInt(await f.store.head())).toBeGreaterThan(300n);
    const requestsBeforeRecovery = f.fixture.requests.length;
    f.advance(wallTimeMs);
    expect(f.clock.now()).toBe(paused[2]!.deadlineAt);
    await f.reopen();
    expect(new Set(await f.store.recoverableRuns())).toEqual(new Set(runs.map(({ runId }) => runId)));
    const { agentSessionId } = await f.input(live.runId, live.turnId);
    const surface = await f.store.surfaceReader.read(agentSessionId);
    const storedPrompts = surface.items
      .map(({ message }) => message)
      .flatMap((message) => (message.role === 'user' ? message.content : []))
      .map((part) => hash(part.type === 'text' ? part.text : part));
    expect(storedPrompts).toEqual(
      [
        'Run task',
        ...Array.from({ length: historyCount }, (_, index) => historicalPrompt(index)),
        'recover long history',
      ].map(hash),
    );

    const recover = () =>
      recoverRuntime({
        reader: f.store,
        state: f.store.stateReader,
        environment: f.environment,
        tools: f.store.toolReader,
        executor: f.runtime.executor,
        clock: f.clock,
        hash,
        loop: f.runtime.loop,
      });
    recovery = recover();
    // Neither surviving driver can finish until both have executed the approved tool and replayed its output.
    await Promise.race([
      recovery.then(() => {
        throw new Error('Recovery returned before the two surviving Runs replayed their tool results');
      }),
      expect
        .poll(() => [...replay.keys()].sort(), { timeout: 5000 })
        .toEqual(['recover another session', 'recover long history']),
    ]);
    const longReplay = replay.get('recover long history')!;
    const initialLong = initial.get('recover long history')!;
    expect(
      initialLong.some(({ content }) => content?.[0]?.text?.startsWith(ENDED_HISTORY_CONTEXT_PREFIX)),
    ).toBe(true);
    expect(hash(longReplay.slice(0, -2))).toBe(hash(initialLong));
    for (const [prompt, inputs] of replay) {
      const callId = `call_${jobs.get(prompt)}`;
      expect(inputs.slice(-2)).toMatchObject([
        { type: 'function_call', call_id: callId },
        { type: 'function_call_output', call_id: callId },
      ]);
    }
    release();
    await recovery;

    const finalRuns = await Promise.all(runs.map(({ runId }) => f.store.stateReader.run(runId)));
    expect(finalRuns).toMatchObject([
      {
        status: 'completed',
        toolCallsStarted: 1,
        modelAttempts: 2,
        reservedTokens: 0,
        deadlineAt: paused[0]!.deadlineAt,
      },
      {
        status: 'completed',
        toolCallsStarted: 1,
        modelAttempts: 2,
        reservedTokens: 0,
        deadlineAt: paused[1]!.deadlineAt,
      },
      {
        status: 'failed',
        toolCallsStarted: 0,
        modelAttempts: 1,
        reservedTokens: 0,
        deadlineAt: paused[2]!.deadlineAt,
      },
    ]);
    expect(await f.store.stateReader.turnResult(expired.turnId)).toMatchObject({
      status: 'interrupted',
      reason: 'timeout',
    });
    const attempts = await f.store.toolReader.readMany(calls);
    expect(attempts.map(({ attempts }) => attempts.length)).toEqual([1, 1, 0]);
    expect(f.fixture.requests).toHaveLength(requestsBeforeRecovery + 2);
    const readEffects = () => readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8');
    const effects = await readEffects();
    const entries = effects
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { executionKey: string; delta: number });
    expect(entries.map(({ delta }) => delta).sort()).toEqual([2, 3]);
    expect(new Set(entries.map(({ executionKey }) => executionKey)).size).toBe(2);

    const head = await f.store.head();
    const snapshot = (await f.store.snapshot()).state;
    await f.store.rebuild();
    expect((await f.store.snapshot()).state).toEqual(snapshot);
    await f.reopen();
    await recover();
    expect(await f.store.recoverableRuns()).toEqual([]);
    expect(await f.store.head()).toBe(head);
    expect((await f.store.snapshot()).state).toEqual(snapshot);
    expect(await readEffects()).toBe(effects);
    expect(f.fixture.requests).toHaveLength(requestsBeforeRecovery + 2);
  } finally {
    release();
    if (recovery) await Promise.allSettled([recovery]);
    await f.close();
  }
}, 20_000);
