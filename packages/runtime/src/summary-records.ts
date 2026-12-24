// Only the summarizer uses this projection. Repeated key=value records are
// transposed into a header and rows without sampling, truncating or reordering
// any values. Keep ambiguous input (including quoted cells) verbatim.
export function packSummaryRecords(text: string): string {
  if (text.length < 32_768 || !text.includes('=')) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  let packed = false;
  const output: string[] = [];
  let fields: string[] = [];
  let values: string[] = [];

  function flush(end: number) {
    if (values.length >= 16) {
      output.push('[Record columns: ' + fields.join(' ') + ']', values.join(eol), '[End records]');
      packed = true;
    } else {
      for (let i = end - values.length; i < end; i++) output.push(lines[i]!);
    }
    values = [];
    fields = [];
  }

  for (const [i, line] of lines.entries()) {
    const cells = line.length <= 4096 && line.includes('=') ? line.split(' ') : [];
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
    values.push(row.join(' '));
  }
  flush(lines.length);
  if (!packed) return text;
  const result = output.join(eol);
  return result.length < text.length ? result : text;
}
