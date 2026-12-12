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
type TableCellRange = { cell: number; start: number; end: number; offset: number };
type TableLine = { table: { height: number }; row: number; cells: TableCellRange[] };
type Line = Span[] & { tableLine?: TableLine };

export interface MarkdownRowPosition {
  readonly line: number;
  readonly offset: number;
  readonly cells?: readonly TableCellRange[];
}
type RenderContext = {
  codeStyle?: string | undefined;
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
      return [span(node.value ?? '', context.codeStyle ?? '33')];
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

function prepend(prefix: Span, line: Line): Line {
  const result: Line = [prefix, ...line];
  const source = line.tableLine;
  if (source) {
    const length = prefix.text.length;
    result.tableLine = {
      ...source,
      cells: source.cells.map((range) => ({
        ...range,
        start: range.start + length,
        end: range.end + length,
      })),
    };
  }
  return result;
}

function joinTableCells(
  cells: { spans: Line; start: number }[],
  widths: readonly number[],
  style: string,
  table: TableLine['table'],
  rowIndex: number,
): Line {
  const row: Line = [];
  row.tableLine = { table, row: rowIndex, cells: [] };
  let position = 0;
  function append(text: string, link?: Link) {
    const previous = row.at(-1);
    if (previous && previous.link === link) previous.text += text;
    else if (text) row.push({ text, style, link });
    position += text.length;
  }
  for (const [column, { spans, start }] of cells.entries()) {
    if (column) append(' │ ');
    const begin = position;
    for (const { text, link } of spans) append(text, link);
    if (begin !== position)
      row.tableLine.cells.push({ cell: column, start: begin, end: position, offset: start });
    const width = widths[column];
    if (width !== undefined) {
      const used = stringDisplayWidth(spans.map(({ text }) => text).join(''));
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
      const contentLines = (node.value ?? '')
        .split('\n')
        .map((line) => [span(line, context.codeStyle ?? '36')]);
      return [codeFenceLine(width, node.lang), ...contentLines, codeFenceLine(width)];
    }
    case 'blockquote':
      return (node.children ?? []).flatMap((child) =>
        blocks(child, width, context).map((line) => prepend(span('│ ', '36'), line)),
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
          .map((line, row) => prepend(span(row === 0 ? prefix : ' '.repeat(prefix.length), '36'), line));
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
      // Reserve the same row numbers for both table layouts, including the optional separator.
      const table = { height: rows.length + 1 };
      if (width < count * 5)
        return rows.map((row, i) =>
          joinTableCells(
            row.map((spans) => ({ spans, start: 0 })),
            [],
            i === 0 ? '1;36' : '',
            table,
            i === 0 ? 0 : i + 1,
          ),
        );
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
      separator.tableLine = { table, row: 1, cells: [] };
      return rows.flatMap((row, i) => {
        const cells = widths.map((cellWidth, col) => [...wrapStyledLine(row[col] ?? [], cellWidth)]);
        const rendered = Array.from({ length: Math.max(...cells.map((cell) => cell.length)) }, (_, y) =>
          joinTableCells(
            cells.map((cell) => cell[y] ?? { spans: [], start: 0 }),
            widths,
            i === 0 ? '1;36' : '',
            table,
            i === 0 ? 0 : i + 1,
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
    yield { spans: row, soft, start, end };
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
  return renderParsedMarkdown(parseMarkdown(text), width, color, softWraps, hyperlinkNamespace);
}

interface ParsedMarkdown {
  readonly root: Node & { children: readonly Node[] };
  readonly definitions: ReadonlyMap<string, string>;
}

export function parseMarkdown(text: string): ParsedMarkdown {
  const root = fromMarkdown(text, syntax);
  const definitions = new Map<string, string>();
  collectDefinitions(root, definitions);
  return { root, definitions };
}

export function renderParsedMarkdown(
  { root, definitions }: ParsedMarkdown,
  width: number,
  color: boolean,
  softWraps?: Set<number>,
  hyperlinkNamespace?: string,
  positions?: MarkdownRowPosition[],
  codeStyle?: string,
): string[] {
  const context: RenderContext = { hyperlinkNamespace, definitions, codeStyle };
  const result: string[] = [];
  let logicalLine = 0;
  let table: TableLine['table'] | undefined;
  let tableStart = 0;
  for (const child of root.children) {
    const lines = blocks(child, width, context);
    if (lines.length && result.length) {
      result.push('');
      positions?.push({ line: logicalLine++, offset: 0 });
    }
    for (const line of lines) {
      const source = line.tableLine;
      if (positions && source && source.table !== table) {
        table = source.table;
        tableStart = logicalLine;
        logicalLine += table.height;
      }
      let paragraphStart = 0;
      for (const { spans, soft, start, end } of wrapStyledLine(line, width)) {
        if (soft) softWraps?.add(result.length);
        if (positions) {
          if (source) {
            const cells = source.cells.flatMap((cell) => {
              const left = Math.max(start, cell.start);
              const right = Math.min(end, cell.end);
              return left < right
                ? [
                    {
                      cell: cell.cell,
                      start: left - start,
                      end: right - start,
                      offset: cell.offset + left - cell.start,
                    },
                  ]
                : [];
            });
            positions.push({ line: tableStart + source.row, offset: start, cells });
          } else {
            if (!soft) {
              paragraphStart = start;
              logicalLine++;
            }
            positions.push({ line: logicalLine - 1, offset: start - paragraphStart });
          }
        }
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
