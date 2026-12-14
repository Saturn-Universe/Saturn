import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_MODE_REF, type ModeSummary } from '@saturn-universe/protocol';

export interface ChangedFile {
  readonly path: string;
  readonly added?: number;
  readonly removed?: number;
  readonly kind: 'text' | 'binary' | 'untracked';
}
export function fileListEnabled(
  mode: string | undefined,
  summary: ModeSummary | undefined,
  override?: string,
) {
  if (override === '0' || override === '1') return override === '1';
  const ref = mode ?? summary?.ref ?? DEFAULT_MODE_REF;
  if (summary?.ref === ref && summary.diffSidebar !== undefined) return summary.diffSidebar;
  return ['default', 'coding'].includes(ref.split('@')[0]!);
}
const exec = promisify(execFile);
async function git(cwd: string, signal: AbortSignal, args: string[]) {
  const { stdout } = await exec(
    'git',
    [
      '--no-pager',
      '--no-optional-locks',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'color.ui=false',
      ...args,
    ],
    { cwd, signal, timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
  );
  return stdout;
}
async function diff(cwd: string, signal: AbortSignal, args: string[], file: string) {
  const flags = ['diff', '--no-textconv', '--no-ext-diff', '--relative', '--no-renames', ...args];
  try {
    return await git(cwd, signal, [...flags, 'HEAD', '--', file]);
  } catch (err) {
    if (signal.aborted) throw err;
    // In an unborn repository the staged and unstaged trees have no HEAD.
    try {
      await git(cwd, signal, ['rev-parse', '--verify', 'HEAD']);
    } catch {
      const cached = await git(cwd, signal, [...flags, '--cached', '--', file]);
      return cached + (await git(cwd, signal, [...flags, '--', file]));
    }
    throw err;
  }
}
export async function changedFiles(cwd: string, signal: AbortSignal): Promise<ChangedFile[]> {
  const stats = await diff(cwd, signal, ['--numstat', '-z'], '.');
  const files = new Map<string, ChangedFile>();
  for (const record of stats.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    const path = match[3]!,
      prev = files.get(path);
    files.set(
      path,
      match[1] === '-' || prev?.kind === 'binary'
        ? { path, kind: 'binary' }
        : {
            path,
            kind: 'text',
            added: (prev?.added ?? 0) + Number(match[1]),
            removed: (prev?.removed ?? 0) + Number(match[2]),
          },
    );
  }
  const untracked = await git(cwd, signal, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']);
  for (const path of untracked.split('\0')) if (path) files.set(path, { path, kind: 'untracked' });
  return [...files.values()];
}
export async function fileDiff(cwd: string, file: ChangedFile, signal: AbortSignal) {
  if (file.kind === 'untracked') return '未跟踪文件，尚无 Git 补丁。';
  if (file.kind === 'binary') return '二进制文件，无法显示文本差异。';
  const patch = await diff(cwd, signal, ['--patch'], file.path);
  return patch.length > 64000
    ? patch.slice(0, 64000) + '\n… 差异已截断，请在 Git 中查看完整内容。'
    : patch || '此文件已无差异。';
}

// Bounded, coalesced refreshes. Never start a process from the paint loop.
export class WorkspaceChanges {
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private request?: AbortController | undefined;
  private dirty = false;
  constructor(
    private root: string,
    private notify: (files: ChangedFile[], error?: string) => void,
  ) {}
  schedule() {
    if (this.timer) return;
    if (this.request) {
      this.dirty = true;
      return;
    }
    this.timer = setTimeout(() => this.refresh(), 600);
    this.timer.unref();
  }
  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.request = undefined;
    this.dirty = false;
  }
  refresh() {
    this.stop();
    const request = (this.request = new AbortController());
    const finish = (files: ChangedFile[], error?: string) => {
      if (this.request !== request) return;
      this.request = undefined;
      const again = this.dirty;
      this.dirty = false;
      this.notify(files, error);
      if (again) this.schedule();
    };
    void changedFiles(this.root, request.signal).then(
      (files) => finish(files),
      () => finish([], '无法加载 Git 差异。请确认工作区属于 Git 仓库，且输出未超过 2 MiB。'),
    );
  }
}
