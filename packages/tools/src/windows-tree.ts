import type { ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';

// Both foreground children and detached supervisors must observe the same ownership rules.
// A taskkill failure can occur before the target is touched. Retry at most once, under
// the original deadline, and never reuse the PID after the owned child exits.
export async function stopWindowsTree(
  child: ChildProcess,
  launch: typeof spawn,
  timeoutMs: number,
): Promise<string | undefined> {
  const deadline = performance.now() + timeoutMs;
  const program = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  let failure = 'unconfirmed';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const remaining = deadline - performance.now();
    if (remaining <= 0 || !child.pid || child.exitCode !== null || child.signalCode !== null) break;
    const pid = child.pid;
    const result = await new Promise<number | string>((resolve) => {
      const killer = launch(program, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const timeout = setTimeout(() => {
        killer.kill();
        resolve('timeout');
      }, remaining);
      killer.once('error', () => {
        clearTimeout(timeout);
        resolve('unavailable');
      });
      killer.once('close', (code) => {
        clearTimeout(timeout);
        resolve(code ?? 'interrupted');
      });
    });
    if (result === 0) return undefined;
    failure = typeof result === 'number' ? 'exit ' + result : result;
    if (typeof result !== 'number') break;
  }
  return 'taskkill ' + failure;
}
