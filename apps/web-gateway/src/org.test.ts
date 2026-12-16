import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import WebSocket from 'ws';
import { OrgStore } from './org-store.js';
import { TaskStore } from './task-store.js';
import { startGateway } from './server.js';
import { gatewayUrl } from './state.js';

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function fixture(withTasks = false) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-org-')));
  cleanup.push(() => rm(folder, { force: true, recursive: true }));
  const root = path.join(folder, 'workspace');
  await mkdir(root);
  const store = await OrgStore.open(folder, true);
  cleanup.push(() => store.close());
  const initial = await store.initialize('Saturn Team', 'admin', root);
  const tasks = withTasks ? await TaskStore.open(path.join(folder, 'web-tasks.sqlite')) : undefined;
  if (tasks) cleanup.push(() => tasks.close());
  const gw = await startGateway({
    ...(tasks ? { tasks } : {}),
    host: '127.0.0.1',
    port: 0,
    defaultRoot: root,
    version: 'test',
    logPath: '',
    org: store,
    assets: path.join(folder, 'no-assets'),
  });
  cleanup.push(gw.stop);
  const { origin } = gatewayUrl(gw.state);
  function api(
    where: string,
    opts: { method?: string; body?: object; cookie?: string; csrf?: boolean } = {},
  ) {
    return fetch(origin + '/api/' + where, {
      method: opts.method ?? (opts.body ? 'POST' : 'GET'),
      headers: {
        Origin: origin,
        ...(opts.csrf !== false ? { 'X-Saturn-CSRF': '1' } : {}),
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    });
  }
  const cookieOf = (response: Response) => response.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  const login = async (username: string, password: string) => {
    const response = await api('auth/login', { body: { username, password } });
    expect(response.status).toBe(200);
    return cookieOf(response);
  };
  const change = async (cookie: string, currentPassword: string, newPassword: string) => {
    const response = await api('auth/change-password', { cookie, body: { currentPassword, newPassword } });
    expect(response.status).toBe(200);
    return cookieOf(response);
  };
  const ws = (cookie: string) => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/ws', {
      origin,
      headers: { Cookie: cookie },
    });
    cleanup.push(() => socket.terminate());
    return socket;
  };
  return { folder, root, store, initial, origin, api, login, change, ws, gw };
}

it('requires a granted workspace and mode for task groups and rejects foreign and viewer writes', async () => {
  const f = await fixture(true);
  const initial = await f.login('admin', f.initial.password);
  const cookie = await f.change(initial, f.initial.password, 'admin-very-strong-test');
  for (const role of ['viewer', 'member']) {
    const { password, member } = await (
      await f.api('org/members', {
        cookie,
        body: { username: role + '1', role, allowedModes: ['ctf@1'], allowedWorkspaces: [f.root] },
      })
    ).json();
    const account = await f.login(member.username, password);
    const body = { workspaceRoot: f.root, modeRef: 'ctf@1' };
    expect((await f.api('tasks', { cookie: account, body })).status).toBe(403);
    const session = await f.change(account, password, 'new-pass-for-testing');
    const call = (patch: object) => f.api('tasks', { cookie: session, body: { ...body, ...patch } });
    expect(await (await call({})).json()).toEqual({ tasks: [] });
    expect((await call({ modeRef: 'ctf@2' })).status).toBe(403);
    expect((await call({ workspaceRoot: f.folder })).status).toBe(403);
    const response = await call({
      task: { id: 'demo', name: 'Test', deadline: '', kind: 'other', sessions: ['foreign'] },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: role === 'viewer' ? 'FORBIDDEN' : 'SESSION_FORBIDDEN' });
  }
});

it('forces password changes, stores verifiers, and revokes every session and socket on reset, disable and logout', async () => {
  const f = await fixture();
  const admin = await f.login('admin', f.initial.password);
  expect(await (await f.api('auth/me', { cookie: admin })).json()).toMatchObject({
    mode: 'org',
    authenticated: true,
    member: { role: 'org_admin', mustChangePassword: true },
  });
  expect((await f.api('org/members', { cookie: admin })).status).toBe(403);
  await expect(once(f.ws(admin), 'open')).rejects.toThrow('403');
  const adminCookie = await f.change(admin, f.initial.password, 'durable-admin-password');
  await expect((await f.api('auth/me', { cookie: admin })).json()).resolves.toMatchObject({
    authenticated: false,
  });
  expect(
    (await f.api('org/members', { cookie: adminCookie, body: { username: 'analyst' }, csrf: false })).status,
  ).toBe(403);

  const created = await f.api('org/members', {
    cookie: adminCookie,
    body: {
      username: 'analyst',
      role: 'member',
      allowedWorkspaces: [f.root],
    },
  });
  expect(created.status).toBe(201);
  const { member, password } = await created.json();
  expect(password).toMatch(/^[\w-]{32}$/);
  const initialCookie = await f.login('analyst', password);
  expect(
    (await f.api('rpc', { cookie: initialCookie, body: { command: { type: 'host.status' } } })).status,
  ).toBe(403);
  const changed = await f.change(initialCookie, password, 'durable-user-password');
  const second = await f.login('analyst', 'durable-user-password');
  const sockets = [f.ws(changed), f.ws(second)];
  await Promise.all(sockets.map((socket) => once(socket, 'open')));
  const closed = Promise.all(sockets.map((socket) => once(socket, 'close')));
  const reset = await f.api('org/members/' + member.id + '/reset-password', {
    cookie: adminCookie,
    body: {},
  });
  expect(reset.status).toBe(200);
  const replacement = (await reset.json()).password;
  expect(replacement).not.toBe(password);
  await closed;
  for (const old of [changed, second]) {
    expect(await (await f.api('auth/me', { cookie: old })).json()).toMatchObject({ authenticated: false });
  }
  expect(
    (await f.api('auth/login', { body: { username: 'analyst', password: 'durable-user-password' } })).status,
  ).toBe(401);
  const account = await f.login('analyst', replacement);
  const ready = await f.change(account, replacement, 'new-durable-user-password');
  const socket = f.ws(ready);
  await once(socket, 'open');
  const disabled = once(socket, 'close');
  expect(
    (
      await f.api('org/members/' + member.id, {
        method: 'PATCH',
        cookie: adminCookie,
        body: { status: 'disabled' },
      })
    ).ok,
  ).toBe(true);
  await disabled;
  expect(await (await f.api('auth/me', { cookie: ready })).json()).toMatchObject({ authenticated: false });
  const loggedInAgain = await f.login('admin', 'durable-admin-password');
  const another = f.ws(loggedInAgain);
  await once(another, 'open');
  const logoutSocket = once(another, 'close');
  expect((await f.api('auth/logout', { cookie: adminCookie, body: {} })).ok).toBe(true);
  await logoutSocket;
  expect(await (await f.api('auth/me', { cookie: loggedInAgain })).json()).toMatchObject({
    authenticated: false,
  });
  const raw = await readFile(path.join(f.folder, 'web-org.sqlite'));
  for (const secret of [
    f.initial.password,
    password,
    replacement,
    'new-durable-user-password',
    loggedInAgain.split('=')[1]!,
  ])
    expect(raw.includes(secret)).toBe(false);
}, 15_000);

it('enforces approved Providers and workspaces and keeps both audit tracks append-only', async () => {
  const f = await fixture();
  const admin = await f.change(
    await f.login('admin', f.initial.password),
    f.initial.password,
    'durable-admin-password',
  );
  const provider = {
    label: 'Approved',
    protocol: 'openai-responses',
    modelId: 'fixed',
    baseURL: 'https://models.example.test/v1',
    apiKey: 'fixture-provider-credential',
    contextWindow: 16384,
    maxOutputTokens: 2048,
    inputPerMillion: 1,
    outputPerMillion: 2,
  };
  const added = await f.api('org/providers', { cookie: admin, body: provider });
  expect(added.status).toBe(201);
  const publicProvider = await added.json();
  expect(publicProvider).not.toHaveProperty('apiKey');
  const listed = await f.api('org/members', {
    cookie: admin,
    body: {
      username: 'dev',
      allowedWorkspaces: [f.root],
      allowedProviders: [publicProvider.id],
    },
  });
  const entry = await listed.json();
  const cookie = await f.change(
    await f.login('dev', entry.password),
    entry.password,
    'durable-member-password',
  );
  expect(await (await f.api('org/providers', { cookie })).json()).toEqual([
    {
      id: publicProvider.id,
      modelId: provider.modelId,
      label: provider.label,
    },
  ]);
  expect(
    (await f.api('org/providers', { cookie, body: { ...provider, baseURL: 'https://other.invalid' } }))
      .status,
  ).toBe(403);
  expect(
    (await f.api('rpc', { cookie, body: { workspaceRoot: f.folder, command: { type: 'host.status' } } }))
      .status,
  ).toBe(403);
  expect((await f.api('rpc', { cookie, body: { command: { type: 'host.shutdown' } } })).status).toBe(403);
  expect((await f.api('org/audit/operations', { cookie })).status).toBe(403);

  f.store.audit('session', entry.member.id, 'test.own', 'own');
  f.store.audit('session', publicProvider.id, 'test.other', 'other');
  const audit = await (await f.api('org/audit/sessions?memberId=' + publicProvider.id, { cookie })).json();
  expect(audit.entries.map((item: { action: string }) => item.action)).toEqual(['test.own']);
  const page = await (await f.api('org/audit/operations?limit=1', { cookie: admin })).json();
  expect(page.entries).toHaveLength(1);
  expect(page.nextBefore).toEqual(expect.any(Number));
  const db = new DatabaseSync(path.join(f.folder, 'web-org.sqlite'));
  try {
    for (const table of ['org_audit_logs', 'org_session_audit']) {
      expect(() => db.exec('UPDATE ' + table + " SET action='changed'")).toThrow('append-only');
      expect(() => db.exec('DELETE FROM ' + table)).toThrow('append-only');
      expect(() =>
        db.exec('INSERT OR REPLACE INTO ' + table + ' SELECT * FROM ' + table + ' LIMIT 1'),
      ).toThrow('append-only');
    }
  } finally {
    db.close();
  }
  const raw = await readFile(path.join(f.folder, 'web-org.sqlite'));
  expect(raw.includes(provider.apiKey)).toBe(false);
}, 15_000);

it('reserves budget concurrently, clamps per-task exposure, records alerts, and settles actual usage', async () => {
  const f = await fixture();
  const owner = await f.change(
    await f.login('admin', f.initial.password),
    f.initial.password,
    'durable-admin-password',
  );
  const admin = f.store.members()[0]!;
  const response = await f.api('org/providers', {
    cookie: owner,
    body: {
      label: 'Fixture',
      modelId: 'fixture',
      baseURL: 'https://models.example.test/v1',
      apiKey: 'fixture-key',
      contextWindow: 16000,
      maxOutputTokens: 2000,
      inputPerMillion: 100,
      outputPerMillion: 100,
    },
  });
  expect(response.status).toBe(201);
  const [provider] = f.store.providers(admin);
  expect(provider).toBeDefined();
  const decimalCap = { ...admin, perTaskBudgetCapUsd: 0.3, dailyCostLimitUsd: 0.3 };
  const reserveDecimal = (key: string, count: number) =>
    f.store.reserve(decimalCap, f.root, 'session', 'default@1', provider!, key, count);
  expect(reserveDecimal('full', 5000).tokens).toBe(3000);
  f.store.rejectRun('full');
  expect(reserveDecimal('first', 2000).tokens).toBe(2000);
  expect(reserveDecimal('rest', 5000).tokens).toBe(1000);
  expect(() => reserveDecimal('excess', 1)).toThrow('BUDGET_EXCEEDED');
  f.store.rejectRun('first');
  f.store.rejectRun('rest');
  f.store.updateOrganization(admin.id, f.store.organization().defaults, {
    ...f.store.organization().budget,
    dailyTokenLimit: 1500,
  });
  const constrained = { ...admin, perTaskBudgetCapUsd: 0.1 };
  const reserve = (key: string) =>
    f.store.reserve(constrained, f.root, 'session', 'default@1', provider!, key, 10_000);
  expect(reserve('a').tokens).toBe(1000);
  expect(reserve('b').tokens).toBe(500);
  expect(() => reserve('c')).toThrow('BUDGET_EXCEEDED');
  f.store.attachRun('a', 'run-a');
  f.store.settleRun('a', 300, 200, 'completed');
  expect(f.store.usage().daily).toEqual({ tokens: 1000, cost: 0.1 });
  expect(reserve('c').tokens).toBe(500);
  f.store.updateOrganization(admin.id, f.store.organization().defaults, {
    ...f.store.organization().budget,
    budgetPolicy: 'alert',
  });
  expect(reserve('d')).toEqual({ tokens: 1000, warnings: ['organization'] });
  expect(
    f.store.auditPage('session', admin, new URLSearchParams('action=budget.alert')).entries,
  ).toHaveLength(1);
}, 15_000);

it('rate limits failed organization logins without accepting local bootstrap links', async () => {
  const f = await fixture();
  const { response } = await fetch(f.origin + '/?token=wrong').then((response) => ({ response }));
  expect(response.status).toBe(200);
  expect(response.headers.has('set-cookie')).toBe(false);
  for (let i = 0; i < 8; i++)
    expect((await f.api('auth/login', { body: { username: 'admin', password: 'incorrect' } })).status).toBe(
      401,
    );
  const limited = await f.api('auth/login', { body: { username: 'admin', password: f.initial.password } });
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
}, 15_000);
