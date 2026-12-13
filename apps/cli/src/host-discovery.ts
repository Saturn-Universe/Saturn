import { execFile } from 'node:child_process';
import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { CommandError } from './cli-diagnostics.js';

export type HostProcess = { pid: number; root: string };
const entry = /(?:^|[\\/])runtime-host[\\/]dist[\\/]index\.js$/;
const run = promisify(execFile);
const limits = { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' as const };

// Host invocations begin with the entry point and workspace. Never read
// provider settings, use a PID as a signal target, or persist a directory.
export function hostRoot(args: string[], cwd?: string, paths = path) {
  const [script, ...rest] = args;
  if (
    !script ||
    !entry.test(script) ||
    rest.includes('--inspect-modes') ||
    rest.includes('--inspect-permission')
  )
    return;
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i]!;
    if (item === '--allow-unsafe-sandbox-fallback') continue;
    if (['--config', '--profile', '--task-profile', '--mode', '--gateway-identity'].includes(item)) {
      i++;
      continue;
    }
    if (item.startsWith('-') || !item) return;
    return paths.isAbsolute(item) ? item : cwd ? paths.resolve(cwd, item) : undefined;
  }
}

// Windows quotes a directory containing spaces and doubles trailing
// backslashes inside the closing quote. Only parse Saturn's path arguments.
export function windowsRoot(command: string) {
  const args = command
    .match(/"[^"]*"|\S+/g)
    ?.slice(1)
    .map((part) =>
      part.startsWith('"') ? part.slice(1, -1).replace(/\\+$/, (s) => s.slice(0, s.length / 2)) : part,
    );
  return args && hostRoot(args, undefined, path.win32);
}

async function windowsHosts() {
  const script = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Get-CimInstance Win32_Process -Filter "Name='node.exe' AND CommandLine LIKE '%runtime-host%'" | ForEach-Object {
  if ((Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $sid) {
    [PSCustomObject]@{pid=$_.ProcessId;line=$_.CommandLine} | ConvertTo-Json -Compress
  }
}`;
  const exe = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const { stdout } = await run(exe, ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', script], limits);
  const found: HostProcess[] = [];
  for (const line of stdout.trim().split(/\r?\n/)) {
    if (!line) continue;
    const item = JSON.parse(line) as { pid: number; line: string };
    const root = windowsRoot(item.line);
    if (root) found.push({ pid: item.pid, root });
  }
  return found;
}

async function linuxHosts() {
  const ids = (await readdir('/proc')).filter((id) => /^\d+$/.test(id));
  const found: HostProcess[] = [];
  const uid = process.getuid!();
  for (let i = 0; i < ids.length; i += 16)
    await Promise.all(
      ids.slice(i, i + 16).map(async (id) => {
        const dir = '/proc/' + id;
        try {
          if (
            (await stat(dir)).uid !== uid ||
            !/^node(js)?$/.test(path.basename(await readlink(dir + '/exe')))
          )
            return;
          const args = (await readFile(dir + '/cmdline', 'utf8')).split('\0').slice(1);
          if (!entry.test(args[0] ?? '')) return;
          const root = hostRoot(args) ?? hostRoot(args, await readlink(dir + '/cwd'));
          if (root) found.push({ pid: Number(id), root });
        } catch {
          /* Processes can exit during enumeration. */
        }
      }),
    );
  return found;
}

async function unixHosts() {
  const { stdout } = await run(
    '/bin/ps',
    ['-ww', '-U', String(process.getuid!()), '-o', 'pid=,command='],
    limits,
  );
  const found: HostProcess[] = [];
  for (const line of stdout.split('\n')) {
    const match =
      /^\s*(\d+)\s+(?:.*\/)?node(?:js)?\s+.*\/runtime-host\/dist\/index\.js\s+(\/.+?)(?:\s+--|$)/.exec(line);
    if (match && !line.includes('--inspect-')) found.push({ pid: Number(match[1]), root: match[2]! });
  }
  return found;
}

export async function discoverHosts() {
  let candidates: HostProcess[];
  try {
    candidates = await (process.platform === 'win32'
      ? windowsHosts()
      : process.platform === 'linux'
        ? linuxHosts()
        : unixHosts());
  } catch {
    throw new CommandError('HOST_DISCOVERY_FAILED', '无法读取当前用户的 Saturn Host 进程列表。');
  }
  for (const item of candidates) item.root = await realpath(item.root).catch(() => item.root);
  return candidates.sort((a, b) => a.pid - b.pid);
}
