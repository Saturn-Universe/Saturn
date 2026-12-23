import { expect, it } from 'vitest';
import { groupSurfaceUnits, type SurfaceItem } from '@saturn-universe/core';
import { prepareAutoCompaction, generateCompactionSummary } from '../packages/runtime/src/compaction.js';
import { binding, capabilities, config, hash } from './fixtures/event-fixtures.js';

const route = {
  kind: 'agent_session',
  workspaceId: 'w',
  sessionId: 's',
  agentSessionId: 'a',
  agentId: 'agent',
  runId: 'r',
} as const;
function history(count: number, prior?: string) {
  const items: SurfaceItem[] = [];
  function add(fields: object, turnId = 'old') {
    const index = items.length;
    items.push({
      active: true,
      orderSeq: index + 1,
      orderPart: 0,
      sourceEventId: 'e' + index,
      message: { ...route, id: 'm' + index, turnId, ...fields },
    } as unknown as SurfaceItem);
  }
  if (prior) add({ role: 'user', content: [{ type: 'text', text: prior }] }, 'prior');
  add({ role: 'user', content: [{ type: 'text', text: 'Preserve the logs. ' + 'Reviewed. '.repeat(500) }] });
  for (let i = 0; i < count; i++) {
    const id = 'read-' + i;
    add({
      role: 'assistant',
      content: [],
      toolCalls: [
        {
          id,
          assistantMessageId: 'm' + items.length,
          toolName: 'read_file',
          toolVersion: '1',
          providerCallId: 'p' + i,
          callIndex: 0,
          arguments: { kind: 'json', value: { path: 'logs/log-' + i + '.txt' } },
        },
      ],
    });
    add({
      role: 'tool',
      result: {
        toolCallId: id,
        effect: 'none',
        outcome: {
          status: 'success',
          content: [{ type: 'text', text: 'diagnostic '.repeat(110) + 'marker-' + i }],
        },
      },
    });
  }
  add({ role: 'assistant', content: [{ type: 'text', text: 'Verified.' }], toolCalls: [] });
  return items;
}
async function local(items: SurfaceItem[]) {
  const tail = history(0).map((item, i) => ({
    ...item,
    orderSeq: items.length + 1 + i,
    sourceEventId: 'tail' + i,
    message: { ...item.message, id: 'tail' + i, turnId: 'next' },
  }));
  const surface = {
    agentSessionId: 'a',
    items: [...items, ...tail],
    groups: [],
    pendingRequestIds: [],
    lastStreamSeq: items.length + 2,
  };
  const response = await prepareAutoCompaction(
    {
      hash,
      surface: { read: async () => surface },
      state: { turn: async () => ({ status: 'completed' }) },
    } as never,
    {
      route,
      turnId: 'next',
      config,
      signal: new AbortController().signal,
      contextWindow: 100000,
      canReadToolResults: true,
      localOnly: true,
      options: { minRecentSteps: 1, tailWindowRatio: 0 },
    } as never,
  );
  if (!response.prepared) throw Error(response.reason);
  return response.candidate.summary;
}
it('keeps a bounded searchable directory across large and repeated local compactions', async () => {
  const items = history(480);
  const summary = await local(items);
  if (process.env.SATURN_DIRECTORY_BENCH === '1') {
    const times: number[] = [];
    for (let i = 0; i < 36; i++) {
      const started = performance.now();
      const result = await local(items);
      const elapsed = performance.now() - started;
      expect(result === summary).toBe(true);
      if (i >= 6) times.push(elapsed);
    }
    times.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        digest: hash(items),
        n: times.length,
        p50Ms: times[14],
        p95Ms: times[28],
        inputBytes: Buffer.byteLength(JSON.stringify(items)),
        summaryBytes: Buffer.byteLength(summary),
        ids: summary.match(/"tool_call_id":"read-/g)?.length,
        lookup: summary.includes('"tool_call_id":"index"'),
      }),
    );
  }
  expect(summary).toContain('logs/log-479.txt');
  expect(summary).not.toContain('marker-');
  expect(Buffer.byteLength(summary.slice(summary.indexOf('Retained results:')))).toBeLessThan(1024);
  expect(summary).toContain('"tool_call_id":"index"');
});
it.each([true, false])(
  'advertises real results only with an enabled reader in generated summaries (%s)',
  async (enabled) => {
    const items = history(2);
    const result = await generateCompactionSummary(
      {
        hash,
        id: () => 'request',
        gateway: {
          describe: async () => ({
            binding,
            capabilities: { ...capabilities, contextWindow: 100000, structuredOutput: false },
          }),
          generate: async () => ({
            finishReason: 'stop',
            toolCalls: [],
            content: [{ type: 'text', text: 'Verified.' }],
            usage: { inputTokens: 1500, outputTokens: 20, accuracy: 'reported' },
          }),
        },
      } as never,
      {
        runId: route.runId,
        turnId: 'next',
        config,
        signal: new AbortController().signal,
        units: groupSurfaceUnits(items),
        canReadToolResults: enabled,
      } as never,
    );
    if (!result.ok) throw Error(result.reason);
    expect(result.summary.includes('read_tool_result')).toBe(enabled);
    expect(result.summary.includes('logs/log-1.txt')).toBe(enabled);
    if (enabled) {
      const { COMPACTION_SUMMARY_MARKER } = await import('@saturn-universe/core');
      const next = await local(history(1, COMPACTION_SUMMARY_MARKER + '\n' + result.summary));
      expect(next.match(/Retained results:/g)).toHaveLength(1);
      expect(next).toContain('Verified.');
    }
  },
);
