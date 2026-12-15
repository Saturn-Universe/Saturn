// Run after building: node scripts/bench-resume.mjs <test-workspace> <installed-mode>
import path from 'node:path';
import { mock } from 'node:test';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { startRepl } from '../apps/cli/dist/repl.js';

const [workspace, modeRef] = process.argv.slice(2);
if (!workspace || !modeRef) throw new Error('Expected a test workspace and mode ref');
const input = new PassThrough();
input.isTTY = true;
input.setRawMode = () => input;
Object.defineProperty(process, 'stdin', { value: input });
Object.defineProperties(process.stdout, {
  isTTY: { value: true },
  columns: { value: 130 },
  rows: { value: 35 },
});

let firstFrameMs;
let submitted;
let waitHintMs;
let result;
const key = (text) => input.write(text);
const exit = () => key('/exit\r');
const timeout = setTimeout(() => {
  console.error('Timed out waiting for the resume result');
  process.exitCode = 1;
  key('\x1b[27u');
  exit();
}, 60_000);
mock.method(process.stdout, 'write', (chunk) => {
  const frame = stripVTControlCharacters(String(chunk));
  if (firstFrameMs === undefined && (frame.includes('◎ >') || frame.includes('❯ 输入任务'))) {
    firstFrameMs = performance.now();
    setImmediate(() => {
      // A trailing space submits the same bare command with older command palettes too.
      key('/resume ');
      submitted = performance.now();
      key('\r');
    });
  }
  if (submitted !== undefined && !result) {
    if (waitHintMs === undefined && frame.includes('正在启动 Saturn，随后恢复会话'))
      waitHintMs = performance.now() - submitted;
    const picker = frame.includes('Resume Session') && !frame.includes('正在加载…');
    if (picker || frame.includes('没有可恢复的历史会话')) {
      result = { kind: picker ? 'picker' : 'empty', submitToListMs: performance.now() - submitted };
      setImmediate(() => {
        if (picker) key('\x1b[27u');
        exit();
      });
    }
  }
  return true;
});
try {
  await startRepl({ workdir: path.resolve(workspace), modeRef });
} finally {
  clearTimeout(timeout);
  mock.restoreAll();
}
if (!result) throw new Error('No list was rendered');
console.log(JSON.stringify({ modeRef, firstFrameMs, waitHintMs, ...result }));
