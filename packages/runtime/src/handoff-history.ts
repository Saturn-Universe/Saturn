// Only the historical copy is budgeted. The summarizer still sees the full
// previous handoff, and its replacement synopsis is kept outside this copy.
const carryBytes = 32 * 1024;
const stateHeader = 'Task history (quoted excerpts, oldest first, later user updates take precedence):';
const stateEnd = '[End task history]';
const scopeCondition =
  /后续|稍后|之后|之前|目前|暂时|除非|直到|仅限|\b(?:until|unless|later|for now|before|only if)\b/i;
const labels = {
  goal: /^(?:goal|objective|目标|任务目标)[:：]/i,
  constraint: /^(?:constraint|restriction|约束|限制)[:：]/i,
  decision: /^(?:decision|rationale|rejected|决策|理由|否决)[:：]/i,
  update: /^(?:correction|revision|更正|修订)[:：]/i,
  progress: /^(?:completed|verified|已完成|已验证)[:：]/i,
  pending: /^(?:pending|next steps?|blocked|待办|下一步|阻塞)[:：]/i,
  // Keep the condition with the restriction. Rephrasing can turn a temporary
  // restriction into a permanent one, or extend it to an unrelated action.
  scope: {
    test(line: string) {
      return (
        scopeCondition.test(line) &&
        /不要|请勿|不得|禁止|不允许|严禁|不能|\b(?:do not|don't|must not|never|cannot)\b/i.test(line)
      );
    },
  },
};
type Kind = keyof typeof labels;
const kinds = Object.keys(labels) as Kind[];
const sensitive =
  /(?:password|secret|credential|authorization|api[-_ ]?key|token\s*[:=]|密钥|令牌|口令|密码|sk-)/i;

export function splitTaskHistory(body: string) {
  const at = body.lastIndexOf('\n\n' + stateHeader + '\n');
  if (at < 0 || !body.endsWith('\n' + stateEnd)) return { body, lines: [] };
  const rows = body.slice(at + stateHeader.length + 3, -stateEnd.length - 1).split('\n');
  const lines: string[] = [];
  for (const row of rows) {
    const match = /^> \[([a-z]+)\] (.+)$/.exec(row);
    if (!match || !kinds.some((kind) => kind === match[1] && labels[kind].test(match[2]!)))
      return { body, lines: [] };
    lines.push(match[2]!);
  }
  return { body: body.slice(0, at), lines };
}

// Do not infer that a plan was executed. These are user-authored historical
// statements, separate from the model's interpretation and tool evidence.
export function taskHistory(parts: Iterable<string>, alreadyQuoted = '') {
  const rows = new Map<string, Kind>();
  for (const text of parts) {
    // Skip unlabelled bulk data before allocating a string for every row.
    if (!/[:：]/.test(text) && !scopeCondition.test(text)) continue;
    for (const match of text.matchAll(/[^\r\n]+/g)) {
      const line = match[0].trim();
      if (line.length > 384) continue;
      const kind = /[:：]/.test(line)
        ? kinds.find((k) => labels[k].test(line))
        : labels.scope.test(line)
          ? 'scope'
          : undefined;
      if (
        !kind ||
        sensitive.test(line) ||
        Buffer.byteLength(line) > 512 ||
        (kind !== 'scope' && alreadyQuoted.includes('\n> ' + line + '\n'))
      )
        continue;
      rows.delete(line);
      rows.set(line, kind);
      const same = [...rows].filter(([, k]) => k === kind);
      // Keep the original goal as well as subsequent revisions.
      if (same.length > 4) rows.delete(same[kind === 'goal' ? 1 : 0]![0]);
    }
  }
  if (!rows.size) return '';
  return (
    '\n\n' +
    stateHeader +
    '\n' +
    [...rows].map(([line, k]) => '> [' + k + '] ' + line).join('\n') +
    '\n' +
    stateEnd
  );
}

export function carryHistory(body: string) {
  const lines = body.split('\n').map((line) => (line.startsWith('> ') ? line : '> ' + line));
  const full = lines.join('\n');
  if (Buffer.byteLength(full) <= carryBytes) return { text: full, excerpt: false };

  // Prefer the earliest task and the newest evidence over nested summaries.
  // Select whole lines in chronological order. Do not splice partial IDs.
  const note = '> [Older details condensed. Check retained tool results for exact evidence.]';
  let remaining = carryBytes - Buffer.byteLength(note) - 1;
  const kept = new Set<number>();
  const select = (i: number) => {
    const cost = Buffer.byteLength(lines[i]!) + 1;
    if (kept.has(i) || cost > remaining || lines[i] === note) return;
    remaining -= cost;
    kept.add(i);
  };
  // Recursive headers and model recaps precede the original objective.
  const seen = new Set<string>();
  for (let i = 0; i < lines.length && seen.size < 12; i++) {
    const line = lines[i]!;
    if (
      line.trim() === '>' ||
      line === note ||
      /^> (?:## Source |Earlier )/.test(line) ||
      Buffer.byteLength(line) > 512 ||
      seen.has(line)
    )
      continue;
    seen.add(line);
    select(i);
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (
      line.length <= 512 &&
      /receipt|tool_call_id|禁止|不得|未经|批准|签字|发布|部署| = |\b(?:must not|do not|never|approved|released|deployed)\b/i.test(
        line,
      )
    )
      select(i);
  }
  for (let i = lines.length - 1; i >= 0 && remaining > 3; i--) {
    if (
      lines[i]!.trim() !== '>' &&
      !/^> (?:## Source \d+|Earlier (?:handoff|assistant reply) \(.+\):|\[Older details condensed\.)/.test(
        lines[i]!,
      )
    )
      select(i);
  }
  return { text: [note, ...lines.filter((_, i) => kept.has(i))].join('\n'), excerpt: true };
}
