import { expect, it } from 'vitest';
import { decodeKeySequence, isPasteMarker } from './terminal-keys.js';

function decoded(sequence: string) {
  const result = decodeKeySequence(sequence);
  if (!result) return undefined;
  return {
    name: result.key.name,
    ctrl: result.key.ctrl,
    meta: result.key.meta,
    shift: result.key.shift,
    text: result.text,
    release: result.release === true,
  };
}

it('decodes arrows that carry event type sub-parameters instead of leaking them as text', () => {
  expect(decoded('\x1b[1;1:9A')).toEqual({
    name: 'up',
    ctrl: false,
    meta: false,
    shift: false,
    text: undefined,
    release: false,
  });
  expect(decoded('\x1b[1;1:9B')).toMatchObject({ name: 'down', text: undefined });
  expect(decoded('\x1b[1;1:1A')).toMatchObject({ name: 'up', text: undefined });
  expect(decoded('\x1b[1;5:1A')).toMatchObject({ name: 'up', ctrl: true });
  expect(decoded('\x1b[1;2:1B')).toMatchObject({ name: 'down', shift: true });
});

it('drops kitty release events and keeps repeats', () => {
  expect(decoded('\x1b[1;1:3A')).toMatchObject({ name: 'up', release: true });
  expect(decoded('\x1b[1;5:3B')).toMatchObject({ name: 'down', ctrl: true, release: true });
  expect(decoded('\x1b[1;1:2A')).toMatchObject({ name: 'up', release: false });
});

it('decodes function, home and editing keys in both legacy forms', () => {
  expect(decoded('\x1b[3~')).toMatchObject({ name: 'delete' });
  expect(decoded('\x1b[5;2~')).toMatchObject({ name: 'pageup', shift: true });
  expect(decoded('\x1b[1;2H')).toMatchObject({ name: 'home', shift: true });
  expect(decoded('\x1b[24~')).toMatchObject({ name: 'f12' });
  expect(decoded('\x1b[Z')).toMatchObject({ name: 'tab', shift: true });
});

it('decodes kitty codepoint keys while keeping their text', () => {
  expect(decoded('\x1b[57352;1:1u')).toMatchObject({ name: 'up', text: undefined });
  expect(decoded('\x1b[57420;1:3u')).toMatchObject({ name: 'down', release: true });
  expect(decoded('\x1b[47u')).toMatchObject({ name: '/', text: '/' });
  expect(decoded('\x1b[97;5u')).toMatchObject({ name: 'a', ctrl: true, text: undefined });
  expect(decoded('\x1b[97;1;65u')).toMatchObject({ name: 'a', text: 'A' });
});

it('leaves sequences without a key meaning to the caller', () => {
  expect(decodeKeySequence('\x1b[<0;3;1M')).toBeUndefined();
  expect(decodeKeySequence('\x1b[200~')).toBeUndefined();
  expect(decodeKeySequence('\x1b[?1;2c')).toBeUndefined();
  expect(isPasteMarker('\x1b[200~')).toBe(true);
  expect(isPasteMarker('\x1b[201~')).toBe(true);
  expect(isPasteMarker('\x1b[A')).toBe(false);
});
