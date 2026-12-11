import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { displayGraphemes, stripAnsi } from './terminal-text.js';

export interface SelectionRow {
  readonly text: string;
  readonly indent: number;
  readonly soft: boolean;
  readonly columns: number;
  readonly tabWidth?: number;
}

export interface SelectionPoint {
  readonly x: number;
  readonly y: number;
}

export function selectRows(rows: readonly SelectionRow[], anchor: SelectionPoint, end: SelectionPoint) {
  const [first, last] =
    anchor.y < end.y || (anchor.y === end.y && anchor.x <= end.x) ? [anchor, end] : [end, anchor];
  const parts: { from: number; to: number; text: string; soft: boolean }[] = [];
  for (let y = first.y; y <= last.y; y++) {
    const row = rows[y - 1]!;
    const start = y === first.y ? first.x - 1 : 0;
    const stop = Math.min(row.columns, y === last.y ? last.x : Infinity);
    let column = row.indent;
    let from = -1;
    let to = -1;
    let text = '';
    for (const { segment, width } of displayGraphemes(stripAnsi(row.text), row.tabWidth)) {
      if (column + width > row.columns || column >= stop) break;
      if (column + width > start) {
        if (from < 0) from = column;
        to = column + width;
        text += segment;
      }
      column += width;
    }
    parts.push({ from, to, text, soft: row.soft });
  }
  return {
    firstRow: first.y - 1,
    parts,
    text: parts.map((part, i) => (i && !part.soft ? '\n' : '') + part.text).join(''),
  };
}

async function writeWindowsClipboard(text: string): Promise<boolean> {
  const system32 =
    process.platform === 'win32'
      ? (process.env.SystemRoot ?? 'C:\\Windows') + '\\System32\\'
      : '/mnt/c/Windows/System32/';
  const executable =
    system32 +
    (process.platform === 'win32'
      ? 'WindowsPowerShell\\v1.0\\powershell.exe'
      : 'WindowsPowerShell/v1.0/powershell.exe');
  try {
    await access(executable, constants.X_OK);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    const child = spawn(
      executable,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Console]::InputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
      ],
      { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 3000 },
    );
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
    child.stdin.on('error', () => resolve(false));
    child.stdin.end(text, 'utf8');
  });
}

async function writeCommandClipboard(
  executable: string,
  args: readonly string[],
  text: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...args], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      timeout: 3000,
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
    child.stdin.on('error', () => resolve(false));
    child.stdin.end(text, 'utf8');
  });
}

async function writePosixClipboard(text: string): Promise<boolean> {
  if (process.platform === 'darwin') {
    return writeCommandClipboard('pbcopy', [], text);
  }
  if (process.platform === 'linux') {
    if (process.env.WAYLAND_DISPLAY && (await writeCommandClipboard('wl-copy', [], text))) {
      return true;
    }
    if (process.env.DISPLAY) {
      if (await writeCommandClipboard('xclip', ['-selection', 'clipboard'], text)) return true;
      if (await writeCommandClipboard('xsel', ['--clipboard', '--input'], text)) return true;
    }
  }
  return false;
}

export async function copySelection(text: string, send: (sequence: string) => void) {
  if (
    (process.platform === 'win32' || process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) &&
    (await writeWindowsClipboard(text))
  )
    return 'copied';
  if (await writePosixClipboard(text)) return 'copied';
  if (process.env.TERM === 'dumb' || Buffer.byteLength(text) > 64 * 1024) return 'unavailable';
  const payload = Buffer.from(text, 'utf8').toString('base64');
  const sequence = '\x1b]52;c;' + payload + '\x07';
  send(process.env.TMUX ? '\x1bPtmux;\x1b' + sequence + '\x1b\\' : sequence);
  return 'sent';
}
