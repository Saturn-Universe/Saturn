import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, realpath, readFile, open } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);
async function git(root: string, args: string[]) {
  const { stdout } = await exec('git', ['--no-pager', '-c', 'color.ui=false', ...args], {
    cwd: root,
    maxBuffer: 2 * 1024 * 1024,
    timeout: 8000,
    windowsHide: true,
  });
  return stdout;
}
export async function workingDiff(root: string) {
  const flags = ['--no-ext-diff', '--no-textconv'];
  const status = await git(root, ['status', '--short', '--', '.']);
  if (!status) return '工作区没有改动';
  const detail = await git(root, ['diff', ...flags, 'HEAD', '--', '.']).catch(() =>
    git(root, ['diff', ...flags, '--', '.']).catch(() => git(root, ['diff', ...flags, '--stat', '--', '.'])),
  );
  return (status + '\n' + detail).slice(0, 64000);
}

const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
async function regular(root: string, name: string) {
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep) || (await realpath(file)) !== file) return;
  const meta = await lstat(file);
  if (!meta.isFile() || meta.nlink !== 1 || meta.size > 1024 * 1024) return;
  return file;
}

// Explicit one-run checkpoints. Keep original bytes in memory only, never
// move HEAD, touch the index, delete new files or overwrite subsequent edits.
export class FileCheckpoint {
  private root = '';
  private before = new Map<string, Buffer>();
  private after = new Map<string, string>();
  private state: 'idle' | 'armed' | 'running' | 'ready' = 'idle';
  async capture(cwd: string) {
    const root = await realpath(cwd);
    const names = (await git(root, ['ls-files', '-z', '--cached', '--', '.'])).split('\0').filter(Boolean);
    if (names.length > 5000) throw new Error('文件过多，请在较小的 Git 子目录创建检查点');
    const before = new Map<string, Buffer>();
    let size = 0;
    for (const name of names) {
      const file = await regular(root, name).catch(() => undefined);
      if (!file) continue;
      const data = await readFile(file);
      if (data.includes(0)) continue;
      size += data.length;
      if (size > 32 * 1024 * 1024) throw new Error('检查点超过 32 MiB，未替换已有检查点');
      before.set(name, data);
    }
    this.root = root;
    this.before = before;
    this.after.clear();
    this.state = 'armed';
    return { count: before.size, skipped: names.length - before.size };
  }
  start() {
    if (this.state === 'armed') this.state = 'running';
  }
  async finish() {
    if (this.state !== 'running') return;
    for (const [name, data] of this.before) {
      const file = await regular(this.root, name).catch(() => undefined);
      if (!file) continue;
      const hash = digest(await readFile(file));
      if (hash !== digest(data)) this.after.set(name, hash);
    }
    this.state = 'ready';
  }
  files() {
    return this.state === 'ready' ? [...this.after.keys()] : [];
  }
  async undo() {
    if (this.state !== 'ready') throw new Error('请先运行 /checkpoint，再执行一次任务');
    const restored: string[] = [];
    const skipped: string[] = [];
    for (const [name, hash] of this.after) {
      const file = await regular(this.root, name).catch(() => undefined);
      if (!file) {
        skipped.push(name);
        continue;
      }
      const handle = await open(file, 'r+');
      try {
        const meta = await handle.stat();
        const current = await lstat(file);
        if (
          !meta.isFile() ||
          meta.nlink !== 1 ||
          current.ino !== meta.ino ||
          current.dev !== meta.dev ||
          digest(await handle.readFile()) !== hash
        ) {
          skipped.push(name);
          continue;
        }
        const data = this.before.get(name)!;
        let offset = 0;
        while (offset < data.length) {
          const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
          if (!bytesWritten) throw new Error('无法继续写入 ' + name);
          offset += bytesWritten;
        }
        await handle.truncate(data.length);
        restored.push(name);
        this.after.delete(name);
      } finally {
        await handle.close();
      }
    }
    return { restored, skipped };
  }
}
