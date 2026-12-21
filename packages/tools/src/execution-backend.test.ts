import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { runBoundedHostProcess } from './execution-backend.js';
import { ProcessOutput } from './process-output.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('./windows-job.js', () => ({ createWindowsJob: () => undefined }));

afterEach(() => {
  spawn.mockReset();
  vi.useRealTimers();
});

it.runIf(process.platform === 'win32').each([
  { taskkillExit: 0, effect: 'applied', terminationConfirmed: true },
  { taskkillExit: 1, effect: 'unknown', terminationConfirmed: false },
])('waits for a delayed Windows process exit after taskkill returns $taskkillExit', async (expected) => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(),
  });
  const taskkill = new EventEmitter();
  spawn.mockReturnValueOnce(child).mockReturnValueOnce(taskkill);

  const cwd = process.cwd();
  const observation = runBoundedHostProcess(
    'powershell.exe',
    [],
    cwd,
    new AbortController().signal,
    'applied',
    new ProcessOutput(cwd, ['delayed-exit']),
    undefined,
    100,
  );
  child.emit('spawn');
  await vi.advanceTimersByTimeAsync(100);
  expect(spawn.mock.calls[1]?.[1]).toEqual(['/PID', '42', '/T', '/F']);
  taskkill.emit('close', expected.taskkillExit);
  await vi.advanceTimersByTimeAsync(600);
  child.exitCode = 1;
  child.emit('exit', child.exitCode, null);
  child.emit('close', child.exitCode, null);

  await expect(observation).resolves.toMatchObject({
    effect: expected.effect,
    outcome: {
      status: 'error',
      error: { code: 'TIMEOUT' },
      data: { exitCode: 1, terminationConfirmed: expected.terminationConfirmed },
    },
  });
  expect(child.kill).toHaveBeenCalledTimes(expected.taskkillExit === 0 ? 0 : 1);
});
