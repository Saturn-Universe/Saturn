// Only the summarizer uses this projection. Transpose ordinary records
// losslessly. For bulk operational telemetry, represent long all-success
// runs by their count, boundary rows and complete rows at metric extrema.
// A single unknown column or exception disables reduction for the block.
const metric =
  /^(?:(?:elapsed|latency|duration|cpu|time)_(?:ms|us|ns)|bytes|scanned|processed|hits|misses|ok|skip|cache|count|size_bytes)$/i;
const dimension = /^(?:component|service|unit|worker|region|host|operation)$/i;
const status = /^(?:status|result|outcome)$/i;

function telemetry(fields: string[], rows: string[][], eol: string): string | undefined {
  if (rows.length < 512 || new Set(fields).size !== fields.length || !fields.some((key) => status.test(key)))
    return;
  const keep = new Set([0, rows.length - 1]);
  let metrics = 0;
  for (const [column, key] of fields.entries()) {
    const first = rows[0]![column]!;
    if (metric.test(key)) {
      metrics++;
      let min = Infinity,
        max = -Infinity,
        low = 0,
        high = 0;
      for (let i = 0; i < rows.length; i++) {
        const raw = rows[i]![column]!;
        if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(raw)) return;
        const n = Number(raw);
        if (n < min) {
          min = n;
          low = i;
        }
        if (n > max) {
          max = n;
          high = i;
        }
      }
      keep.add(low);
      keep.add(high);
    } else if (status.test(key) || dimension.test(key)) {
      if (status.test(key) && !/^(?:PASS|OK|SUCCESS)$/i.test(first)) return;
      if (rows.some((row) => row[column] !== first)) return;
    } else if (/^(?:sample|rev|hash|trace_id|span_id)$/i.test(key)) {
      if (rows.some((row) => !/^[\da-f]{1,64}$/i.test(row[column]!))) return;
    } else if (/^(?:shard|partition|seq|index)$/i.test(key)) {
      if (rows.some((row) => !/^\d+(?:-\d+)?$/.test(row[column]!))) return;
    } else return;
  }
  if (metrics < 2) return;
  return [
    '[Telemetry: ' +
      rows.length +
      ' successful records. Only first, last and metric extrema shown. Other rows omitted.]',
    '[Record columns: ' + fields.join(' ') + ']',
    ...[...keep].sort((a, b) => a - b).map((i) => rows[i]!.join(' ')),
    '[End records]',
  ].join(eol);
}

export function requiresAllRows(text: string) {
  return /(?:逐行|逐条|每一?[行条]|全部原始|完整日志|(?:保留|列出)(?:所有|全部)(?:记录|日志|数据|样本)|\b(?:verbatim|per[- ]row|raw logs?|full logs?|(?:each|every|all) (?:raw )?(?:rows?|records?|lines?))\b)/i.test(
    text,
  );
}

export function packSummaryRecords(text: string, allowReduction = !requiresAllRows(text)): string {
  if (text.length < 32_768 || !text.includes('=')) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const reduceTelemetry = text.length >= 65_536 && allowReduction;
  let packed = false;
  const output: string[] = [];
  let fields: string[] = [];
  let values: string[][] = [];

  function flush(end: number) {
    if (values.length >= 16) {
      const reduced = reduceTelemetry ? telemetry(fields, values, eol) : undefined;
      if (reduced) output.push(reduced);
      else
        output.push(
          '[Record columns: ' + fields.join(' ') + ']',
          values.map((row) => row.join(' ')).join(eol),
          '[End records]',
        );
      packed = true;
    } else {
      for (let i = end - values.length; i < end; i++) output.push(lines[i]!);
    }
    values = [];
    fields = [];
  }

  for (const [i, line] of lines.entries()) {
    const cells = line.length <= 4096 && line.includes('=') ? line.split(' ') : [];
    // Reuse the validated column names on the common path. A change of
    // layout must still start a new block, and ambiguous cells stay verbatim.
    if (
      fields.length &&
      cells.length === fields.length &&
      cells.every((cell, j) => cell[fields[j]!.length] === '=' && cell.startsWith(fields[j]!))
    ) {
      const row = cells.map((cell, j) => cell.slice(fields[j]!.length + 1));
      if (row.every((value) => /^[^\s="'\\]+$/.test(value))) {
        values.push(row);
        continue;
      }
    }
    const keys: string[] = [];
    const row: string[] = [];
    if (cells.length >= 4 && cells.length <= 64) {
      for (const cell of cells) {
        const pair = /^([A-Za-z_][\w.-]{0,47})=([^\s="'\\]+)$/.exec(cell);
        if (!pair) break;
        keys.push(pair[1]!);
        row.push(pair[2]!);
      }
    }
    if (!keys.length || keys.length !== cells.length) {
      flush(i);
      output.push(line);
      continue;
    }
    if (keys.length !== fields.length || keys.some((key, index) => key !== fields[index])) flush(i);
    fields = keys;
    values.push(row);
  }
  flush(lines.length);
  if (!packed) return text;
  const result = output.join(eol);
  return result.length < text.length ? result : text;
}
