import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { AccessStore } from './access-store.js';
import { parseGatewayBind } from './access-cli.js';
import { windowsGatewayDiagnostic } from './gateway-host.js';
import { listenGateway } from './gateway.js';
import { RemoteHostTransport, remoteRequest } from './remote-http.js';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('./host-command.js', () => ({ sendHostCommand: send }));

it('does not advertise remote writes from inactive Modes and reports a gateway 413', async () => {
  const status = {
    hostVersion: 'test',
    activeMode: { ref: 'readonly@1', remoteWrite: false },
    availableModes: [{ ref: 'writable@1', remoteWrite: true }],
  };
  send.mockImplementation(async (_host, command) =>
    command.type === 'host.status' ? status : [{ id: 'workspace' }],
  );
  const credentials = new AccessStore(':memory:');
  const { token } = credentials.exchange(credentials.invite('Lead', 'lead', 60_000));
  const gateway = await listenGateway({
    credentials,
    host: { exchange: vi.fn() },
    workspaceName: 'test',
    port: 0,
  });
  try {
    const origin = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    const remote = new RemoteHostTransport(origin, token);
    expect((await remote.info()).capabilities).toEqual(['commands.read', 'session.btw']);
    status.activeMode = { ref: 'writable@1', remoteWrite: true };
    expect((await remote.info()).capabilities).toContain('run.submit');
    await expect(
      remoteRequest(origin, '/v1/commands', token, JSON.stringify({ content: 'a'.repeat(16_384) })),
    ).rejects.toMatchObject({
      code: 'BODY_TOO_LARGE',
      retryable: false,
    });
  } finally {
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    credentials.close();
  }
});

it('publishes the parsed port for host-only binds and does not expose raw PowerShell errors', () => {
  expect(parseGatewayBind('0.0.0.0')).toEqual({ hostname: '0.0.0.0', port: 4096, authority: '0.0.0.0:4096' });
  expect(parseGatewayBind('[::1]')).toEqual({ hostname: '::1', port: 4096, authority: '[::1]:4096' });
  expect(parseGatewayBind('localhost:1234').authority).toBe('localhost:1234');
  expect(() => parseGatewayBind('localhost:65536')).toThrow('--bind');
  expect(windowsGatewayDiagnostic('Unexpected Host identity')).toContain('--host-identity');
  const error = windowsGatewayDiagnostic('UnauthorizedAccessException\nBearer synthetic-secret\nC:\\Private');
  expect(error).toContain('ACL');
  expect(error).not.toContain('synthetic-secret');
  expect(error).not.toContain('C:\\Private');
});
