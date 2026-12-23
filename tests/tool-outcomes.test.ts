import { it, expect, vi } from 'vitest';
import path from 'node:path';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { Sqlite } from '../packages/storage/src/driver.js';

it.each(['denied', 'rejected', 'cancelled', 'failed', 'success', 'unknown'] as const)(
  'queries %s independently of tool lifecycle',
  async (outcome) => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const f = await toolHarness({
      logger,
      ...(outcome === 'denied'
        ? {
            policy: {
              async evaluate() {
                return { decision: 'deny' as const, reason: 'test denial' };
              },
            },
          }
        : {}),
      ...(outcome === 'rejected' ? { calls: [{ name: 'undeclared', args: '{}' }] } : {}),
    });
    try {
      const db = new Sqlite(path.join(f.root, 'runtime.sqlite'), { readonly: true });
      try {
        const query = db.prepare('SELECT status,outcome FROM tool_call_outcomes');
        expect(query.get()).toEqual({ status: 'requested', outcome: null });
        if (outcome === 'cancelled') f.controller.abort();
        if (outcome === 'failed' || outcome === 'unknown') {
          const { handler } = await f.registry.resolve('counter', '1');
          vi.spyOn(handler, 'invoke').mockResolvedValue({
            effect: outcome === 'unknown' ? 'unknown' : 'none',
            outcome: { status: 'error', error: { code: 'TEST', message: 'failed', retryable: false } },
          });
        }
        await f.executor.executeBatch(f.input);
        if (outcome === 'unknown') expect(query.get()).toMatchObject({ outcome });
        else expect(query.get()).toEqual({ status: 'settled', outcome });
        if (outcome === 'rejected')
          expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ requestedName: 'undeclared', reason: 'missing_frozen_definition' }),
            expect.any(String),
          );
      } finally {
        db.close();
      }
    } finally {
      await f.close();
    }
  },
);
