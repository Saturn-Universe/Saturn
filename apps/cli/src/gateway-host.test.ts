import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { gatewayHostTransport } from './gateway-host.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));

it('captures Windows gateway child stderr and emits a bounded, deduplicated permission diagnostic', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  const diagnose = vi.fn();
  try {
    spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      queueMicrotask(() => {
        child.stderr.write('UnauthorizedAccessException from C:\\private with synthetic-secret\n');
        child.stderr.write(' '.repeat(8192) + 'Unexpected Host identity');
        child.emit('close', 1);
      });
      return child;
    });
    const transport = gatewayHostTransport(process.cwd(), 'S-1-5-21-100-200-300-1001', diagnose);
    const request = {
      command: { type: 'host.status' },
      protocolVersion: 1,
      requestId: 'request',
      commandId: 'command' as Parameters<typeof transport.exchange>[0]['commandId'],
    } as const;
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(transport.exchange(request, 2000)).rejects.toMatchObject({
        code: 'HOST_UNAVAILABLE',
        detail: expect.stringContaining('ACL'),
      });
    }
    expect(spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );
    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(diagnose.mock.calls[0]![0].detail).not.toContain('synthetic-secret');
    expect(diagnose.mock.calls[0]![0].detail).not.toContain('C:\\private');
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    spawn.mockReset();
  }
});
