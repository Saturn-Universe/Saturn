import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { it, expect, vi } from 'vitest';
import { createWorkspaceTools, createHostExecutionBackend } from '@saturn-universe/tools';
import { toolHarness } from '../../../tests/fixtures/tool-fixtures.js';

it.each(['grace', 'late'])('reconciles a cancelled local commit (%s) by original attempt', async (mode) => {
  const bindings = createWorkspaceTools(process.cwd(), false, {
    phase2: true,
    executionBackend: createHostExecutionBackend((cwd) => cwd),
  }).filter((t) => t.definition.name === 'write_file');
  const f = await toolHarness({
    bindings,
    calls: [{ name: 'write_file', args: JSON.stringify({ path: 'file.txt', content: 'test' }) }],
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const link = fs.link;
  const target = path.join(f.root, 'file.txt');
  const spy = vi.spyOn(fs, 'link').mockImplementation(async (src, dest) => {
    if (dest === target) {
      f.controller.abort();
      if (mode === 'late') await gate;
    }
    return link(src, dest);
  });
  syncBuiltinESMExports();
  try {
    const id = f.toolCalls[0]!.id;
    const read = () => f.store.toolReader.read(id);
    await f.executor.executeBatch(f.input);
    if (mode === 'late') {
      expect(await read()).toMatchObject({ status: 'outcome_unknown' });
      release();
    }
    await expect.poll(read, { timeout: 1500 }).toMatchObject({
      status: 'settled',
      attempts: [{ number: 1 }],
      result: { effect: 'applied', outcome: { status: 'success' } },
    });
    expect(await fs.readFile(target, 'utf8')).toBe('test');
    expect(spy.mock.calls.filter(([, dest]) => dest === target)).toHaveLength(1);
    await f.reopen();
    expect(await read()).toMatchObject({
      status: 'settled',
      attempts: [{ number: 1 }],
      result: { effect: 'applied' },
    });
  } finally {
    release();
    spy.mockRestore();
    syncBuiltinESMExports();
    await f.close();
  }
});

// Opt-in real-clock comparison. Run the same file against each built checkout.
if (process.env.SATURN_FILE_CANCEL_BENCH === '1')
  it('measures 30 interrupted file commits', async () => {
    const latencies: number[] = [];
    const outcomes: Record<string, number> = {};
    const bindings = createWorkspaceTools(process.cwd(), false, {
      phase2: true,
      executionBackend: createHostExecutionBackend((cwd) => cwd),
    }).filter((t) => t.definition.name === 'write_file');
    for (let i = 0; i < 30; i++) {
      const f = await toolHarness({
        bindings,
        calls: [{ name: 'write_file', args: JSON.stringify({ path: 'file.txt', content: 'test' }) }],
        logger: { info() {}, error() {} },
      });
      const link = fs.link;
      const target = path.join(f.root, 'file.txt');
      let start = 0;
      let written: Promise<void> | undefined;
      const spy = vi.spyOn(fs, 'link').mockImplementation(async (src, dest) => {
        if (dest !== target) return link(src, dest);
        start = performance.now();
        f.controller.abort();
        written = link(src, dest);
        return written;
      });
      syncBuiltinESMExports();
      try {
        await f.executor.executeBatch(f.input);
        latencies.push(performance.now() - start);
        expect(start).toBeGreaterThan(0);
        await written;
        expect(await fs.readFile(target, 'utf8')).toBe('test');
        const tool = await f.store.toolReader.read(f.toolCalls[0]!.id);
        expect(tool.attempts).toHaveLength(1);
        const status = tool.result?.outcome.status ?? tool.status;
        outcomes[status] = (outcomes[status] ?? 0) + 1;
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
        await f.close();
      }
    }
    latencies.sort((a, b) => a - b);
    await fs.writeFile(
      '.tmp/file-cancellation.json',
      JSON.stringify({ outcomes, p50Ms: latencies[14], p95Ms: latencies[28], latencies }),
    );
  }, 180000);
