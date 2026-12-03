import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { expect, it } from 'vitest';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';

it('logs in from an unrelated directory, blocks TUI writes locally and leaves the Host alive', async () => {
  const base = await mkdtemp(path.resolve('.tmp/remote-cli-'));
  const serverRoot = path.join(base, 'server'),
    viewer = path.join(base, 'viewer');
  await Promise.all([mkdir(serverRoot), mkdir(viewer)]);
  const entry = path.resolve('apps/cli/dist/index.js');
  const env = { ...fixtureProcessEnvironment(), SATURN_ACCESS_DIR: path.join(base, 'vault') };
  const clientEnv = { ...env, SATURN_ACCESS_DIR: path.join(base, 'device') };
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = (reserve.address() as import('node:net').AddressInfo).port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + port;
  async function cli(args: string[], input = '', client = false) {
    const proc = spawn(process.execPath, [entry, ...args], {
      cwd: client ? viewer : serverRoot,
      env: client ? clientEnv : env,
      windowsHide: true,
    });
    let out = '',
      err = '';
    proc.stdout.on('data', (c) => (out += c));
    proc.stderr.on('data', (c) => (err += c));
    proc.stdin.end(input);
    const [code] = await once(proc, 'close');
    if (code !== 0) throw new Error('CLI exited ' + code + ' ' + err);
    return out.trim();
  }
  const server = spawn(process.execPath, [entry, 'serve', '--bind', '127.0.0.1:' + port], {
    cwd: serverRoot,
    env,
    windowsHide: true,
  });
  const exited = once(server, 'close');
  let stderr = '';
  server.stderr.on('data', (c) => (stderr += c));
  try {
    await expect
      .poll(() => (server.exitCode === null ? stderr : 'early exit: ' + stderr), { timeout: 20000 })
      .toContain('Saturn gateway');
    expect(stderr).toContain('宿主 shell');
    await cli(
      ['mcp', 'add', 'fixture', '--scope', 'project', '--', 'node', '--remote=child-option'],
      '',
      true,
    );
    expect(
      JSON.parse(await readFile(path.join(viewer, '.mcp.json'), 'utf8')).mcpServers.fixture.args,
    ).toContain('--remote=child-option');
    const { result } = JSON.parse(await cli(['session', '--title', 'Remote test', '--json']));
    const invite = await cli(['access', 'invite', '--name', 'reviewer', '--role', 'observer']);
    const logged = await cli(
      ['access', 'login', '--remote', origin, '--as', 'lab', '--token-stdin'],
      invite + '\n',
      true,
    );
    expect(logged).toContain('设备已连接');
    const output = await cli(
      ['--remote', 'lab', '--session', result.sessionId],
      '/sessions\n/shutdown\nordinary prompt\n/exit\n',
      true,
    );
    expect(output).toContain('远程只读');
    expect(output).toContain('Remote test');
    expect(output).toContain('/help');
    const devices = JSON.parse(await cli(['access', 'list']));
    const profile = await readFile(path.join(base, 'device/remote-lab.json'), 'utf8');
    expect(profile).not.toContain(invite);
    if (process.platform === 'win32') expect(JSON.parse(profile)).toHaveProperty('protectedToken');
    await cli(['access', 'revoke', '--device', devices[0].deviceId]);
    await expect(cli(['--remote', 'lab'], '/exit\n', true)).rejects.toThrow('DEVICE_UNAUTHORIZED');
    await cli(['access', 'grant', '--member', 'reviewer', '--session', result.sessionId]);
    await cli(['access', 'revoke-scope', '--member', 'reviewer', '--session', result.sessionId]);
    const audit = JSON.parse(await cli(['access', 'audit', '--limit', '10', '--member', 'reviewer']));
    expect(audit.map((entry: { action: string }) => entry.action)).toEqual([
      'scope.revoke-scope',
      'scope.grant',
      'authenticate',
      'device.revoke',
      'invite.exchange',
      'invite.create',
    ]);
    expect(audit[2]).toMatchObject({
      deviceId: devices[0].deviceId,
      memberId: devices[0].memberId,
      target: 'info',
      result: 'UNAUTHORIZED',
      occurredAt: expect.any(String),
      commandId: null,
    });
    expect(JSON.stringify(audit)).not.toContain(invite);
    expect(JSON.parse(await cli(['status', '--json'])).ok).toBe(true);
  } finally {
    server.kill();
    await exited;
    await cli(['shutdown']).catch(() => undefined);
  }
}, 60000);
