const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*?(?:\x07|\x1b\\))/g;
const graphemes = new Intl.Segmenter();
const emojiPresentation = new RegExp('^\\p{RGI_Emoji}$', 'v');
const printableAscii = /^[\x20-\x7e]*$/;
// These terminal cells cannot form combining or emoji sequences.
const simpleCells = /^[\x20-\x7e\u00b7\u2500-\u259f\u4e00-\u9fff]*$/;
const SGR_RESET = '\x1b[0m';
const OSC8_PREFIX = '\x1b]8;';
const OSC8_CLOSE = '\x1b]8;;\x1b\\';
const OSC8_ESCAPE = /\x1b\]8;[^\x00-\x1f\x7f-\x9f;]*;([^\x00-\x1f\x7f-\x9f]*)(?:\x07|\x1b\\)/g;
const terminalControls = /[\x00-\x1f\x7f-\x9f]/;

export function terminalHyperlinkTarget(value: string): string | undefined {
  if (terminalControls.test(value) || !/^https?:\/\/[^/\\]/i.test(value) || value.includes('\\')) {
    return undefined;
  }
  const url = URL.parse(value);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : undefined;
}

// The caller cleans the label before styling and linking it.
export function terminalHyperlink(label: string, value: string, id: string): string {
  const target = terminalHyperlinkTarget(value);
  return label && target && /^[a-z0-9._-]+$/i.test(id)
    ? OSC8_PREFIX + 'id=' + id + ';' + target + '\x1b\\' + label + OSC8_CLOSE
    : label;
}

export function linkifyTerminalUrls(text: string, namespace: string): string {
  return text.replace(/\bhttps?:\/\/[^\s<>"'\x00-\x1f\x7f-\x9f]+/gi, (match: string, offset: number) => {
    let end = match.length;
    const closing = { ')': '(', ']': '[', '}': '{' } as const;
    const unmatched = new Map<string, number>();
    while (end > 0) {
      const last = match[end - 1]!;
      if ('.,;:!?'.includes(last)) {
        end--;
        continue;
      }
      const opening = closing[last as keyof typeof closing];
      if (!opening) break;
      let excess = unmatched.get(last);
      if (excess === undefined) {
        excess = 0;
        for (let i = 0; i < end; i++) {
          if (match[i] === last) excess++;
          else if (match[i] === opening) excess--;
        }
      }
      if (excess <= 0) break;
      unmatched.set(last, excess - 1);
      end--;
    }
    const target = match.slice(0, end);
    return terminalHyperlink(target, target, namespace + '-' + offset) + match.slice(end);
  });
}

function hyperlinkAfter(text: string, active?: string): string | undefined {
  if (text.includes(OSC8_PREFIX)) {
    for (const [sequence, target] of text.matchAll(OSC8_ESCAPE)) {
      active = target ? sequence : undefined;
    }
  }
  return active;
}

function isSgr(sequence: string): boolean {
  return sequence.startsWith('\x1b[') && sequence.endsWith('m');
}

export function terminalColorEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

export function paintSgr(code: string, text: string, colored: boolean): string {
  return colored ? `\x1b[${code}m${text}${SGR_RESET}` : text;
}

export function createTerminalPainter(override?: boolean) {
  const paint = (code: string, text: string) => paintSgr(code, text, terminalColorEnabled(override));
  return {
    get colored() {
      return terminalColorEnabled(override);
    },
    bold: (text: string) => paint('1', text),
    dim: (text: string) => paint('2', text),
    dimItalic: (text: string) => paint('2;3', text),
    thinkingItalic: (text: string) => paint('2;3', text),
    light: (text: string) => text,
    cyan: (text: string) => paint('36', text),
    brightCyan: (text: string) => paint('96', text),
    green: (text: string) => paint('32', text),
    yellow: (text: string) => paint('33', text),
    gold: (text: string) => paint('1;33', text),
    red: (text: string) => paint('31', text),
    magenta: (text: string) => paint('35', text),
    white: (text: string) => text,
    whiteBold: (text: string) => paint('1', text),
  };
}

export type TerminalPainter = ReturnType<typeof createTerminalPainter>;

export function segmentGraphemes(text: string) {
  return graphemes.segment(text);
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '');
}

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp < 0xa0) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  );
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x3247) ||
    (cp >= 0x3250 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4c6) ||
    (cp >= 0xa960 && cp <= 0xa97c) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1b000 && cp <= 0x1b001) ||
    (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa00 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined || isZeroWidthCodePoint(cp)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function* displayGraphemes(text: string, tabWidth = 0) {
  if (printableAscii.test(text)) {
    for (let index = 0; index < text.length; index++) yield { index, segment: text[index]!, width: 1 };
    return;
  }
  for (const { index, segment } of segmentGraphemes(text)) {
    let width = 0;
    if (segment === '\t') width = tabWidth;
    else if (emojiPresentation.test(segment)) width = 2;
    else for (const ch of segment) width += charDisplayWidth(ch);
    yield { index, segment, width };
  }
}

export function stringDisplayWidth(text: string): number {
  const visible = stripAnsi(text);
  if (printableAscii.test(visible)) return visible.length;
  if (simpleCells.test(visible)) {
    let width = visible.length;
    for (let i = 0; i < visible.length; i++) if (visible.charCodeAt(i) >= 0x4e00) width++;
    return width;
  }
  let width = 0;
  for (const grapheme of displayGraphemes(visible)) width += grapheme.width;
  return width;
}

function* displayTokens(text: string, tabWidth = 0) {
  const escapes = text.matchAll(ANSI_ESCAPE);
  let escape = escapes.next().value;
  const visible = escape ? stripAnsi(text) : text;
  let hidden = 0;
  for (const { index, segment, width } of displayGraphemes(visible, tabWidth)) {
    // Standalone controls keep their original position at a wrapping boundary.
    while (escape && escape.index === index + hidden) {
      yield { end: escape.index + escape[0].length, width: 0, hasSgr: isSgr(escape[0]) };
      hidden += escape[0].length;
      escape = escapes.next().value;
    }
    let hasSgr = false;
    const end = index + segment.length;
    while (escape && escape.index < end + hidden) {
      hasSgr ||= isSgr(escape[0]);
      hidden += escape[0].length;
      escape = escapes.next().value;
    }
    yield { end: end + hidden, width, hasSgr };
  }
  while (escape) {
    yield { end: escape.index + escape[0].length, width: 0, hasSgr: isSgr(escape[0]) };
    escape = escapes.next().value;
  }
}

export function truncateDisplay(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (printableAscii.test(text)) return text.slice(0, maxWidth);
  let width = 0;
  let end = 0;
  let hasSgr = false;
  for (const token of displayTokens(text)) {
    if (width + token.width > maxWidth) {
      const clipped = text.slice(0, end);
      return clipped + (hyperlinkAfter(clipped) ? OSC8_CLOSE : '') + (hasSgr ? SGR_RESET : '');
    }
    end = token.end;
    width += token.width;
    hasSgr ||= token.hasSgr;
  }
  return text;
}

export function truncateMiddle(text: string, maxWidth: number): string {
  if (stringDisplayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return truncateDisplay(text, maxWidth);
  return abbreviateMiddle(stripAnsi(text), maxWidth, '...');
}

function abbreviateMiddle(text: string, maxWidth: number, marker: string): string {
  const characters = [...displayGraphemes(text)];
  const remaining = maxWidth - stringDisplayWidth(marker);
  const leftBudget = Math.max(1, Math.floor(remaining * 0.4));
  const rightBudget = Math.max(0, remaining - leftBudget);
  let left = '';
  let lw = 0;
  for (const { segment, width } of characters) {
    if (lw + width > leftBudget) break;
    left += segment;
    lw += width;
  }
  let right = '';
  let rw = 0;
  for (let i = characters.length - 1; i >= 0; i--) {
    const { segment, width } = characters[i]!;
    if (rw + width > rightBudget) break;
    right = segment + right;
    rw += width;
  }
  return left + marker + right;
}

export function truncateDisplayPath(text: string, maxWidth: number): string {
  if (stringDisplayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 1) return truncateDisplay(text, maxWidth);
  const lastSeparator = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
  if (lastSeparator > 0) {
    const tail = text.slice(lastSeparator);
    const tailWidth = stringDisplayWidth(tail);
    if (tailWidth <= maxWidth - 3) {
      const leftBudget = maxWidth - 1 - tailWidth;
      let prefix = truncateDisplay(text.slice(0, lastSeparator), leftBudget);
      const separator = Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\'));
      const parent = prefix.slice(0, separator + 1);
      if (stringDisplayWidth(parent) >= Math.ceil(leftBudget / 2)) prefix = parent;
      if (prefix) return `${prefix}…${tail}`;
    }
  }
  return abbreviateMiddle(text, maxWidth, '…');
}

// Offsets refer to the original string, excluding hard newlines. Soft marks a continuation row.
export function* wrapDisplayRanges(text: string, maxWidth: number, tabWidth = 0) {
  const limit = Math.max(1, maxWidth);
  let paragraphStart = 0;
  for (const paragraph of text.split('\n')) {
    let start = paragraphStart;
    let end = paragraphStart;
    let lineWidth = 0;
    if (simpleCells.test(paragraph)) {
      // Each code unit is one complete grapheme here. Only the CJK range occupies two cells.
      for (let i = 0; i < paragraph.length; i++) {
        const width = paragraph.charCodeAt(i) >= 0x4e00 ? 2 : 1;
        if (lineWidth > 0 && lineWidth + width > limit) {
          yield { start, end, soft: start !== paragraphStart };
          start = end;
          lineWidth = 0;
        }
        end++;
        lineWidth += width;
      }
    } else {
      for (const { end: tokenEnd, width } of displayTokens(paragraph, tabWidth)) {
        if (lineWidth > 0 && width > 0 && lineWidth + width > limit) {
          yield { start, end, soft: start !== paragraphStart };
          start = end;
          lineWidth = 0;
        }
        end = paragraphStart + tokenEnd;
        lineWidth += width;
      }
    }
    yield { start, end, soft: start !== paragraphStart };
    paragraphStart = end + 1;
  }
}

export function wrapTextByWidth(text: string, maxWidth: number, softWraps?: Set<number>): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  const out: string[] = [];
  const hasHyperlinks = normalized.includes(OSC8_PREFIX);
  let active: string | undefined;
  for (const { start, end, soft } of wrapDisplayRanges(normalized, maxWidth)) {
    if (soft) softWraps?.add(out.length);
    const row = normalized.slice(start, end);
    if (hasHyperlinks && row) {
      const prefix = active ?? '';
      active = hyperlinkAfter(row, active);
      out.push(prefix + row + (active ? OSC8_CLOSE : ''));
    } else {
      out.push(row);
    }
  }
  return out;
}

export function padEndDisplay(text: string, width: number): string {
  const current = stringDisplayWidth(text);
  if (current >= width) return text;
  return text + ' '.repeat(width - current);
}
