import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { RuntimeError } from '@saturn-universe/core';
import { isContainedPath } from './path-containment.js';

const excluded = /^(\.git|node_modules|\.saturn|\.env)$/i;
const maxLineChars = 500;
const maxGrepBytes = 32 * 1024;
export const maxDiscoveryResults = 1000;
export const maxContextLines = 5;

interface SearchScope {
  root: string;
  target: string;
  strictSymlinks?: boolean;
}

interface GrepOptions extends SearchScope {
  pattern: string;
  literal?: boolean;
  include?: string;
  ignoreCase: boolean;
  contextLines: number;
  limit: number;
}

interface SearchLine {
  path: string;
  line: number;
  text: string;
  kind: 'match' | 'context';
}

interface GrepResult {
  lines: SearchLine[];
  matchCount: number;
  truncated: boolean;
}

interface RipgrepProgram {
  filename: string;
  env: NodeJS.ProcessEnv;
  spawn?: (args: readonly string[], cwd: string, signal: AbortSignal) => ChildProcess;
  mapPath?: (file: string) => string;
  unmapPath?: (filename: string) => string;
}

export function isDiscoverablePath(relative: string): boolean {
  return relative.split(/[\\/]/).every((segment) => !excluded.test(segment));
}

const relativePath = (root: string, target: string) => path.relative(root, target).split(path.sep).join('/');

async function* filesBelow(
  target: string,
  signal: AbortSignal,
  rootBound?: string,
  strictSymlinks = false,
): AsyncGenerator<{ file: string; mtimeMs: number }> {
  signal.throwIfAborted();
  const info = await lstat(target);
  if (strictSymlinks && info.isSymbolicLink()) {
    throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory');
  }
  if (info.isFile() && info.nlink === 1) {
    yield { file: target, mtimeMs: info.mtimeMs };
  } else if (info.isDirectory()) {
    const real = await realpath(target);
    if (path.relative(target, real) !== '') {
      if (strictSymlinks) {
        throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory');
      }
      return;
    }
    if (strictSymlinks && rootBound && !isContainedPath(rootBound, real)) {
      throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory');
    }
    for await (const entry of await opendir(target)) {
      signal.throwIfAborted();
      if (!isDiscoverablePath(entry.name)) continue;
      const childPath = path.join(target, entry.name);
      if (entry.isSymbolicLink()) {
        if (strictSymlinks) {
          const realChild = await realpath(childPath).catch(() => undefined);
          if (!realChild || (rootBound && !isContainedPath(rootBound, realChild))) {
            throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory');
          }
        }
        continue;
      }
      if (entry.isDirectory() || entry.isFile()) {
        yield* filesBelow(childPath, signal, rootBound, strictSymlinks);
      }
    }
  }
}

export async function globWorkspace(
  { root, target, strictSymlinks = false }: SearchScope,
  pattern: string,
  limit: number,
  signal: AbortSignal,
) {
  const matches: { path: string; mtimeMs: number }[] = [];
  let totalMatched = 0;
  const mostRecentFirst = (first: (typeof matches)[number], second: (typeof matches)[number]) =>
    second.mtimeMs - first.mtimeMs || first.path.localeCompare(second.path, 'en');
  for await (const { file, mtimeMs } of filesBelow(target, signal, root, strictSymlinks)) {
    if (!path.posix.matchesGlob(relativePath(target, file), pattern)) continue;
    matches.push({ path: relativePath(root, file), mtimeMs });
    totalMatched++;
    if (matches.length === 2 * limit) matches.sort(mostRecentFirst).splice(limit);
  }
  const paths = matches
    .sort(mostRecentFirst)
    .slice(0, limit)
    .map((match) => match.path);
  return { paths, totalMatched, truncated: totalMatched > paths.length };
}

function matchesInclude(options: GrepOptions, file: string): boolean {
  const { include } = options;
  if (!include) return true;
  const relative = relativePath(options.target, file) || path.basename(file);
  return path.posix.matchesGlob(include.includes('/') ? relative : path.basename(file), include);
}

function formatLine(row: SearchLine): string {
  const separator = row.kind === 'match' ? ':' : '-';
  return [row.path, row.line, row.text].join(separator);
}

export function grepText(result: GrepResult): string {
  const summary = result.truncated
    ? `${result.matchCount} matching lines (truncated)`
    : `${result.matchCount} matching lines`;
  return [summary, ...result.lines.map(formatLine)].join('\n');
}

function grepOutput(limit: number) {
  const result: GrepResult = { lines: [], matchCount: 0, truncated: false };
  // Budget for both the display text and the structured rows, including JSON escaping.
  let bytes = 256;
  function add(row: SearchLine, clipped = false): boolean {
    const cost =
      Buffer.byteLength(JSON.stringify(row)) + Buffer.byteLength(JSON.stringify(formatLine(row))) + 4;
    if ((row.kind === 'match' && result.matchCount >= limit) || bytes + cost > maxGrepBytes) {
      result.truncated = true;
      return false;
    }
    bytes += cost;
    result.lines.push(row);
    if (row.kind === 'match') result.matchCount++;
    if (clipped) result.truncated = true;
    return true;
  }
  return { result, add };
}

function rowText(text: string) {
  const prefix = text.slice(0, maxLineChars).replace(/[\uD800-\uDBFF]$/, '');
  return { text: prefix, clipped: text.length > maxLineChars };
}

async function readSearchText(file: string, signal: AbortSignal, consume?: (text: string) => void) {
  if (path.relative(file, await realpath(file)) !== '') return false;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return false;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for await (const chunk of handle.createReadStream({ signal, autoClose: false })) {
      const bytes = chunk as Buffer;
      if (bytes.includes(0)) return false;
      let text: string;
      try {
        text = decoder.decode(bytes, { stream: true });
      } catch {
        return false; // Invalid UTF-8 is treated as binary.
      }
      consume?.(text);
    }
    try {
      decoder.decode();
    } catch {
      return false; // An incomplete final code point also makes the file binary.
    }
    const current = await handle.stat();
    return info.size === current.size && info.mtimeMs === current.mtimeMs && info.ctimeMs === current.ctimeMs;
  } finally {
    await handle.close();
  }
}

async function* ripgrepRecords(stdout: NodeJS.ReadableStream) {
  let pending = Buffer.alloc(0);
  let nameEnd = -1;
  for await (const chunk of stdout) {
    pending = Buffer.concat([pending, chunk as Buffer]);
    for (;;) {
      // NUL terminates the path, which may itself contain a newline on POSIX.
      if (nameEnd < 0) nameEnd = pending.indexOf(0);
      if (nameEnd < 0) break;
      const end = pending.indexOf(10, nameEnd + 1);
      if (end < 0) break;
      yield [pending.toString('utf8', 0, nameEnd), pending.toString('utf8', nameEnd + 1, end)] as const;
      pending = pending.subarray(end + 1);
      nameEnd = -1;
    }
  }
}

async function runRipgrep(
  program: RipgrepProgram,
  files: string[],
  options: GrepOptions,
  signal: AbortSignal,
  output: ReturnType<typeof grepOutput>,
): Promise<boolean> {
  const mappedFiles = program.mapPath ? files.map(program.mapPath) : files;
  const args = [
    '--no-config',
    '--color',
    'never',
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--null',
    '--sort',
    'path',
    '--crlf',
    // Keep stdout framed as search records even if rg encounters a binary file.
    // Only files that pass the UTF-8/NUL check below contribute results.
    '--text',
    '--no-context-separator',
    '--max-columns',
    String(4 * (maxLineChars + 1)),
    '--max-columns-preview',
    '--max-count',
    String(options.limit + 1),
    '--context',
    String(options.contextLines),
    ...(options.ignoreCase ? ['--ignore-case'] : []),
    ...(options.literal ? ['--fixed-strings'] : []),
    '-e',
    options.pattern,
    '--',
    ...(mappedFiles.length ? mappedFiles : ['-']),
  ];
  const child = program.spawn
    ? program.spawn(args, options.root, signal)
    : spawn(program.filename, args, {
        cwd: options.root,
        signal,
        env: program.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
  const closed = once(child, 'close').then(
    ([code]) => ({ code: code as number | null }),
    (error: unknown) => ({ error }),
  );
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(0, 2048);
  });
  const allowed = new Set(files);
  let currentFile: string | undefined;
  let textFile = false;
  try {
    for await (const [filename, value] of ripgrepRecords(child.stdout!)) {
      const file = program.unmapPath ? program.unmapPath(filename) : path.resolve(options.root, filename);
      if (!allowed.has(file)) continue;
      if (file !== currentFile) {
        currentFile = file;
        textFile = await readSearchText(file, signal);
      }
      if (!textFile) continue;
      const match = /^(\d+)([:-])(.*)$/s.exec(value);
      if (!match) continue;
      const { text, clipped } = rowText(match[3]!.replace(/\r$/, ''));
      if (
        !output.add(
          {
            path: relativePath(options.root, file),
            line: Number(match[1]),
            text,
            kind: match[2] === ':' ? 'match' : 'context',
          },
          clipped,
        )
      )
        return false;
    }
    signal.throwIfAborted();
    const exit = await closed;
    if ('error' in exit) throw exit.error;
    if (exit.code === 0 || exit.code === 1) return true;
    if (stderr.includes('regex parse error')) throw new RuntimeError('INVALID_REGEX', stderr.trim());
    throw new RuntimeError('GREP_FAILED', stderr.trim() || 'ripgrep could not complete the search');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function ripgrep(
  program: RipgrepProgram,
  options: GrepOptions,
  signal: AbortSignal,
): Promise<GrepResult> {
  const output = grepOutput(options.limit);
  let files: string[] = [];
  let argumentChars = 0;
  for await (const { file } of filesBelow(
    options.target,
    signal,
    options.root,
    options.strictSymlinks === true,
  )) {
    if (!matchesInclude(options, file)) continue;
    // Keep explicit paths below Windows' command-line limit, including quoting and the regex.
    if (files.length && argumentChars + file.length + 3 > 12_000) {
      if (!(await runRipgrep(program, files, options, signal, output))) return output.result;
      files = [];
      argumentChars = 0;
    }
    files.push(file);
    argumentChars += file.length + 3;
  }
  await runRipgrep(program, files, options, signal, output);
  return output.result;
}

async function nodeGrep(options: GrepOptions): Promise<GrepResult> {
  const signal = new AbortController().signal;
  const output = grepOutput(options.limit);
  const pattern = options.literal ? options.pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') : options.pattern;
  const regex = new RegExp(pattern, options.ignoreCase ? 'iu' : 'u');
  for await (const { file } of filesBelow(
    options.target,
    signal,
    options.root,
    options.strictSymlinks === true,
  )) {
    if (!matchesInclude(options, file)) continue;
    const filename = relativePath(options.root, file);
    const fileOutput = grepOutput(options.limit - output.result.matchCount);
    const context: ReturnType<typeof fileOutputLine>[] = [];
    let line = 0;
    let trailingContext = 0;
    let printedThrough = 0;
    let pending: string[] = [];
    let full = false;

    function fileOutputLine(text: string, kind: SearchLine['kind']) {
      const preview = rowText(text);
      return { row: { path: filename, line, text: preview.text, kind }, clipped: preview.clipped };
    }

    function add({ row, clipped }: ReturnType<typeof fileOutputLine>) {
      if (full || row.line <= printedThrough) return;
      full = !fileOutput.add(row, clipped);
      printedThrough = row.line;
    }

    function consumeLine(text: string) {
      line++;
      if (regex.test(text)) {
        for (const row of context) add(row);
        add(fileOutputLine(text, 'match'));
        trailingContext = options.contextLines;
      } else if (trailingContext > 0) {
        add(fileOutputLine(text, 'context'));
        trailingContext--;
      }
      if (options.contextLines) {
        if (context.length === options.contextLines) context.shift();
        context.push(fileOutputLine(text, 'context'));
      }
    }

    const textFile = await readSearchText(file, signal, (chunk) => {
      if (full) return;
      const parts = chunk.split('\n');
      if (parts.length === 1) {
        pending.push(chunk);
        return;
      }
      // Join an unfinished line once, even when a minified file spans many chunks.
      pending.push(parts[0]!);
      parts[0] = pending.join('');
      pending = [parts.pop()!];
      for (const part of parts) {
        consumeLine(part.endsWith('\r') ? part.slice(0, -1) : part);
        if (full) break;
      }
    });
    if (!textFile) continue;
    if (!full) {
      const last = pending.join('');
      if (last) consumeLine(last);
    }
    for (const row of fileOutput.result.lines) {
      if (!output.add(row)) return output.result;
    }
    output.result.truncated ||= fileOutput.result.truncated;
    if (full) break;
  }
  return output.result;
}

// A JavaScript regex can backtrack indefinitely. Keep it off the Host event loop so abort can terminate it.
if (!isMainThread && workerData?.workspaceGrep) {
  const port = parentPort!;
  void nodeGrep(workerData.workspaceGrep as GrepOptions).then(
    (result) => port.postMessage({ result }),
    (error: unknown) => port.postMessage({ invalidRegex: error instanceof SyntaxError }),
  );
}

async function grepInWorker(options: GrepOptions, signal: AbortSignal): Promise<GrepResult> {
  signal.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: { workspaceGrep: options },
  });
  const abort = () => {
    void worker.terminate();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const [response] = await Promise.race([
      once(worker, 'message'),
      once(worker, 'exit').then(() => {
        signal.throwIfAborted();
        throw new RuntimeError('GREP_FAILED', 'The JavaScript search worker exited unexpectedly');
      }),
    ]);
    if (response.result) return response.result as GrepResult;
    if (response.invalidRegex)
      throw new RuntimeError('INVALID_REGEX', 'Invalid JavaScript regular expression');
    throw new RuntimeError('GREP_FAILED', 'The JavaScript search could not complete');
  } finally {
    signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

export async function grepWorkspace(options: GrepOptions, signal: AbortSignal, program?: RipgrepProgram) {
  if (/[\0\r\n]/.test(options.pattern))
    throw new RuntimeError(
      options.literal ? 'INVALID_ARGUMENTS' : 'INVALID_REGEX',
      options.literal
        ? 'Use single-line text without NUL characters'
        : 'Use a single-line regular expression without NUL characters',
    );
  if (program) {
    try {
      return await ripgrep(program, options, signal);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        !(error as Error).message.startsWith('spawn ')
      )
        throw error;
    }
  }
  return grepInWorker(options, signal);
}
