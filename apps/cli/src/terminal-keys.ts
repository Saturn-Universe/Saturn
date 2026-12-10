import type { Key } from 'node:readline';

const csiKey = /^\x1b\[([0-?]*[ -/]*)([@-~])$/;
const modifyOtherKeys = /^\x1b\[27;(\d+);(\d+)~$/;
const pasteMarkers = new Set(['\x1b[200~', '\x1b[201~']);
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

export function isPasteMarker(sequence: string): boolean {
  return pasteMarkers.has(sequence);
}

function modifierState(modifiers: number): Pick<Key, 'ctrl' | 'meta' | 'shift'> {
  const bits = Math.max(0, modifiers - 1);
  return { ctrl: Boolean(bits & 4), meta: Boolean(bits & (2 | 32)), shift: Boolean(bits & 1) };
}

function pressKey(sequence: string, name: string, modifiers: number, event: number): DecodedKey {
  const key: Key = { sequence, name, ...modifierState(modifiers) };
  return event === 3 ? { key, release: true } : { key };
}

function textKey(
  sequence: string,
  code: number,
  modifiers: number,
  event: number,
  reported?: number,
): DecodedKey {
  const name = codepointNames[code] ?? aliases[code] ?? String.fromCodePoint(code).toLowerCase();
  const decoded = pressKey(sequence, name, modifiers, event);
  if (decoded.release || decoded.key.ctrl || decoded.key.meta) return decoded;
  if (code < 32 || code === 127 || (code >= privateUseStart && code <= privateUseEnd)) return decoded;
  const text = reported !== undefined && reported > 0 && reported <= maxCodepoint ? reported : code;
  return { key: decoded.key, text: String.fromCodePoint(text) };
}

function parseParameters(parameters: string): string[][] {
  return parameters.split(';').map((field) => field.split(':'));
}

function parameterAt(fields: readonly string[][], field: number, sub = 0): number | undefined {
  const value = fields[field]?.[sub];
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Decodes the escape sequences node's readline keypress parser cannot handle: kitty's `CSI … u`
 * form and any CSI sequence carrying `:` sub-parameters, such as the event types and alternate keys
 * appended by kitty, tmux and zellij (`CSI 1;1:9A`). Readline treats those tails as literal text, so
 * the TUI decodes them here and keeps readline for the sequences this function does not recognize.
 */
export function decodeKeySequence(sequence: string): DecodedKey | undefined {
  const legacy = modifyOtherKeys.exec(sequence);
  if (legacy) return textKey(sequence, Number(legacy[2]), Number(legacy[1]), 1);
  const match = csiKey.exec(sequence);
  if (!match) return;
  const fields = parseParameters(match[1]!);
  const modifiers = parameterAt(fields, 1) ?? 1;
  const event = parameterAt(fields, 1, 1) ?? 1;
  const terminator = match[2]!;
  if (terminator === 'u') {
    const code = parameterAt(fields, 0);
    if (code === undefined || code > maxCodepoint) return;
    return textKey(sequence, code, modifiers, event, parameterAt(fields, 2));
  }
  if (terminator === '~') {
    const name = tildeNames[parameterAt(fields, 0) ?? 0];
    return name ? pressKey(sequence, name, modifiers, event) : undefined;
  }
  // `CSI Z` is shift+tab and carries no modifier parameter of its own.
  if (terminator === 'Z') return pressKey(sequence, 'tab', Math.max(2, modifiers), event);
  const name = letterNames[terminator];
  return name ? pressKey(sequence, name, modifiers, event) : undefined;
}
