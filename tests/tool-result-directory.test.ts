import { expect, it } from 'vitest';
import type { ToolBinding, ToolContext } from '@saturn-universe/core';
import { createToolResultReader } from '../apps/runtime-host/src/tool-result.js';
import { toolHarness } from './fixtures/tool-fixtures.js';

it('seeks retained paths in this session after restart and rebuild without exposing arguments or bodies', async () => {
  const binding: ToolBinding = {
    definition: {
      name: 'read_file',
      version: '1',
      description: 'fixture',
      source: { kind: 'builtin' },
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      concurrency: 'parallel',
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      timeoutMs: 5000,
    },
    handler: {
      async invoke() {
        return {
          effect: 'none',
          outcome: { status: 'success', content: [{ type: 'text', text: 'first\nprivate middle\nend' }] },
        };
      },
    },
  };
  const paths = [
    'logs/early.txt',
    'logs\\later.txt',
    '../hidden',
    'C:/user/hidden',
    'logs/.env',
    'logs/hush.txt',
  ];
  const f = await toolHarness({
    bindings: [binding],
    calls: paths.map((path) => ({ name: 'read_file', args: JSON.stringify({ path }) })),
  });
  try {
    await f.executor.executeBatch(f.input);
    await f.reopen();
    await f.store.rebuild();
    const ctx = { ...f.route, signal: f.input.signal } as unknown as ToolContext;
    const read = createToolResultReader(f.store.toolReader, ['hush']).handler;
    const lookup = async (query: string, offset = 0) => {
      const { outcome } = await read.invoke(
        { tool_call_id: 'index', query, line_offset: offset, line_count: 1 },
        ctx,
      );
      expect(outcome.status).toBe('success');
      if (outcome.status !== 'success') throw Error('lookup');
      return outcome;
    };
    const first = await lookup('LOGS\\');
    expect(first).toMatchObject({
      data: { matched_lines: 2, total_lines: 2, next_line_offset: 1 },
      content: [{ text: expect.stringContaining('logs/later.txt') }],
    });
    const second = await lookup('logs/', 1);
    const anchor = (first.data as { index_id: string }).index_id;
    await expect(
      read.invoke({ tool_call_id: anchor, query: 'logs/', line_offset: 1, line_count: 1 }, ctx),
    ).resolves.toMatchObject({ outcome: second });
    expect(second.content).toEqual((await lookup('EARLY.txt')).content);
    const id = JSON.parse((second.content[0] as { text: string }).text).tool_call_id;
    expect(id).toBe(f.toolCalls[0]!.id);
    await expect(
      read.invoke({ tool_call_id: id, line_offset: 1, line_count: 1 }, ctx),
    ).resolves.toMatchObject({ outcome: { content: [{ text: 'private middle' }] } });
    expect(await lookup('read_file')).toMatchObject({ data: { matched_lines: 6 } });
    const all = await read.invoke({ tool_call_id: 'index' }, ctx);
    expect(JSON.stringify(all)).not.toMatch(/hidden|hush|\.env|private middle/);
    const other = { ...ctx, agentSessionId: 'elsewhere' } as ToolContext;
    await expect(read.invoke({ tool_call_id: 'index' }, other)).resolves.toMatchObject({
      outcome: { data: { matched_lines: 0 } },
    });
    await expect(read.invoke({ tool_call_id: id }, other)).resolves.toMatchObject({
      outcome: { status: 'error' },
    });
    const collision = createToolResultReader({
      ...f.store.toolReader,
      read: () => f.store.toolReader.read(id),
    }).handler;
    await expect(collision.invoke({ tool_call_id: 'index' }, ctx)).resolves.toMatchObject({
      outcome: { content: [{ text: expect.stringContaining('private middle') }] },
    });
  } finally {
    await f.close();
  }
});

it('searches across empty index windows with a bounded scan and a stable matching cursor', async () => {
  const calls: number[] = [];
  const controller = new AbortController();
  const context = {
    agentSessionId: 'only-this-session',
    signal: controller.signal,
  } as unknown as ToolContext;
  const reader = {
    read: async () => undefined,
    resultIndex: async (session: string, seq: number) => {
      expect(session).toBe(context.agentSessionId);
      const n = seq === Number.MAX_SAFE_INTEGER ? 8 : seq;
      calls.push(n);
      return {
        entries: [{ id: 'read-' + n, tool: 'read_file', path: n === 6 ? 'src/early.ts' : 'src/recent.ts' }],
        anchor: 'index:' + n + ':1',
        next: 'index:' + (n - 1) + ':1',
      };
    },
  };
  const handler = createToolResultReader(reader as never).handler;
  const lookup = (query: string, tool_call_id = 'index') => handler.invoke({ tool_call_id, query }, context);
  await expect(lookup('EARLY')).resolves.toMatchObject({
    outcome: {
      data: { matched_lines: 1, index_id: 'index:6:1', next_index_id: 'index:5:1' },
      content: [{ text: expect.stringContaining('src/early.ts') }],
    },
  });
  expect(calls.splice(0)).toEqual([8, 7, 6]);
  await lookup('early', 'index:6:1');
  expect(calls.splice(0)).toEqual([6]);
  await expect(lookup('not-found')).resolves.toMatchObject({
    outcome: { data: { matched_lines: 0, next_index_id: 'index:4:1' } },
  });
  expect(calls.splice(0)).toEqual([8, 7, 6, 5]);
  controller.abort();
  await expect(lookup('early')).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
