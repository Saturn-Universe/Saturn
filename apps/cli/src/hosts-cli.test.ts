import { beforeEach, expect, it, vi } from 'vitest';
import { cliDisplay, formatActivityList, formatHelp } from './cli-display.js';
import { help, requestedHelp } from './cli-help.js';
import { hostRoot, windowsRoot } from './host-discovery.js';
import { formatHosts, manageHosts, selectHosts } from './hosts-cli.js';
import { CliError } from './cli-diagnostics.js';
import { SATURN_CLI_VERSION } from './version.js';
import { stringDisplayWidth } from './terminal-text.js';

const { discover, send } = vi.hoisted(() => ({ discover: vi.fn(), send: vi.fn() }));
vi.mock('./host-command.js', () => ({ sendHostCommand: send }));
vi.mock('./host-discovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./host-discovery.js')>()),
  discoverHosts: discover,
}));
const base = { hostVersion: '0.1.4', epoch: 7, activeMode: { ref: 'default@1' } };
const idle = { ...base, activeWork: false, hostPid: 43, terminalCount: 0 };
beforeEach(() => {
  discover.mockReset().mockResolvedValue([{ pid: 43, root: '/project' }]);
  send.mockReset().mockResolvedValue(idle);
});

it('recognizes the host entry only and preserves spaces in workspace paths', () => {
  expect(hostRoot(['/pkg/runtime-host/dist/index.js', '--mode', 'example', '/a b'])).toBe('/a b');
  expect(hostRoot(['/pkg/runtime-host/dist/index.js', '--inspect-modes', '/a'])).toBeUndefined();
  expect(hostRoot(['/pkg/cli/dist/index.js', '/pkg/runtime-host/dist/index.js', '/a'])).toBeUndefined();
  expect(
    windowsRoot(
      '"C:\\Program Files\\node.exe" "C:\\My Tools\\runtime-host\\dist\\index.js" "D:\\a b\\\\" --mode demo',
    ),
  ).toBe('D:\\a b\\');
  for (const args of [
    ['prune', '--force'],
    ['stop', '0'],
    ['stop', '-1'],
    ['stop', '43', '--yes'],
  ])
    expect(() => selectHosts(args)).toThrow();
});

it('only reads status for list and preview, including in the TUI', async () => {
  expect((await manageHosts([])).hosts[0]?.state).toBe('idle');
  const report = await manageHosts(['prune']);
  expect(report.hosts[0]?.outcome).toBe('candidate');
  expect(formatHosts(report, true)).toContain('/hosts prune --yes');
  expect((await manageHosts(['prune', '--yes'], '/project')).hosts[0]?.outcome).toBe('protected');
  expect(send.mock.calls.map((c) => c[1].type)).toEqual(['host.status', 'host.status', 'host.status']);
});
it('shows last activity and the reason an unattached host cannot exit', async () => {
  const lastActivityAt = '2026-01-01T00:00:00.000Z';
  send.mockResolvedValue({ ...idle, idleBlocker: 'approval', lastActivityAt });
  const result = await manageHosts(['prune', '--yes']);
  expect(result.hosts[0]).toMatchObject({
    state: 'busy',
    outcome: 'skipped',
    lastActivityAt,
    idleBlocker: 'approval',
  });
  expect(formatHosts(result)).toContain('等待审批');
  expect(formatHosts(result)).toContain(lastActivityAt);
  expect(send).toHaveBeenCalledOnce();
});

it('never prunes a busy, attached, mismatched, legacy, current or newer instance', async () => {
  for (const status of [
    base,
    { ...idle, activeWork: true },
    { ...idle, terminalCount: 2 },
    { ...idle, hostPid: 44 },
    { ...idle, hostVersion: SATURN_CLI_VERSION },
    { ...idle, hostVersion: '999.0.0' },
  ]) {
    send.mockResolvedValue(status);
    expect((await manageHosts(['prune', '--yes'])).hosts[0]?.outcome).toBe('skipped');
  }
  expect(send.mock.calls.every((c) => c[1].type === 'host.status')).toBe(true);
});
it('refuses duplicate roots, unknown PIDs and unavailable hosts', async () => {
  discover.mockResolvedValueOnce([
    { pid: 44, root: '/project' },
    { pid: 43, root: '/project' },
  ]);
  expect((await manageHosts(['stop', '43'])).hosts[0]?.state).toBe('ambiguous');
  await expect(manageHosts(['stop', '65535'])).rejects.toMatchObject({ code: 'HOST_NOT_FOUND' });
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
  expect((await manageHosts(['stop', '43'])).hosts[0]?.state).toBe('unavailable');
});
it('checks the PID and epoch, then confirms shutdown over IPC', async () => {
  send
    .mockResolvedValueOnce(idle)
    .mockResolvedValueOnce({ stopping: true })
    .mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
  expect((await manageHosts(['prune', '--yes'])).hosts[0]?.outcome).toBe('stopped');
  expect(send.mock.calls[1]?.[1]).toEqual({
    type: 'host.shutdown',
    ifIdle: true,
    expectedEpoch: 7,
    unattendedPid: 43,
  });
});
it('checks legacy Runs and respects a last-minute refusal', async () => {
  send.mockResolvedValueOnce(base).mockResolvedValueOnce([{ runCount: 1, latestRunStatus: 'paused' }]);
  expect((await manageHosts(['stop', '43'])).hosts[0]?.outcome).toBe('busy');
  expect(send).toHaveBeenCalledTimes(2);
  send
    .mockResolvedValueOnce(base)
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new CliError('HOST_ACTIVE_RUNS'));
  expect((await manageHosts(['stop', '43'])).hosts[0]?.outcome).toBe('busy');
  expect(send.mock.calls[4]?.[1]).toEqual({ type: 'host.shutdown', ifIdle: true, expectedEpoch: 7 });
});
it('keeps the overview legible with mixed-width text and without color', () => {
  const wide = formatHelp(help, cliDisplay(true, 80, { NO_COLOR: '1' }));
  expect(wide).toMatch(/Session & Run +Host & Workspace/);
  expect(wide).not.toContain('\x1b');
  const small = cliDisplay(true, 44, { TERM: 'dumb' });
  const narrow = formatHelp(help, small);
  expect(narrow).not.toMatch(/Session & Run +Host & Workspace/);
  expect(narrow.split('\n').every((line) => stringDisplayWidth(line) <= small.width)).toBe(true);
  expect(requestedHelp(['hosts', 'prune', '--help'])).toContain('--yes');
  expect(formatHelp(help, cliDisplay(true, 100, { COLORTERM: 'truecolor' }))).toContain('\x1b[1;38;2;');
  const text = formatActivityList(
    'session',
    [{ title: '\x1b[30mabc\nxyz', status: 'completed', id: 'session-1' }],
    small,
  );
  expect(text).not.toContain('\x1b');
  expect(text).toContain('abc xyz');
});
