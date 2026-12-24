import { expect, it } from 'vitest';
import { packSummaryRecords } from '../packages/runtime/src/summary-records.js';

function expand(text: string, eol: string) {
  let keys: string[] | undefined;
  const restored: string[] = [];
  for (const line of text.split(eol)) {
    if (line.startsWith('[Record columns: ')) {
      expect(keys).toBeUndefined();
      keys = line.slice('[Record columns: '.length, -1).split(' ');
    } else if (line === '[End records]') {
      expect(keys).toBeDefined();
      keys = undefined;
    } else if (keys) {
      const values = line.split(' ');
      if (values.length !== keys.length) throw new Error('Malformed row');
      restored.push(keys.map((key, i) => key + '=' + values[i]).join(' '));
    } else restored.push(line);
  }
  expect(keys).toBeUndefined();
  return restored.join(eol);
}

const records = Array.from(
  { length: 1024 },
  (_, i) =>
    'component=indexer worker_id=' + i + ' latency.ms=' + i / 10 + ' result=' + (i === 500 ? 'FAIL' : 'OK'),
);

it.each(['\n', '\r\n'])(
  'preserves every value, exception, key change and intervening line with %j',
  (eol) => {
    const original = [
      'Do not delete old output.',
      ...records,
      '',
      '更正：等待 QA 批准。',
      ...records.slice(0, 15),
      'component=quoted worker_id=5 latency.ms=6 result="not valid"',
      ...records.slice(0, 16).map((line) => line.replace('result=', '状态=')),
      ...records.slice(0, 16).map((line) => line.replace('result=', 'state=')),
      ...records,
      '',
    ].join(eol);
    const packed = packSummaryRecords(original);
    expect(packed.length).toBeLessThan(original.length * 0.6);
    expect(packed).toContain('indexer 500 50 FAIL');
    expect(packed).toContain('更正：等待 QA 批准。');
    expect(packed).toContain('[Record columns: component worker_id latency.ms state]');
    expect(expand(packed, eol)).toBe(original);
  },
);

it('leaves short inputs, nonuniform lines, and quoted or ambiguous cells intact', () => {
  for (const input of [
    records.slice(0, 16).join('\n'),
    records.map((r) => r + '  extra=123').join('\n'),
    records.map((r) => r + ' note="two words"').join('\n'),
    records.map((r) => r + ' pair=a=b').join('\n'),
    records.map((r, i) => r + ' key' + i + '=v').join('\n'),
  ])
    expect(packSummaryRecords(input) === input).toBe(true);
});
