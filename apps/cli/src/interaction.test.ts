import { it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Drafts } from './drafts.js';
import { FileCheckpoint, workingDiff } from './file-checkpoint.js';
import { followUps } from './follow-ups.js';

vi.mock('./host-command.js', () => {
  let queue = { revision: 'empty', items: [] as { id: string; text: string }[] };
  return {
    sendHostCommand: async (_: string, { replace }: { replace?: typeof queue }) => {
      const applied = replace?.revision === queue.revision;
      if (replace && applied) queue = { revision: crypto.randomUUID(), items: replace.items };
      return { ...queue, applied };
    },
  };
});

it('makes a pending write reversible and never claims a different prompt after a lost race', async () => {
  const a = followUps('workspace', 's'),
    b = followUps('workspace', 's');
  const write = a.add({ id: 'first', text: 'cancel' });
  expect(a.list()[0]?.text).toBe('cancel');
  const remove = a.remove('first');
  await write;
  expect(await remove).toBe(true);
  await Promise.all([b.refresh(), a.refresh()]);
  await Promise.all([a.add({ id: 'a', text: 'alpha' }), b.add({ id: 'b', text: 'beta' })]);
  await a.refresh();
  await a.first('b');
  await b.refresh();
  const claims = await Promise.all([a.take(), b.take()]);
  expect(claims.filter(Boolean)).toEqual(['beta']);
  expect(await b.refresh()).toEqual([{ id: 'a', text: 'alpha' }]);
});

it('keeps folded content across undo and stash without altering literal text', () => {
  const d = new Drafts();
  const paste = '示例\n'.repeat(12);
  const token = d.fold(paste);
  expect(d.expand(token)).toBe(paste);
  d.swap(token, token.length);
  d.prune('');
  expect(d.expand(d.swap('', 0).text)).toBe(paste);
  d.remember(token, token.length);
  expect(d.removePaste('a' + token, 1, false)?.text).toBe('a');
  expect(d.expand(d.undo()!.text)).toBe(paste);
  d.prune('');
  expect(d.expand(token)).toBe(token);
});

it('restores pre-run working bytes and preserves subsequent edits and new files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'saturn-undo-'));
  const put = (name: string, text: string) => writeFileSync(path.join(root, name), text);
  const get = (name: string) => readFileSync(path.join(root, name), 'utf8');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    put('a', 'base');
    put('b', 'base');
    put('binary', 'bin\0');
    execFileSync('git', ['add', '.'], { cwd: root });
    put('a', 'my local edit');
    const files = new FileCheckpoint();
    expect(await files.capture(root)).toEqual({ count: 2, skipped: 1 });
    files.start();
    put('a', 'a much longer generated change');
    put('b', 'run');
    put('c', 'new');
    await files.finish();
    put('b', 'later');
    expect(await workingDiff(root)).toContain('later');
    expect(await files.undo()).toEqual({ restored: ['a'], skipped: ['b'] });
    expect([get('a'), get('b'), get('c')]).toEqual(['my local edit', 'later', 'new']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
