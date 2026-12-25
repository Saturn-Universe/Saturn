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

const telemetry = Array.from(
  { length: 1024 },
  (_, i) =>
    'unit=backend shard=2-' +
    i +
    ' elapsed_ms=' +
    (i === 312 ? 9000 : 5) +
    ' scanned=' +
    (i === 800 ? 1 : 500) +
    ' status=PASS',
);

it.each(['\n', '\r\n'])(
  'bounds successful telemetry but preserves constraints and complete extrema with %j',
  (eol) => {
    const original = [
      'Do not deploy.',
      ...telemetry,
      'Release pending. Receipt R-214.',
      ...telemetry,
      'Use the corrected limit of 7.',
    ].join(eol);
    const result = packSummaryRecords(original);
    expect(result.length).toBeLessThan(original.length / 20);
    expect(result.match(/1024 successful records/g)).toHaveLength(2);
    expect(result).toContain('backend 2-0 5 500 PASS' + eol);
    expect(result).toContain('backend 2-312 9000 500 PASS' + eol);
    expect(result).toContain('backend 2-800 5 1 PASS' + eol);
    expect(result).toContain('backend 2-1023 5 500 PASS' + eol);
    expect(result.startsWith('Do not deploy.' + eol)).toBe(true);
    expect(result.split('Release pending. Receipt R-214.')).toHaveLength(2);
    expect(result.endsWith('Use the corrected limit of 7.')).toBe(true);
  },
);

it('retains every cell on exception, unfamiliar data or explicit row-level requirements', () => {
  const rows = [...telemetry, ...telemetry];
  const original = rows.join('\n');
  for (const text of [
    original.replace(
      '2-512 elapsed_ms=5 scanned=500 status=PASS',
      '2-512 elapsed_ms=5 scanned=500 status=FAIL',
    ),
    original.replace('2-512 elapsed_ms=5', '2-512 elapsed_ms=unknown'),
    original.replace('backend shard=2-512', 'different shard=2-512'),
    original.replaceAll('scanned=', 'receipt='),
    original.replaceAll('unit=backend', 'unit=backend note=hold'),
    original.replaceAll('status=PASS', 'status=PARTIAL'),
    '保留每一行原始数据。\n' + original,
    original + '\nCompare all records.',
  ])
    expect(expand(packSummaryRecords(text), '\n') === text).toBe(true);
});
