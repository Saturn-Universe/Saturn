import { describe, expect, it } from 'vitest';
import { isUnsupportedUnixSocketFs, resolveHostEndpoint } from './endpoint.js';

const WSL_MOUNTS = [
  '/dev/sdc / ext4 rw,relatime 0 0',
  'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000 0 0',
  'E:\\134 /mnt/e 9p rw,noatime,aname=drvfs;path=E:\\;uid=1000 0 0',
  'drvfs /mnt/d drvfs rw,noatime 0 0',
].join('\n');

describe('endpoint', () => {
  it('uses a Windows named pipe on win32', () => {
    const result = resolveHostEndpoint('E:\\projects\\example-app', { platform: 'win32' });
    expect(result.endpoint).toBe(`\\\\.\\pipe\\saturn-${result.key}`);
  });

  it('uses .saturn/runtime.sock on native Linux filesystems', () => {
    const result = resolveHostEndpoint('/home/user/project', {
      platform: 'linux',
      tmpdir: '/tmp',
      mountsContent: WSL_MOUNTS,
    });
    expect(result.endpoint).toBe('/home/user/project/.saturn/runtime.sock');
  });

  it('falls back to tmpdir socket on WSL 9p/drvfs mounts', () => {
    const result = resolveHostEndpoint('/mnt/e/projects/example-app', {
      platform: 'linux',
      tmpdir: '/tmp',
      mountsContent: WSL_MOUNTS,
    });
    expect(result.endpoint).toBe(`/tmp/saturn-${result.key.slice(0, 32)}.sock`);
    expect(isUnsupportedUnixSocketFs('/mnt/e/projects/example-app', WSL_MOUNTS)).toBe(true);
    expect(isUnsupportedUnixSocketFs('/mnt/d/work', WSL_MOUNTS)).toBe(true);
    expect(isUnsupportedUnixSocketFs('/home/user/project', WSL_MOUNTS)).toBe(false);
  });

  it('falls back to tmpdir socket when default socket path exceeds Unix sun_path limit', () => {
    const deepRoot = '/tmp/' + 'a'.repeat(100);
    const result = resolveHostEndpoint(deepRoot, {
      platform: 'linux',
      tmpdir: '/tmp',
      mountsContent: WSL_MOUNTS,
    });
    expect(result.endpoint).toBe(`/tmp/saturn-${result.key.slice(0, 32)}.sock`);
  });

  it.each([
    ['x', 57],
    ['界', 19],
  ] as const)('uses byte length for the configured temp endpoint (%s)', (character, count) => {
    const root = '/projects/' + 'w'.repeat(100);
    const tmp = '/' + character.repeat(count);
    for (const gateway of [false, true]) {
      const options = { platform: 'linux', gateway, mountsContent: WSL_MOUNTS };
      const fits = resolveHostEndpoint(root, { ...options, tmpdir: tmp });
      expect(fits.endpoint).toBe(`${tmp}/saturn-${fits.key.slice(0, 32)}.sock`);
      expect(Buffer.byteLength(fits.endpoint)).toBeLessThanOrEqual(103);
      const longer = tmp + character;
      const fallback = resolveHostEndpoint(root, { ...options, tmpdir: longer });
      const bytes = Buffer.byteLength(`${longer}/saturn-${fallback.key.slice(0, 32)}.sock`);
      expect(fallback.privateFallback?.unavailableMessage).toContain(`${bytes} bytes`);
      expect(Buffer.byteLength(fallback.endpoint)).toBeLessThanOrEqual(103);
      expect(fallback.endpoint).toBe(
        `${fallback.privateFallback?.directory}/saturn-${fits.key.slice(0, 32)}.sock`,
      );
      expect(resolveHostEndpoint(root, { ...options, tmpdir: longer }).endpoint).toBe(fallback.endpoint);
    }
  });

  it('keeps runtime, gateway and other workspaces distinct under an oversized TMPDIR', () => {
    const root = '/projects/' + 'w'.repeat(100);
    const options = { platform: 'linux', mountsContent: WSL_MOUNTS, tmpdir: '/tmp/' + 't'.repeat(110) };
    const endpoints = [
      resolveHostEndpoint(root, options),
      resolveHostEndpoint(root, { ...options, gateway: true }),
      resolveHostEndpoint(root + '2', options),
    ];
    expect(new Set(endpoints.map(({ endpoint }) => endpoint)).size).toBe(3);
    expect(new Set(endpoints.map(({ privateFallback }) => privateFallback?.directory)).size).toBe(1);
    expect(resolveHostEndpoint('/short', options).endpoint).toBe('/short/.saturn/runtime.sock');
  });
});
