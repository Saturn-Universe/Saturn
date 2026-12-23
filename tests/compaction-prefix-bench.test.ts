import { expect, it } from 'vitest';
import { selectSafeCompactionPrefix, type SessionSurface } from '@saturn-universe/core';

// Synthetic step count matches the incident. This measures prefix selection only.
it.skipIf(!process.env.SATURN_COMPACTION_BENCH)(
  'selects a paired prefix across 97 turns and 3447 steps',
  { timeout: 90000 },
  () => {
    const items: unknown[] = [];
    const groups = [];
    const text = (value: string) => [{ type: 'text', text: value }];
    for (let turn = 0; turn < 97; turn++) {
      const turnId = String(turn);
      function add(id: string, message: object) {
        items.push({ active: true, sourceEventId: id, message: { id, turnId, ...message } });
      }
      add('u' + turn, {
        role: 'user',
        content: text('Export report.txt from the latest build. Keep existing files.'),
      });
      for (let j = 0; j < (turn < 52 ? 35 : 34); j++) {
        const id = turn + '-' + j;
        const path = turn < 95 ? '/old/report.txt' : '/out/report.txt';
        groups.push({ complete: true, assistantMessageId: 'a' + id, callIds: [id] });
        add('a' + id, {
          role: 'assistant',
          content: [],
          toolCalls: [{ id, toolName: 'read_file', arguments: { kind: 'json', value: { path } } }],
        });
        add('r' + id, {
          role: 'tool',
          result: {
            toolCallId: id,
            outcome: { status: 'success', content: text('Docker output in ' + path) },
          },
        });
      }
      add('s' + turn, { role: 'assistant', content: text('Pending review'), toolCalls: [] });
    }
    expect(groups.length + 97).toBe(3447);
    const surface = { items, groups, pendingRequestIds: [] } as unknown as SessionSurface;
    const samples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      const prefix = selectSafeCompactionPrefix(surface, { minRecentSteps: 35, tailWindowRatio: 0 });
      samples.push(performance.now() - start);
      expect(prefix?.items.length).toBe(items.length - 69);
      expect(prefix?.splitsLastTurn).toBe(true);
      expect(prefix?.items.at(-1)?.message.id).toBe('u96');
    }
    samples.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        steps: 3447,
        turns: 97,
        paired: groups.length,
        samples: samples.length,
        p50: samples[14],
        p95: samples[28],
      }),
    );
  },
);
