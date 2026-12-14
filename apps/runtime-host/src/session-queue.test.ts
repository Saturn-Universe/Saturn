import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SessionId } from '@saturn-universe/core';
import { sessionQueue } from './session-queue.js';

it('persists queue revisions privately per session and rejects stale writes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'saturn-queue-'));
  try {
    vi.stubEnv('SATURN_HOME', path.join(root, 'private'));
    mkdirSync(path.join(root, '.saturn'));
    writeFileSync(path.join(root, '.saturn', 'runtime.sqlite'), 'legacy');
    const cmd = { type: 'session.queue', sessionId: randomUUID() as SessionId } as const;
    const items = [{ id: randomUUID(), text: 'next' }];
    const replace = { revision: sessionQueue(root, cmd).revision, items };
    expect(sessionQueue(root, { ...cmd, replace }).applied).toBe(true);
    expect(sessionQueue(root, { ...cmd, replace: { ...replace, items: [] } })).toMatchObject({
      applied: false,
      items,
    });
    expect(sessionQueue(root, { ...cmd, sessionId: randomUUID() as SessionId }).items).toEqual([]);
    expect(existsSync(path.join(root, '.saturn', 'followups'))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
