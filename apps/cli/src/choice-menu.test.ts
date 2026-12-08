import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { chooseFromPages, chooseManyFromPages, chooseInTerminal } from './choice-menu.js';
import { askChoice } from './menu.js';

const items = Array.from({ length: 20 }, (_, index) => ({
  label: `model-${index + 1}`,
  ...(index === 18 ? { search: 'rare display name' } : {}),
}));

it('pages and filters the numbered selector while retaining original model numbers', async () => {
  const question = vi
    .fn()
    .mockResolvedValueOnce('n')
    .mockResolvedValueOnce('/no matches')
    .mockResolvedValueOnce('/rare display')
    .mockResolvedValueOnce('19');
  const lines: string[] = [];
  expect(await chooseFromPages({ question }, (line) => lines.push(line), 'Model', items)).toBe(18);
  expect(lines.slice(0, 9)).toEqual([
    'Model  ·  1/3 页',
    ...items.slice(0, 8).map((item, index) => `  ${index + 1}. ${item.label}`),
  ]);
  expect(lines.slice(9, 11)).toEqual(['Model  ·  2/3 页', '  9. model-9']);
  expect(lines).toContain('没有匹配的模型。');
  expect(lines.at(-1)).toBe('  19. model-19');
  expect(lines.join('\n')).not.toContain('\x1b');
});

it('cancels before choosing a model', async () => {
  const question = vi.fn().mockResolvedValue('q');
  await expect(chooseFromPages({ question }, () => {}, 'Model', items)).rejects.toMatchObject({
    code: 'USAGE',
  });
});

it('confirms only checked rows across pages and search, with space toggling the check', async () => {
  const input = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode: vi.fn(),
  }) as unknown as NodeJS.ReadStream;
  const output = Object.assign(new PassThrough(), {
    rows: 12,
    columns: 100,
  }) as unknown as NodeJS.WriteStream;
  let text = '';
  output.on('data', (chunk) => {
    text += String(chunk);
  });
  const selected = chooseInTerminal(input, output, 'Model', items, true);
  const key = (name: string, char?: string) => input.emit('keypress', char, { name });
  key('return');
  expect(text).toContain('先按空格勾选');
  key('space', ' ');
  key('pagedown');
  key('space', ' ');
  key('space', ' ');
  key('slash', '/');
  for (const char of 'rare display') key(char, char);
  key('return');
  key('space', ' ');
  key('return');
  await expect(selected).resolves.toEqual([0, 18]);
  expect(text).toContain('[x] 19.');
  expect(input.setRawMode).toHaveBeenLastCalledWith(false);
});

it('accepts specific model numbers in the numbered fallback', async () => {
  const question = vi.fn().mockResolvedValueOnce('n').mockResolvedValueOnce('19, 2, 19');
  await expect(chooseManyFromPages({ question }, () => {}, 'Model', items)).resolves.toEqual([18, 1]);
});

it('uses interactive arrow-key choose() in askChoice when supported by the prompt', async () => {
  const choose = vi.fn(async () => 1);
  const question = vi.fn();
  const printed: string[] = [];
  const selected = await askChoice(
    { question, choose, close() {} },
    (line) => printed.push(line),
    '选择操作',
    ['第一项', '第二项'],
    0,
  );
  expect(selected).toBe(1);
  expect(choose).toHaveBeenCalledWith('选择操作', [{ label: '第一项', detail: '默认' }, { label: '第二项' }]);
  expect(question).not.toHaveBeenCalled();
  expect(printed).toEqual([]);
});
