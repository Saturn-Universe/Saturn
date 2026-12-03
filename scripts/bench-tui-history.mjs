// Run after building the CLI. Measures local frame preparation with terminal I/O stubbed.
import { performance } from 'node:perf_hooks';
import { mock } from 'node:test';
import { createOrbitalTui } from '../apps/cli/dist/tui.js';

const records = 4000;
const samples = 25;
const tui = createOrbitalTui({
  hints: [],
  initialModel: {
    workdir: 'workspace',
    hostPhase: 'ready',
    profileLabel: 'local',
    credReady: true,
    workspaceTools: true,
    skillRefs: [],
    runCount: 0,
    turnCount: 0,
    todos: [],
    inboxCount: 0,
    activeRun: false,
    satellites: [],
    showSidebar: false,
    color: true,
  },
});
const history = Array.from({ length: records }, (_, i) => ({
  key: String(i),
  kind: i % 2 ? 'assistant' : 'user',
  text:
    i % 2
      ? `第 ${i} 条回复。这里是 **会议记录** 和本周的安排。`
      : `第 ${i} 条提问。请整理会议记录，并列出明天的日程。📅`,
}));

function measure(update) {
  const times = [];
  for (let i = 0; i < samples + 3; i++) {
    const start = performance.now();
    update(i);
    tui.renderNow();
    if (i >= 3) times.push(performance.now() - start);
  }
  return Number(times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3));
}

Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
Object.defineProperties(process.stdout, { columns: { value: 120 }, rows: { value: 36 } });
mock.method(process.stdout, 'write', () => true);
mock.method(process.stdin, 'resume', () => process.stdin);
mock.method(process.stdin, 'pause', () => process.stdin);
let result;
try {
  tui.prependHistory(history);
  tui.enter();
  result = {
    records,
    samples,
    telemetryMedianMs: measure((i) => tui.updateTelemetry({ turnCount: i })),
    tailEditMedianMs: measure((i) => tui.setEntry({ kind: 'assistant', text: `最新的回复 ${i}` }, 'latest')),
  };
} finally {
  tui.leave();
  mock.restoreAll();
}
console.log(JSON.stringify(result));
