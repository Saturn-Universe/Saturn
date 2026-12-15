import { mkdtemp, rm, mkdir, writeFile, rename, link, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import type { ToolPermissionPolicyRequest } from '@saturn-universe/core';
import { localAccess } from './local-access.js';
let home: string;
let root: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'saturn-access-'));
  vi.stubEnv('SATURN_HOME', home);
  root = path.join(home, 'project');
  await mkdir(root);
  await writeFile(path.join(root, 'result.txt'), 'a');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
const request = (tool = 'edit_file') =>
  ({
    runId: 'r',
    policyVersion: 'interactive-default-v2',
    definition: { source: { kind: 'builtin' }, name: tool, effects: 'idempotent_write' },
    resources: [path.join(root, 'result.txt')],
  }) as unknown as ToolPermissionPolicyRequest;
const actor = { sessionId: 's', main: true, mode: 'work@1', isolated: false };
const allow = { decision: 'allow' } as const;
const grant = {
  scope: 'session',
  target: 's',
  mode: 'work@1',
  tool: 'edit_file',
  file: 'result.txt',
  purpose: 'revise report',
  host: true,
} as const;
it('intersects scopes with tools, roles and existing decisions after reopening', () => {
  const policy = localAccess(root);
  expect(policy.inspect()).toBeUndefined();
  expect(policy.restrict(request(), actor, allow)).toEqual(allow);
  policy.set('auto');
  const id = policy.grant(grant);
  const next = localAccess(root);
  expect(next.restrict(request(), actor, allow)).toEqual(allow);
  for (const scope of [{ sessionId: 'other' }, { main: false }, { mode: 'other@1' }])
    expect(next.restrict(request(), { ...actor, ...scope }, allow).decision).toBe('ask');
  for (const decision of ['ask', 'deny'] as const)
    expect(next.restrict(request(), actor, { decision, reason: 'Mode' }).decision).toBe(decision);
  expect(next.restrict(request('shell'), actor, allow).decision).toBe('ask');
  expect(next.revoke(id)).toBe(true);
  expect(policy.restrict(request(), actor, allow).decision).toBe('ask');
  expect(policy.inspect()?.grants).toHaveLength(0);
  expect(policy.inspect(true)?.grants).toHaveLength(1);
  policy.set('read-only');
  expect(policy.restrict(request(), actor, allow).decision).toBe('deny');
  policy.set('full');
  expect(policy.restrict(request('shell'), actor, allow).decision).toBe('ask');
});
it('invalidates a file grant when its target changes and refuses aliases', async () => {
  const store = localAccess(root);
  store.set('auto');
  store.grant({ ...grant, scope: 'run', target: 'r' });
  expect(store.restrict(request(), actor, allow)).toEqual(allow);
  const target = path.join(root, 'result.txt');
  await rename(target, target + '.old');
  await writeFile(target, 'new');
  expect(store.restrict(request(), actor, allow).decision).toBe('ask');
  await link(target, target + '.link');
  expect(() => store.grant(grant)).toThrow();
  expect(store.restrict(request(), actor, allow).decision).toBe('deny');
  expect(await readFile(target, 'utf8')).toBe('new');
});
it('separates host and isolated paths, and revokes grants on profile changes', async () => {
  const store = localAccess(root);
  store.set('auto');
  store.grant({ ...grant, scope: 'workspace', target: '.', host: false });
  const copy = path.join(home, 'copy');
  await mkdir(copy);
  const req = { ...request(), resources: [path.join(copy, 'result.txt')] };
  const sandbox = { ...actor, isolated: true, sandboxRoot: () => copy };
  expect(store.restrict(req, sandbox, allow)).toEqual(allow);
  expect(store.restrict(request(), actor, allow).decision).toBe('ask');
  store.set('read-only');
  store.set('auto');
  expect(store.restrict(req, sandbox, allow).decision).toBe('ask');
});
