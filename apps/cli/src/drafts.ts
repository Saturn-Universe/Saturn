import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface Draft {
  text: string;
  cursor: number;
}
export class Drafts {
  private undoStack: Draft[] = [];
  private stash?: Draft;
  private pasted = new Map<string, string>();
  private serial = 0;
  remember(text: string, cursor: number) {
    if (this.undoStack.at(-1)?.text === text) return;
    this.undoStack.push({ text, cursor });
    if (this.undoStack.length > 80) this.undoStack.shift();
  }
  undo() {
    return this.undoStack.pop();
  }
  clearUndo() {
    this.undoStack = [];
  }
  swap(text: string, cursor: number) {
    const saved = this.stash;
    if (text) this.stash = { text, cursor };
    else delete this.stash;
    return saved ?? { text: '', cursor: 0 };
  }
  fold(text: string) {
    const count = text.split('\n').length;
    if (count < 8 && text.length < 800) return text;
    const token = '[粘贴 #' + ++this.serial + ' · ' + count + ' 行]';
    this.pasted.set(token, text);
    return token;
  }
  expand(text: string) {
    return text.replace(/\[粘贴 #\d+ · \d+ 行\]/g, (key) => this.pasted.get(key) ?? key);
  }
  snap(text: string, cursor: number, backward: boolean) {
    if (!this.pasted.size) return cursor;
    for (const match of text.matchAll(/\[粘贴 #\d+ · \d+ 行\]/g)) {
      const end = match.index + match[0].length;
      if (cursor > match.index && cursor < end && this.pasted.has(match[0]))
        return backward ? match.index : end;
    }
    return cursor;
  }
  removePaste(text: string, cursor: number, backward: boolean) {
    for (const match of text.matchAll(/\[粘贴 #\d+ · \d+ 行\]/g)) {
      const start = match.index,
        end = start + match[0].length;
      if (
        this.pasted.has(match[0]) &&
        (backward ? cursor > start && cursor <= end : cursor >= start && cursor < end)
      )
        return { text: text.slice(0, start) + text.slice(end), cursor: start };
    }
    return undefined;
  }
  prune(text: string) {
    const keep = [text, this.stash?.text, ...this.undoStack.map((d) => d.text)];
    for (const token of this.pasted.keys())
      if (!keep.some((s) => s?.includes(token))) this.pasted.delete(token);
  }
}

export function externalEdit(text: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'saturn-edit-'));
  try {
    const filename = path.join(dir, 'prompt.md');
    writeFileSync(filename, text, { mode: 0o600 });
    const command =
      process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad.exe' : 'vi');
    const [program, ...args] = (command.match(/"[^"]+"|'[^']+'|[^\s]+/g) ?? []).map((arg) =>
      arg.replace(/^(['"])(.*)\1$/, '$2'),
    );
    if (!program) throw new Error('请设置 EDITOR');
    const result = spawnSync(program, [...args, filename], { stdio: 'inherit', shell: false });
    if (result.status !== 0) throw new Error('编辑器未正常退出，已保留草稿');
    if (statSync(filename).size > 1024 * 1024) throw new Error('草稿超过 1 MiB');
    return readFileSync(filename, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
