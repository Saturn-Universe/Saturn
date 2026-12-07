import { expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { decodeCommand, decodeGatewayCommand } from '@saturn-universe/protocol';
import { listenGateway } from './gateway.js';
import { AccessStore } from './access-store.js';
import { decodeRemoteCommand, isLoopback, remoteOrigin } from './remote-policy.js';
import { withLoopbackFixturePort } from '../test-fixtures/loopback-port.js';

const envelope = (command: object, extra = {}) =>
  JSON.stringify({ protocolVersion: 1, commandId: 'cmd', requestId: 'req', command, ...extra });
it.each(['actor', 'workingDirectoryUri', 'config', 'permissionMode', 'unknown'])(
  'rejects %s in both public envelope and command',
  (key) => {
    expect(() => decodeRemoteCommand(envelope({ type: 'host.status', [key]: 'x' }))).toThrow();
    expect(() => decodeRemoteCommand(envelope({ type: 'host.status' }, { [key]: 'x' }))).toThrow();
  },
);
it.each([
  'host.shutdown',
  'run.submit',
  'run.steer',
  'run.cancel',
  'tool.approval.resolve',
  'session.btw',
  'session.export',
  'run.model',
  'constructor',
])('rejects %s', (type) => {
  expect(() => decodeRemoteCommand(envelope({ type }))).toThrow();
});
it.each([
  { type: 'session.create', workspaceId: 'workspace', title: 'new' },
  { type: 'session.btw', sessionId: 'session', agentSessionId: 'worker', question: 'question' },
])('checks member roles for $type', (command) => {
  expect(() => decodeRemoteCommand(envelope(command), 'observer')).toThrow('REMOTE_FORBIDDEN');
  for (const role of ['collaborator', 'lead'] as const)
    expect(decodeRemoteCommand(envelope(command), role).command).toEqual(command);
});
it('accepts authenticated identity only on the dedicated IPC and refuses local overrides', () => {
  const actor = {
    kind: 'user',
    id: 'member',
    memberId: 'member',
    deviceId: 'device',
    name: 'Ada',
    role: 'lead',
  };
  const command = { type: 'run.steer', runId: 'run', memberId: 'editor', content: 'Update docs' };
  expect(decodeGatewayCommand(envelope(command, { actor })).actor).toEqual(actor);
  expect(() => decodeCommand(envelope(command, { actor }))).toThrow();
  expect(() => decodeGatewayCommand(envelope(command))).toThrow();
  expect(() => decodeGatewayCommand(envelope(command, { actor: { ...actor, role: 'observer' } }))).toThrow();
  for (const field of ['workingDirectoryUri', 'permissionMode', 'config', 'actor']) {
    expect(() =>
      decodeRemoteCommand(
        envelope({ type: 'run.submit', sessionId: 'session', content: 'Update docs', [field]: 'x' }),
        'lead',
      ),
    ).toThrow();
  }
});
it('keeps request and command identifiers', () => {
  expect(
    decodeRemoteCommand(envelope({ type: 'run.progress', runId: 'run', limit: 1, after: '0' })),
  ).toMatchObject({ requestId: 'req', commandId: 'cmd' });
});
it('allows only a Lead to control a run and keeps approval identity on the Host', () => {
  const actor = {
    kind: 'user',
    id: 'member',
    memberId: 'member',
    deviceId: 'device',
    name: 'Ada',
    role: 'lead',
  };
  const approval = {
    type: 'tool.approval.resolve',
    decision: { approvalId: 'approval', toolCallId: 'call', approved: true, reason: 'Reviewed' },
  };
  for (const command of [
    approval,
    { type: 'operator.respond', runId: 'run', requestId: 'request', response: { kind: 'external_complete' } },
    { type: 'run.cancel', runId: 'run', reason: 'Done' },
    { type: 'run.resume', runId: 'run' },
  ]) {
    expect(decodeRemoteCommand(envelope(command), 'lead').command).toEqual(command);
    expect(decodeGatewayCommand(envelope(command, { actor })).command).toEqual(command);
    for (const role of ['observer', 'collaborator'] as const) {
      expect(() => decodeRemoteCommand(envelope(command), role)).toThrow('REMOTE_FORBIDDEN');
      expect(() => decodeGatewayCommand(envelope(command, { actor: { ...actor, role } }))).toThrow(
        'Gateway command is forbidden',
      );
    }
  }
  expect(() =>
    decodeRemoteCommand(
      envelope({
        type: 'operator.respond',
        runId: 'run',
        requestId: 'request',
        response: { kind: 'external_complete', code: '123456' },
      }),
      'lead',
    ),
  ).toThrow('INVALID_COMMAND');
  for (const field of [{ decidedAt: new Date().toISOString() }, { decidedBy: 'spoofed' }]) {
    const command = { ...approval, decision: { ...approval.decision, ...field } };
    expect(() => decodeRemoteCommand(envelope(command), 'lead')).toThrow('INVALID_COMMAND');
    expect(() => decodeGatewayCommand(envelope(command, { actor }))).toThrow('server-assigned');
  }
});

it('migrates legacy members in place and prevents audit updates, deletes and replacements', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'saturn-audit-'));
  const filename = path.join(dir, 'access.sqlite');
  const legacy = new DatabaseSync(filename);
  legacy.exec(`
    CREATE TABLE members (memberId TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, role TEXT NOT NULL);
    INSERT INTO members VALUES ('legacy-id', 'Ada', 'collaborator');
  `);
  legacy.close();
  const store = new AccessStore(filename);
  const db = new DatabaseSync(filename);
  try {
    const { token, deviceId } = store.exchange(store.invite('Ada', 'collaborator', 60000));
    expect(store.identify(token)).toMatchObject({ memberId: 'legacy-id', memberScope: {} });
    store.changeScope('Ada', 'grant', { sessionIds: ['allowed'] });
    expect(store.identify(token)?.memberScope).toEqual({ sessionIds: ['allowed'] });
    const original = store.audit(10);
    for (const sql of [
      "UPDATE audit_log SET result='changed'",
      'DELETE FROM audit_log',
      "INSERT OR REPLACE INTO audit_log(id, action, occurredAt, result) VALUES (1, 'replacement', 'now', 'ok')",
    ])
      expect(() => db.exec(sql)).toThrow('append-only');
    expect(store.audit(10)).toEqual(original);
    expect(original).toContainEqual(expect.objectContaining({ action: 'invite.exchange', deviceId }));
  } finally {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it('only sends bearer credentials to loopback HTTP or HTTPS origins', () => {
  for (const name of ['localhost.example', '127.1.2.999', '0.0.0.0', '[::]'])
    expect(isLoopback(name)).toBe(false);
  for (const url of [
    'http://example.com',
    'https://secret@example.com',
    'https://example.com/path',
    'https://example.com/?key=x',
  ])
    expect(() => remoteOrigin(url)).toThrow();
  expect(remoteOrigin('http://[::1]:4096/')).toBe('http://[::1]:4096');
});
it('expires and consumes invitations, and revokes one device independently', async () => {
  const store = new AccessStore(':memory:');
  try {
    const expired = store.invite('Ada', 'observer', 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(() => store.exchange(expired)).toThrow();
    const invite = store.invite('Ada', 'observer', 60000);
    const a = store.exchange(invite);
    expect(() => store.exchange(invite)).toThrow();
    const b = store.exchange(store.invite('Ada', 'observer', 60000));
    expect(store.authenticate(a.token)?.memberId).toEqual(store.authenticate(b.token)?.memberId);
    expect(store.authenticate(a.token)?.deviceId).toBe(a.deviceId);
    expect(store.authenticate(b.token)?.deviceId).toBe(b.deviceId);
    expect(JSON.stringify(store.list())).not.toContain(a.token);
    store.revoke(a.deviceId);
    expect(store.authenticate(a.token)).toBeUndefined();
    expect(store.authenticate(b.token)?.name).toBe('Ada');
  } finally {
    store.close();
  }
});

it('rejects cleartext public binds, unauthenticated reads and oversized bodies before IPC', async () => {
  const store = new AccessStore(':memory:');
  const opts = {
    host: {
      exchange: async () => {
        throw new Error('Unexpected IPC');
      },
    },
    credentials: store,
    workspaceName: 'test',
  };
  const server = await withLoopbackFixturePort((port) => listenGateway({ ...opts, port }));
  try {
    await expect(listenGateway({ ...opts, hostname: '0.0.0.0' })).rejects.toMatchObject({
      code: 'TLS_REQUIRED',
    });
    const origin = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
    expect((await fetch(origin + '/v1/info')).status).toBe(401);
    const device = store.exchange(store.invite('test', 'lead', 60000));
    const post = (body: string, extra = {}) =>
      fetch(origin + '/v1/commands', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + device.token, 'content-type': 'application/json', ...extra },
        body,
      });
    expect((await post('x'.repeat(16385))).status).toBe(413);
    expect((await post('{}', { Origin: 'https://elsewhere.invalid' })).status).toBe(403);
    for (const field of ['actor', 'workingDirectoryUri', 'config', 'permissionMode'])
      expect((await post(envelope({ type: 'workspace.query', [field]: 'x' }))).status).toBe(400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

it('limits authenticated peers independently behind one reverse proxy', async () => {
  const credentials = new AccessStore(':memory:');
  const server = await withLoopbackFixturePort((port) =>
    listenGateway({
      credentials,
      port,
      workspaceName: 'dev',
      host: {
        async exchange() {
          throw new Error('Unexpected IPC');
        },
      },
    }),
  );
  const ping = async (token: string) => {
    const response = await fetch(
      'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port + '/unknown',
      { headers: { authorization: 'Bearer ' + token } },
    );
    await response.arrayBuffer();
    return response.status;
  };
  try {
    const join = () => credentials.exchange(credentials.invite('Ada', 'observer', 60000)).token;
    const first = join(),
      second = join();
    for (let i = 0; i < 1200; i++) expect(await ping(first)).toBe(404);
    expect(await ping(first)).toBe(429);
    expect(await ping(second)).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    credentials.close();
  }
}, 30000);
