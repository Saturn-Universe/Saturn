import { expect, it } from 'vitest';
import {
  ComposerLayout,
  locateCursor,
  offsetAtColumn,
  resolvePaletteAction,
  resolvePaletteState,
  wrapBuffer,
} from './composer.js';
import { SLASH_COMMAND_HINTS } from './slash-commands.js';

it('prefers the exact command on Enter until the user explicitly navigates', () => {
  const palette = resolvePaletteState('/mode', SLASH_COMMAND_HINTS, { skillRefs: [] })!;
  expect(resolvePaletteAction(palette, 0, 'enter', false)).toEqual({ kind: 'submit', text: '/mode' });
  expect(resolvePaletteAction(palette, 0, 'enter', true)).toEqual({ kind: 'submit', text: '/model' });
  expect(resolvePaletteAction(palette, 0, 'tab', false)).toEqual({ kind: 'edit', text: '/model' });
});

it('submits an exact /resume with Enter and keeps Tab available for an explicit ID', () => {
  const state = resolvePaletteState('/resume', SLASH_COMMAND_HINTS, { skillRefs: [] })!;
  expect(resolvePaletteAction(state, 0, 'enter', false)).toEqual({ kind: 'submit', text: '/resume' });
  expect(resolvePaletteAction(state, 0, 'tab', false)).toEqual({ kind: 'edit', text: '/resume ' });
});

it('keeps all matching slash commands and argument options available for navigation', () => {
  const options = Array.from({ length: 25 }, (_, index) => ({ value: `option-${index}`, summary: '' }));
  const commands = options.map(({ value }) => ({ command: '/' + value, summary: '' }));
  const hints = [{ command: '/list', summary: '', argOptions: () => options }, ...commands];
  const context = { skillRefs: [] };
  expect(resolvePaletteState('/', hints, context)).toMatchObject({
    kind: 'commands',
    items: [expect.objectContaining({ command: '/list' }), ...commands],
  });
  expect(resolvePaletteState('/list ', hints, context)).toMatchObject({ kind: 'args', options });
});

it('maps literal tabs to display cells without changing document offsets', () => {
  const rows = wrapBuffer('中\tX\n\t👨‍💻', 6);
  expect(rows.map((row) => row.text)).toEqual(['中\t', 'X', '\t👨‍💻']);
  expect(locateCursor(rows, 2)).toEqual({ row: 1, col: 0 });
  expect(locateCursor(rows, 5)).toEqual({ row: 2, col: 4 });
  expect(offsetAtColumn(rows[0]!, 4)).toBe(1);
  expect(offsetAtColumn(rows[2]!, 4)).toBe(5);
});

it('reuses the untouched prefix of a 5000-line draft on local word and grapheme edits', () => {
  const layout = new ComposerLayout();
  let draft = '中文👩🏽‍💻 abcdef\n'.repeat(5000);
  const first = layout.rows(draft, 12)[0];
  const previous = layout.rows(draft, 12)[4995];
  draft = layout.edit(draft, draft.length, draft.length, 'e');
  draft = layout.edit(draft, draft.length, draft.length, '\u0301');
  draft = layout.edit(draft, draft.length - 2, draft.length, '界');
  const actual = layout.rows(draft, 12);
  expect(actual[0]).toBe(first);
  expect(actual[4995]).toBe(previous);
  expect(actual.at(-1)?.text).toBe('界');
  expect(locateCursor(actual, draft.length)).toEqual({ row: actual.length - 1, col: 2 });
  expect(layout.rows(draft, 23)).toEqual(wrapBuffer(draft, 23));
});

it('matches complete grapheme reflow for inserts, joins, hard breaks and reset widths', () => {
  const layout = new ComposerLayout();
  const atoms = ['a', '界', '👩🏽‍💻', '\u0301', '🇨🇳', '\n', '\t', ' ', '🇬', '\u200d'];
  let draft = 'ab\ncd';
  let seed = 179;
  const next = (limit: number) => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % limit;
  for (let i = 0; i < 300; i++) {
    const width = i < 100 ? 6 : i < 200 ? 11 : 4;
    expect(layout.rows(draft, width)).toEqual(wrapBuffer(draft, width));
    const boundaries = [0];
    for (const ch of draft) boundaries.push(boundaries.at(-1)! + ch.length);
    const start = next(boundaries.length);
    const end = Math.min(boundaries.length - 1, start + next(3));
    const insertion = Array.from({ length: next(5) }, () => atoms[next(atoms.length)]).join('');
    draft = layout.edit(draft, boundaries[start]!, boundaries[end]!, insertion);
    expect(layout.rows(draft, width)).toEqual(wrapBuffer(draft, width));
  }
});
