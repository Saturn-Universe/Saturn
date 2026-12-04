import { expect, it } from 'vitest';
import { resolvePaletteAction, resolvePaletteState } from './composer.js';
import { SLASH_COMMAND_HINTS } from './slash-commands.js';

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
