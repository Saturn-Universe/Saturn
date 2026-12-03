import { expect, it } from 'vitest';
import { listenGateway } from './gateway.js';
import { AccessStore } from './access-store.js';
import { decodeRemoteCommand, isLoopback, remoteOrigin } from './remote-policy.js';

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
it('keeps request and command identifiers', () => {
  expect(
    decodeRemoteCommand(envelope({ type: 'run.progress', runId: 'run', limit: 1, after: '0' })),
  ).toMatchObject({ requestId: 'req', commandId: 'cmd' });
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
    expect(store.authenticate(a.token)).toEqual(store.authenticate(b.token));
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
    port: 0,
    host: {
      exchange: async () => {
        throw new Error('Unexpected IPC');
      },
    },
    credentials: store,
    workspaceName: 'test',
  };
  const server = await listenGateway(opts);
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
