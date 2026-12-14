import type { Key } from 'node:readline';

const csiKey = /^\x1b\[([0-9;:]*)([A-Zu~])$/;
const modifyOtherKeys = /^\x1b\[27;(\d+);(\d+)~$/;
const maxCodepoint = 0x10ffff;
const privateUseStart = 57344;
const privateUseEnd = 63743;

const letterNames: Readonly<Record<string, string>> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  E: 'begin',
  F: 'end',
  H: 'home',
  P: 'f1',
  Q: 'f2',
  S: 'f4',
};

const tildeNames: Readonly<Record<number, string>> = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end',
  11: 'f1',
  12: 'f2',
  13: 'f3',
  14: 'f4',
  15: 'f5',
  17: 'f6',
  18: 'f7',
  19: 'f8',
  20: 'f9',
  21: 'f10',
  23: 'f11',
  24: 'f12',
};

// Kitty reports the non-text keys in the Unicode private use area.
const codepointNames: Readonly<Record<number, string>> = {
  57344: 'escape',
  57345: 'enter',
  57346: 'tab',
  57347: 'backspace',
  57348: 'insert',
  57349: 'delete',
  57350: 'left',
  57351: 'right',
  57352: 'up',
  57353: 'down',
  57354: 'pageup',
  57355: 'pagedown',
  57356: 'home',
  57357: 'end',
  57417: 'left',
  57418: 'right',
  57419: 'up',
  57420: 'down',
  57421: 'pageup',
  57422: 'pagedown',
  57423: 'home',
  57424: 'end',
  57425: 'insert',
  57426: 'delete',
  57427: 'begin',
};

const aliases: Readonly<Record<number, string>> = {
  8: 'backspace',
  9: 'tab',
  10: 'enter',
  13: 'return',
  27: 'escape',
  32: 'space',
  127: 'backspace',
  57414: 'return',
};

export interface DecodedKey {
  readonly key: Key;
  readonly text?: string;
  // Kitty release events (`CSI … ;<mods>:3 …`) only acknowledge a key that was already acted on.
  readonly release?: boolean;
}

function modifierState(modifiers: number): Pick<Key, 'ctrl' | 'meta' | 'shift'> {
  const bits = Math.max(0, modifiers - 1);
  return { ctrl: Boolean(bits & 4), meta: Boolean(bits & (2 | 32)), shift: Boolean(bits & 1) };
}

function pressKey(sequence: string, name: string, modifiers: number, event: number): DecodedKey {
  const key: Key = { sequence, name, ...modifierState(modifiers) };
  return event === 3 ? { key, release: true } : { key };
}

function isCodepoint(code: number): boolean {
  return Number.isInteger(code) && code >= 0 && code <= maxCodepoint && (code < 0xd800 || code > 0xdfff);
}

function associatedText(fields: readonly string[] | undefined): string | undefined {
  if (!fields) return;
  const codes = fields.map(Number);
  if (codes.every((code) => isCodepoint(code) && code >= 32 && (code < 127 || code > 159))) {
    return codes.map((code) => String.fromCodePoint(code)).join('');
  }
}

function textKey(
  sequence: string,
  code: number,
  modifiers: number,
  event: number,
  textFields?: readonly string[],
): DecodedKey | undefined {
  if (!isCodepoint(code)) return;
  const name = codepointNames[code] ?? aliases[code] ?? String.fromCodePoint(code).toLowerCase();
  const decoded = pressKey(sequence, name, modifiers, event);
  if (decoded.release || decoded.key.ctrl || decoded.key.meta) return decoded;
  const reported = associatedText(textFields);
  if (reported !== undefined) return { key: decoded.key, text: reported };
  if (code < 32 || code === 127 || (code >= privateUseStart && code <= privateUseEnd)) return decoded;
  return { key: decoded.key, text: String.fromCodePoint(code) };
}

/**
 * Decodes Kitty CSI u, xterm modifyOtherKeys and functional keys with colon sub-parameters.
 * Ordinary terminal keys and bracketed paste markers are handled by readline.
 */
export function decodeKeySequence(sequence: string): DecodedKey | undefined {
  const legacy = modifyOtherKeys.exec(sequence);
  if (legacy) return textKey(sequence, Number(legacy[2]), Number(legacy[1]), 1);
  const match = csiKey.exec(sequence);
  if (!match) return;
  const parameters = match[1]!;
  const terminator = match[2]!;
  // readline only consumes a single modifier digit. Kitty's Caps Lock (65)
  // and Num Lock (129) otherwise leak the tail of the CSI into the draft.
  if (terminator !== 'u' && !parameters.includes(':') && !/^\d*;\d{2,}$/.test(parameters)) return;
  const [keyFields, modifierFields, textFields] = parameters.split(';').map((field) => field.split(':'));
  const keyCode = keyFields?.[0];
  const modifiers = Number(modifierFields?.[0] || 1);
  const event = Number(modifierFields?.[1] || 1);
  if (terminator === 'u') {
    if (!keyCode) return;
    return textKey(sequence, Number(keyCode), modifiers, event, textFields);
  }
  if (terminator === 'Z') return pressKey(sequence, 'tab', ((modifiers - 1) | 1) + 1, event);
  const name = terminator === '~' ? tildeNames[Number(keyCode)] : letterNames[terminator];
  return name ? pressKey(sequence, name, modifiers, event) : undefined;
}
