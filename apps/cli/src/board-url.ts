import { execFile, spawn } from 'node:child_process';
import { terminalHyperlinkTarget } from './terminal-text.js';

export function formatBoardUrlForSession(boardUrl?: string, sessionId?: string): string | undefined {
  if (!boardUrl || !sessionId) return boardUrl;
  const target = terminalHyperlinkTarget(boardUrl);
  // A Mode can expose a local path instead of a URL.
  if (!target) return boardUrl;
  const parsed = new URL(target);
  if (parsed.searchParams.has('session') || parsed.searchParams.has('sessionId')) return boardUrl;
  parsed.searchParams.set('session', sessionId);
  return parsed.href;
}

export async function openBoardUrl(raw: string): Promise<boolean> {
  const target = terminalHyperlinkTarget(raw);
  if (!target || process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
  const options = { windowsHide: true, timeout: 5000 };
  if (process.platform === 'win32' || process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME) {
    const powershell =
      process.platform === 'win32'
        ? (process.env.SystemRoot ?? 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
        : '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
    return new Promise((resolve) => {
      const child = spawn(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::InputEncoding = [Text.Encoding]::UTF8; Start-Process -FilePath ([Console]::In.ReadToEnd()) -ErrorAction Stop',
        ],
        { ...options, stdio: ['pipe', 'ignore', 'ignore'] },
      );
      child.once('error', () => resolve(false));
      child.once('close', (code) => resolve(code === 0));
      child.stdin.on('error', () => resolve(false));
      child.stdin.end(target, 'utf8');
    });
  }
  const executable =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
        ? 'xdg-open'
        : undefined;
  if (!executable) return false;
  return new Promise((resolve) => {
    execFile(executable, [target], options, (error) => resolve(!error));
  });
}
