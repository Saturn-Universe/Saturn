import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import {
  paintSgr,
  stringDisplayWidth,
  stripAnsi,
  terminalHyperlink,
  terminalHyperlinkTarget,
  wrapDisplayRanges,
} from './terminal-text.js';

interface Node {
  type: string;
  depth?: number | undefined;
  url?: string | null | undefined;
  value?: string;
  alt?: string | null | undefined;
  lang?: string | null | undefined;
  checked?: boolean | null | undefined;
  start?: number | null | undefined;
  ordered?: boolean | null | undefined;
  identifier?: string | undefined;
  position?: { start: { offset?: number | undefined } } | undefined;
  children?: readonly Node[];
}

type Link = { target: string; id: string };
type Span = { text: string; style: string; link?: Link | undefined };
type Line = Span[];
type RenderContext = {
  hyperlinkNamespace?: string | undefined;
  definitions: ReadonlyMap<string, string>;
};
const syntax = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
const clean = (text: string) => stripAnsi(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function plainText(node: Node): string {
  if (node.value) return node.value;
  return (node.children ?? []).map(plainText).join('');
}

function inline(node: Node, context: RenderContext, style = ''): Line {
  switch (node.type) {
    case 'strong':
    case 'emphasis':
    case 'delete': {
      const code = { strong: '1', emphasis: '3', delete: '9' }[node.type];
      return (
        node.children?.flatMap((child) => inline(child, context, style ? style + ';' + code : code)) ?? []
      );
    }
    case 'link':
    case 'linkReference': {
      const code = '4;36';
      const children =
        node.children?.flatMap((child) => inline(child, context, style ? style + ';' + code : code)) ?? [];
      const rawUrl = node.url ?? (node.identifier && context.definitions.get(node.identifier));
      if (!rawUrl) return children;
      const url = clean(rawUrl).trim();
      const label = clean(plainText(node)).trim();
      const offset = node.position?.start.offset;
      const { hyperlinkNamespace } = context;
      const target = hyperlinkNamespace ? terminalHyperlinkTarget(rawUrl) : undefined;
      if (!target || !hyperlinkNamespace || offset === undefined) {
        return node.type === 'link' && url && url !== label
          ? [...children, span(` (${url})`, '2')]
          : children;
      }
      const link = { target, id: hyperlinkNamespace + '-' + offset };
      const linked = children.map((child) => ({ ...child, link }));
      return url && url !== label
        ? [...linked, span(' (', '2'), { ...span(url, '2'), link }, span(')', '2')]
        : linked;
    }
    case 'inlineCode':
      return [span(node.value ?? '', '33')];
    case 'break':
      return [span('\n', style)];
    case 'image':
    case 'imageReference':
      return [span(node.alt ?? '', '2')];
    default:
      return (
        node.children?.flatMap((child) => inline(child, context, style)) ?? [span(node.value ?? '', style)]
      );
  }
}

const span = (text: string, style = ''): Span => ({ text: clean(text), style });

function headingStyle(depth: number | undefined): string {
  if (depth === 1) return '1;36';
  if (depth === 2) return '1;33';
  return '1';
}

function codeFenceLine(width: number, lang?: string | null): Line {
  const safeWidth = Math.max(4, Math.min(width, 48));
  const label = lang ? clean(lang).trim() : '';
  if (!label) return [span('─'.repeat(safeWidth), '2')];
  const header = ` ${label} `;
  const headerWidth = stringDisplayWidth(header);
  if (headerWidth + 4 > safeWidth) return [span(label, '2;36')];
  const rightFill = Math.max(2, safeWidth - 2 - headerWidth);
  return [span('──', '2'), span(header, '2;36'), span('─'.repeat(rightFill), '2')];
}

function joinTableCells(cells: Line[], widths: readonly number[], style: string): Line {
  const row: Line = [];
  function append(text: string, link?: Link) {
    const previous = row.at(-1);
    if (previous && previous.link === link) previous.text += text;
    else if (text) row.push({ text, style, link });
  }
  for (const [column, cell] of cells.entries()) {
    if (column) append(' │ ');
    for (const { text, link } of cell) append(text, link);
    const width = widths[column];
    if (width !== undefined) {
      const used = stringDisplayWidth(cell.map(({ text }) => text).join(''));
      append(' '.repeat(Math.max(0, width - used)));
    }
  }
  return row;
}

function blocks(node: Node, width: number, context: RenderContext): Line[] {
  switch (node.type) {
    case 'heading':
      return [inline(node, context, headingStyle(node.depth))];
    case 'paragraph':
      return [inline(node, context)];
    case 'code': {
      const contentLines = (node.value ?? '').split('\n').map((line) => [span(line, '36')]);
      return [codeFenceLine(width, node.lang), ...contentLines, codeFenceLine(width)];
    }
    case 'blockquote':
      return (node.children ?? []).flatMap((child) =>
        blocks(child, width, context).map((line) => [span('│ ', '36'), ...line]),
      );
    case 'list':
      return (node.children ?? []).flatMap((item, index) => {
        const prefix =
          typeof item.checked === 'boolean'
            ? item.checked
              ? '☑ '
              : '☐ '
            : node.ordered
              ? String((node.start ?? 1) + index) + '. '
              : '• ';
        return (item.children ?? [])
          .flatMap((child) => blocks(child, width, context))
          .map((line, row) => [span(row === 0 ? prefix : ' '.repeat(prefix.length), '36'), ...line]);
      });
    case 'table': {
      const rows = (node.children ?? []).map((row) =>
        (row.children ?? []).map((cell) =>
          inline(cell, context).map((item) => ({
            ...item,
            text: item.text.replaceAll('\n', ' ').replaceAll('\t', '  '),
          })),
        ),
      );
      const count = Math.max(1, ...rows.map((row) => row.length));
      if (width < count * 5) return rows.map((row, i) => joinTableCells(row, [], i === 0 ? '1;36' : ''));
      const available = Math.floor((width - (count - 1) * 3) / count);
      const widths = Array.from({ length: count }, (_, col) =>
        Math.min(
          available,
          Math.max(
            2,
            ...rows.map((row) => stringDisplayWidth(row[col]?.map(({ text }) => text).join('') ?? '')),
          ),
        ),
      );
      const separator: Line = [span(widths.map((w) => '─'.repeat(w)).join('─┼─'), '2')];
      return rows.flatMap((row, i) => {
        const cells = widths.map((cellWidth, col) => [...wrapStyledLine(row[col] ?? [], cellWidth)]);
        const rendered = Array.from({ length: Math.max(...cells.map((cell) => cell.length)) }, (_, y) =>
          joinTableCells(
            cells.map((cell) => cell[y]?.spans ?? []),
            widths,
            i === 0 ? '1;36' : '',
          ),
        );
        return i === 0 && rows.length > 1 ? [...rendered, separator] : rendered;
      });
    }
    case 'definition':
      return [];
    case 'thematicBreak':
      return [[span('─'.repeat(Math.min(Math.max(12, Math.floor(width * 0.6)), width)), '2')]];
    default:
      return [inline(node, context)];
  }
}

function* wrapStyledLine(spans: Line, width: number) {
  const visible = spans.map(({ text }) => text).join('');
  let spanIndex = 0;
  let spanStart = 0;
  for (const { start, end, soft } of wrapDisplayRanges(visible, width)) {
    const row: Line = [];
    for (; spanIndex < spans.length && spanStart < end; spanIndex++) {
      const { text, style, link } = spans[spanIndex]!;
      const fragment = text.slice(Math.max(0, start - spanStart), end - spanStart);
      if (fragment) row.push({ text: fragment, style, link });
      const spanEnd = spanStart + text.length;
      if (spanEnd > end) break;
      spanStart = spanEnd;
    }
    yield { spans: row, soft };
  }
}

function collectDefinitions(node: Node, definitions: Map<string, string>): void {
  if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) {
    definitions.set(node.identifier, node.url);
  }
  for (const child of node.children ?? []) collectDefinitions(child, definitions);
}

export function renderMarkdown(
  text: string,
  width: number,
  color: boolean,
  softWraps?: Set<number>,
  hyperlinkNamespace?: string,
): string[] {
  const root = fromMarkdown(text, syntax);
  const definitions = new Map<string, string>();
  if (hyperlinkNamespace) collectDefinitions(root, definitions);
  const context: RenderContext = { hyperlinkNamespace, definitions };
  const result: string[] = [];
  for (const child of root.children) {
    const lines = blocks(child, width, context);
    if (lines.length && result.length) result.push('');
    for (const line of lines) {
      for (const { spans, soft } of wrapStyledLine(line, width)) {
        if (soft) softWraps?.add(result.length);
        const rendered = spans.map(({ text, style, link }) => {
          const painted = style ? paintSgr(style, text, color) : text;
          return link ? terminalHyperlink(painted, link.target, link.id) : painted;
        });
        result.push(rendered.join(''));
      }
    }
  }
  return result;
}
