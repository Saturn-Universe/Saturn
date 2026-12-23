import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { COMPACTION_SUMMARY_MARKER } from '@saturn-universe/core';
import { createWorkspaceTools, createHostExecutionBackend } from '@saturn-universe/tools';
import { config } from './fixtures/event-fixtures.js';
import { callItem, nativeResponse, textItem } from './fixtures/responses-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';

// Loopback model fixture, real runtime, SQLite journal and host file tool.
// The output depends on facts in the wire history, including a path update in the protected tail.
it.skipIf(!process.env.SATURN_EXPORT_BENCH)(
  'exports to the corrected host path after context pressure',
  { timeout: 180000 },
  async () => {
    const n = Number(process.env.SATURN_EXPORT_BENCH);
    expect(Number.isSafeInteger(n) && n > 0).toBe(true);
    const first: number[] = [],
      total: number[] = [];
    let summaries = 0,
      correct = 0;
    const constraint = 'UTF-8 only, pending review';
    const latest = 'latest/report.txt';
    const expected = '报告 · pending review';
    for (let i = 0; i < n; i++) {
      let phase = 0,
        started = 0;
      const f = await runtimeHarness({
        bindings: createWorkspaceTools(process.cwd(), false, {
          phase2: true,
          executionBackend: createHostExecutionBackend((cwd) => cwd),
        }).filter((t) => t.definition.name === 'write_file'),
        config: {
          ...config,
          compaction: { enabled: true, minRecentSteps: 1, tailWindowRatio: 0, thresholdRatio: 0.7 },
        },
        tokenCounter: {
          async estimate({ responses }) {
            const pressured =
              phase === 2 && !JSON.stringify(responses.fullInput).includes(COMPACTION_SUMMARY_MARKER);
            return { inputTokens: pressured ? 26000 : 1000, accuracy: 'conservative_estimate' };
          },
        },
        model(body) {
          const wire = JSON.stringify(body);
          if (wire.includes('You are compacting earlier conversation history')) {
            summaries++;
            const sections = [
              { source: 1, summary: wire.includes(constraint) ? constraint : 'missing constraint' },
              { source: 2, summary: 'Run task.' },
            ];
            return { delayMs: 50, response: nativeResponse([textItem(JSON.stringify({ sections }))]) };
          }
          switch (phase++) {
            case 0:
              return {
                response: nativeResponse([
                  textItem(constraint + '\nDocker output report.txt\n' + 'build progress\n'.repeat(220)),
                ]),
              };
            case 1:
              return {
                response: nativeResponse([
                  textItem('Path correction: write to ' + latest + ' and leave the existing file untouched.'),
                ]),
              };
            case 2: {
              first.push(performance.now() - started);
              const content = wire.includes(constraint) ? expected : 'missing constraint';
              const target = wire.includes(latest) ? latest : 'wrong.txt';
              return {
                response: nativeResponse([callItem('write_file', JSON.stringify({ path: target, content }))]),
              };
            }
            default:
              return { response: nativeResponse() };
          }
        },
      });
      try {
        await writeFile(path.join(f.root, 'report.txt'), 'original', 'utf8');
        const signal = new AbortController().signal;
        await f.runtime.loop.drive(f.task.runId, signal);
        await f.runtime.loop.drive((await f.submit()).runId, signal);
        expect(phase).toBe(2);
        started = performance.now();
        const next = await f.submit();
        await f.runtime.loop.drive(next.runId, signal);
        total.push(performance.now() - started);
        expect((await f.store.stateReader.run(next.runId)).status).toBe('completed');
        expect(phase).toBe(4);
        expect(await readFile(path.join(f.root, latest), 'utf8')).toBe(expected);
        expect(await readFile(path.join(f.root, 'report.txt'), 'utf8')).toBe('original');
        correct++;
      } finally {
        await f.close();
      }
    }
    const quantiles = (times: number[]) => {
      times.sort((a, b) => a - b);
      return { p50: times[Math.ceil(n * 0.5) - 1], p95: times[Math.ceil(n * 0.95) - 1] };
    };
    console.log(JSON.stringify({ samples: { first, total } }));
    console.log(
      JSON.stringify({ correct, summaries, firstMainRequest: quantiles(first), completed: quantiles(total) }),
    );
  },
);
