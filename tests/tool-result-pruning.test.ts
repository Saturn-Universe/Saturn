import { expect, it } from 'vitest';
import {
  createBuiltinProviders,
  createContextComposer,
  createHistoryBuilder,
} from '@saturn-universe/context';
import type { ToolBinding, ToolContext } from '@saturn-universe/core';
import { responsesCodecs } from '@saturn-universe/model';
import { createToolResultReader } from '../apps/runtime-host/src/tool-result.js';
import { persistToolResultPruning } from '../packages/runtime/src/tool-result-pruning.js';
import { hash } from './fixtures/event-fixtures.js';
import { toolHarness } from './fixtures/tool-fixtures.js';

it('retains only useful tool pruning across restart and rebuild while preserving the original result', async () => {
  const middle = 'original middle survives in retained output';
  const large = 'start\n' + 'a'.repeat(6000) + middle + 'b'.repeat(6000) + '\nend';
  const binding: ToolBinding = {
    definition: {
      name: 'output',
      version: '1',
      description: 'Read fixture output',
      source: { kind: 'builtin' },
      inputSchema: { type: 'object', properties: { large: { type: 'boolean' } } },
      concurrency: 'parallel',
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      timeoutMs: 5000,
    },
    handler: {
      async invoke(args) {
        const text = (args as { large?: boolean }).large ? large : 'short result';
        return { effect: 'none', outcome: { status: 'success', content: [{ type: 'text', text }] } };
      },
    },
  };
  const f = await toolHarness({
    bindings: [binding],
    calls: [
      { name: 'output', args: '{"large":true}' },
      { name: 'output', args: '{}' },
    ],
  });
  const contextWindow = 64000;
  const prune = (
    presentToolResult?: (
      result: import('@saturn-universe/core').ToolResult,
    ) => import('@saturn-universe/core').ToolOutcome,
  ) =>
    persistToolResultPruning(
      { surface: f.store.surfaceReader, journal: f.journal },
      {
        route: f.route,
        contextWindow,
        signal: f.input.signal,
        options: { minRecentSteps: 0, tailWindowRatio: 0 },
        ...(presentToolResult ? { presentToolResult } : {}),
      },
    );
  const assemble = async () => {
    const { config } = await f.environment.load(f.task.runId);
    const composer = createContextComposer({
      reader: f.store.contextReader,
      describe: f.model.gateway,
      hash,
      builder: createHistoryBuilder({
        hash,
        codecs: responsesCodecs,
        counter: {
          async estimate({ responses }) {
            return {
              inputTokens: Math.ceil(JSON.stringify(responses.fullInput).length / 4),
              accuracy: 'conservative_estimate',
            };
          },
        },
      }),
      providers: createBuiltinProviders(await f.registry.specs(config)),
      desiredOutputTokens: 100,
    });
    return composer.assemble({ ...f.route, config, turnId: f.task.turnId, signal: f.input.signal });
  };
  try {
    const headWhilePending = await f.store.head();
    await expect(prune()).resolves.toEqual({ changed: false, prunedCalls: 0 });
    const id = f.toolCalls[0]!.id;
    const surface = () => f.store.surfaceReader.read(f.route.agentSessionId);
    await expect(
      f.journal.append('invalid-pending-prune', [
        f.journal.event('surface.tool_results_pruned', f.route, {
          expectedSurfaceSeq: (await surface()).lastStreamSeq,
          toolCallIds: [id],
          imageCallIds: [],
        }),
      ]),
    ).rejects.toMatchObject({ code: 'RUN_BLOCKED' });
    expect(await f.store.head()).toBe(headWhilePending);
    await f.executor.executeBatch(f.input);
    const initial = await assemble();
    expect(JSON.stringify(initial.responses.fullInput)).toContain(middle);
    const headWithRawResults = await f.store.head();
    await expect(
      prune(() => ({ status: 'success', content: [{ type: 'text', text: 'already short' }] })),
    ).resolves.toEqual({ changed: false, prunedCalls: 0 });
    expect(await f.store.head()).toBe(headWithRawResults);
    await expect(prune()).resolves.toEqual({ changed: true, prunedCalls: 1 });
    const prunedHead = await f.store.head();
    expect(await f.store.stateReader.modelAttempts(f.task.turnId)).toHaveLength(1);

    await f.reopen();
    expect(await surface()).toMatchObject({ prunedToolCallIds: [id], throughPosition: prunedHead });
    await f.store.rebuild();
    expect(await surface()).toMatchObject({ prunedToolCallIds: [id], throughPosition: prunedHead });
    const trimmed = await assemble();
    expect(trimmed.responses.prunedToolCallIds).toEqual([id]);
    expect(JSON.stringify(trimmed.responses.fullInput)).not.toContain(middle);
    expect(JSON.stringify(trimmed.responses.fullInput)).toContain('short result');
    expect(trimmed.estimate.inputTokens).toBeLessThan(initial.estimate.inputTokens);
    const read = createToolResultReader(f.store.toolReader).handler;
    await expect(
      read.invoke({ tool_call_id: id, max_bytes: 32768 }, {
        ...f.route,
        signal: f.input.signal,
      } as unknown as ToolContext),
    ).resolves.toMatchObject({ outcome: { status: 'success', content: [{ text: large }] } });
    await expect(prune()).resolves.toEqual({ changed: false, prunedCalls: 0 });
    expect(await f.store.head()).toBe(prunedHead);
  } finally {
    await f.close();
  }
});
