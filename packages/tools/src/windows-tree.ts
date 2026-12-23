import type { ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';

// taskkill /T can fail repeatedly under a WMI quota violation. PowerShell 7
// exposes .NET's native process-tree walk without that query. Resolve from the
// supervisor's absolute PATH entries only, never the command's working directory.
function powerShell7() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const binary = path.join(dir, 'pwsh.exe');
    if (existsSync(binary)) return binary;
  }
}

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
  const requestedAt = Date.now();
  let failure = 'unconfirmed';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const fallback = attempt ? powerShell7() : undefined;
    const remaining = deadline - performance.now();
    if (remaining <= 0 || !child.pid || child.exitCode !== null || child.signalCode !== null) break;
    const pid = child.pid;
    // Acquire a handle before validating the start time, guarding against PID
    // recycling during helper startup. Only integers enter the fixed script.
    const args = fallback
      ? [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; $p=[Diagnostics.Process]::GetProcessById(" +
            pid +
            '); $null=$p.Handle; if ([DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() -gt ' +
            requestedAt +
            ') { exit 2 }; $p.Kill($true)',
        ]
      : ['/PID', String(pid), '/T', '/F'];
    const result = await new Promise<number | string>((resolve) => {
      const killer = launch(fallback ?? program, args, {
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
    failure = (fallback ? 'pwsh ' : 'taskkill ') + (typeof result === 'number' ? 'exit ' + result : result);
    if (typeof result !== 'number') break;
  }
  return failure;
}
