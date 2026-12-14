import { expect, it } from 'vitest';
import { createTerminalInput } from './terminal-input.js';
import { decodeKeySequence } from './terminal-keys.js';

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

it('decodes lock states without turning them into text or extra modifiers', () => {
  expect(decoded('\x1b[1;129A')).toMatchObject({
    name: 'up',
    ctrl: false,
    shift: false,
    meta: false,
    text: undefined,
  });
  expect(decoded('\x1b[1;65B')).toMatchObject({
    name: 'down',
    ctrl: false,
    shift: false,
    meta: false,
    text: undefined,
  });
  expect(decoded('\x1b[1;197D')).toMatchObject({ name: 'left', ctrl: true, shift: false });
  expect(decoded('\x1b[3;130~')).toMatchObject({ name: 'delete', shift: true });
  expect(decoded('\x1b[1;129:3B')).toMatchObject({ release: true });
});
it('handles every split point and consecutive lock-state arrows', () => {
  const raw = '\x1b[1;129A\x1b[1;129B\x1b[1;129:3B';
  for (let i = 1; i < raw.length; i++) {
    const seen: string[] = [];
    const input = createTerminalInput(
      (seq) => {
        const key = decodeKeySequence(seq);
        if (!key?.release) seen.push(key?.key.name ?? seq);
      },
      () => {},
    );
    input.write(Buffer.from(raw.slice(0, i)));
    input.write(Buffer.from(raw.slice(i)));
    input.reset();
    expect(seen).toEqual(['up', 'down']);
  }
});
it('drops kitty release events and keeps repeats', () => {
  expect(decoded('\x1b[1;1:3A')).toMatchObject({ name: 'up', release: true });
  expect(decoded('\x1b[1;5:3B')).toMatchObject({ name: 'down', ctrl: true, release: true });
  expect(decoded('\x1b[1;1:2A')).toMatchObject({ name: 'up', release: false });
});

it('decodes extended function, home and editing keys', () => {
  expect(decoded('\x1b[3;1:1~')).toMatchObject({ name: 'delete' });
  expect(decoded('\x1b[5;2:2~')).toMatchObject({ name: 'pageup', shift: true });
  expect(decoded('\x1b[1;2:1H')).toMatchObject({ name: 'home', shift: true });
  expect(decoded('\x1b[24;1:3~')).toMatchObject({ name: 'f12', release: true });
});

it('decodes kitty codepoint keys and associated text', () => {
  expect(decoded('\x1b[57352;1:1u')).toMatchObject({ name: 'up', text: undefined });
  expect(decoded('\x1b[57420;1:3u')).toMatchObject({ name: 'down', release: true });
  expect(decoded('\x1b[47u')).toMatchObject({ name: '/', text: '/' });
  expect(decoded('\x1b[97;5u')).toMatchObject({ name: 'a', ctrl: true, text: undefined });
  expect(decoded('\x1b[97;2;65u')).toMatchObject({ name: 'a', shift: true, text: 'A' });
  expect(decoded('\x1b[0;;229u')).toMatchObject({ text: 'å' });
  expect(decoded('\x1b[97;1;97:769u')).toMatchObject({ name: 'a', text: 'a\u0301' });
});

it('validates the codepoint range in both xterm and kitty encodings', () => {
  expect(decoded(`\x1b[27;1;${0x10ffff}~`)).toMatchObject({ text: '\u{10ffff}' });
  expect(decodeKeySequence(`\x1b[27;1;${0x110000}~`)).toBeUndefined();
  expect(decodeKeySequence(`\x1b[${0x110000}u`)).toBeUndefined();
});

it('leaves legacy keys, bracketed paste and terminal reports to the caller', () => {
  expect(decodeKeySequence('\x1b[<0;3;1M')).toBeUndefined();
  expect(decodeKeySequence('\x1b[200~')).toBeUndefined();
  expect(decodeKeySequence('\x1b[201~')).toBeUndefined();
  expect(decodeKeySequence('\x1b[?1;2c')).toBeUndefined();
  expect(decodeKeySequence('\x1b[A')).toBeUndefined();
  expect(decodeKeySequence('\x1b[a')).toBeUndefined();
  expect(decodeKeySequence('\x1b[5;2~')).toBeUndefined();
  expect(decodeKeySequence('\x1b[Z')).toBeUndefined();
});
