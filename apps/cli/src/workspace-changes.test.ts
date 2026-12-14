import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { changedFiles, fileDiff, fileListEnabled } from './workspace-changes.js';

it('allows mode and local overrides independently of timeline review', () => {
  expect(fileListEnabled(undefined, undefined)).toBe(true);
  expect(fileListEnabled('coding@1', undefined)).toBe(true);
  expect(fileListEnabled('ctf@1', undefined)).toBe(false);
  const mode = {
    ref: 'ctf@1',
    displayName: 'CTF',
    description: 'test',
    remoteWrite: false,
    diffSidebar: true,
  } as const;
  expect(fileListEnabled(mode.ref, mode)).toBe(true);
  expect(fileListEnabled(mode.ref, mode, '0')).toBe(false);
  expect(fileListEnabled('other@1', mode)).toBe(false);
});
it('scopes staged, unstaged, binary and untracked paths to the workspace and treats pathspecs literally', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saturn-git-')),
    dir = join(root, 'sub');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      { cwd: root, stdio: 'pipe' },
    );
  const signal = new AbortController().signal;
  try {
    mkdirSync(dir);
    git('init', '-q');
    for (const name of ['[a].ts', 'a.ts', 'out.bin']) writeFileSync(join(dir, name), 'old\n');
    git('add', '.');
    expect(await changedFiles(dir, signal)).toHaveLength(3);
    git('commit', '-qm', 'initial');
    writeFileSync(join(dir, 'a.ts'), 'unrelated\n');
    git('add', '.');
    writeFileSync(join(dir, '[a].ts'), 'new\n');
    writeFileSync(join(dir, 'out.bin'), Buffer.from([0, 3, 1]));
    writeFileSync(join(dir, '未跟踪.ts'), 'private\n');
    writeFileSync(join(root, 'outside'), 'outside');
    const files = await changedFiles(dir, signal);
    expect(files).toHaveLength(4);
    expect(files).toContainEqual({ path: '未跟踪.ts', kind: 'untracked' });
    expect(files).toContainEqual({ path: 'out.bin', kind: 'binary' });
    const file = files.find((f) => f.path === '[a].ts')!;
    expect(file).toMatchObject({ added: 1, removed: 1 });
    const patch = await fileDiff(dir, file, signal);
    expect(patch).toContain('+new');
    expect(patch).not.toContain('unrelated');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
