import { canonicalJson, RuntimeError } from '@saturn-universe/core';
import type { JsonValue, RuntimeHooks, ToolOutcome, ToolResult } from '@saturn-universe/core';

const defaultInlineLimit = 8192;
const largeContextInlineLimit = 32768;
const largeContextWindowThreshold = 64000;
const defaultPreviewHeadBytes = 1536;
const defaultPreviewTailBytes = 512;
const defaultHeadTailThresholdBytes = 2048;
const largePreviewHeadBytes = 8192;
const largePreviewTailBytes = 4096;
const largeHeadTailThresholdBytes = 12288;
const defaultPageMaxBytes = 4096;
const maxPageMaxBytes = 32768;
const queryContextLines = 2;

export interface ModelToolOutcomeOptions {
  readonly contextWindow?: number;
  readonly inlineLimit?: number;
  readonly canReadRetainedResult?: boolean;
}

export interface ToolResultTextPageOptions {
  readonly byteOffset?: number;
  readonly maxBytes?: number;
  readonly lineOffset?: number;
  readonly lineCount?: number;
  readonly query?: string;
  readonly format?: 'text' | 'raw_json';
}

export interface ToolResultTextPage {
  /** Start in the selected representation after snapping back to a UTF-8 boundary. */
  readonly actualByteOffset: number;
  readonly text: string;
  readonly totalBytes: number;
  readonly nextByteOffset: number | null;
  readonly nextWindowByteOffset?: number;
  readonly nextLineOffset?: number;
  readonly totalLines: number;
  readonly matchedLines?: number;
}

export function toolResultPage(outcome: ToolOutcome, offset: number, length: number) {
  const bytes = Buffer.from(canonicalJson(outcome));
  if (offset > bytes.length || (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)) return;
  let end = Math.min(offset + length, bytes.length);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return {
    text: bytes.toString('utf8', offset, end),
    totalBytes: bytes.length,
    nextByteOffset: end < bytes.length ? end : null,
  };
}

export function toolResultTextPage(
  outcome: ToolOutcome,
  options: ToolResultTextPageOptions = {},
): ToolResultTextPage | undefined {
  const format = options.format ?? 'text';
  const sourceText = format === 'raw_json' ? canonicalJson(outcome) : extractOutcomeText(outcome);
  const allLines = sourceText.length === 0 ? [] : sourceText.split(/\r?\n/);
  const totalLines = allLines.length;
  const totalBytes = Buffer.byteLength(sourceText, 'utf8');
  const maxBytes = Math.min(
    maxPageMaxBytes,
    Math.max(1, Math.trunc(options.maxBytes ?? defaultPageMaxBytes)),
  );
  const byteOffset = options.byteOffset ?? 0;
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) return;

  if (options.query !== undefined && options.query.length > 0) {
    const needle = options.query.toLowerCase();
    const matchedIndices: number[] = [];
    for (let i = 0; i < allLines.length; i++) {
      if (allLines[i]!.toLowerCase().includes(needle)) matchedIndices.push(i);
    }
    if (matchedIndices.length === 0) {
      if (byteOffset) return;
      return {
        actualByteOffset: 0,
        text: `No lines matched query "${options.query}" (${totalLines} total lines, ${totalBytes} total bytes).`,
        totalBytes,
        nextByteOffset: null,
        totalLines,
        matchedLines: 0,
      };
    }
    const ranges: [number, number][] = [];
    for (const idx of matchedIndices) {
      const start = Math.max(0, idx - queryContextLines);
      const end = Math.min(allLines.length - 1, idx + queryContextLines);
      const prev = ranges.at(-1);
      if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
      else ranges.push([start, end]);
    }
    const hunks = ranges.map(([start, end]) => {
      const lines: string[] = [];
      for (let i = start; i <= end; i++) lines.push(`${i + 1}: ${allLines[i]}`);
      return lines.join('\n');
    });
    const filteredText = hunks.join('\n---\n');
    const slice = sliceUtf8Range(Buffer.from(filteredText, 'utf8'), byteOffset, maxBytes);
    if (!slice) return;
    return {
      text: slice.text,
      actualByteOffset: slice.actualByteOffset,
      totalBytes,
      nextByteOffset: slice.nextByteOffset,
      totalLines,
      matchedLines: matchedIndices.length,
    };
  }

  if (options.lineOffset !== undefined || options.lineCount !== undefined) {
    const startLine = Math.max(0, Math.trunc(options.lineOffset ?? 0));
    if (startLine > allLines.length || (allLines.length > 0 && startLine === allLines.length)) return;
    const count =
      options.lineCount !== undefined ? Math.max(1, Math.trunc(options.lineCount)) : allLines.length;
    const endLine = Math.min(allLines.length, startLine + count);
    const windowText = allLines.slice(startLine, endLine).join('\n');
    const windowBytes = Buffer.from(windowText, 'utf8');
    const slice = sliceUtf8Range(windowBytes, byteOffset, maxBytes);
    if (!slice) return;
    const nextWindowByteOffset = slice.nextByteOffset;
    let nextByteOffset: number | null = null;
    if (nextWindowByteOffset !== null) {
      const prefixLines = windowBytes.toString('utf8', 0, nextWindowByteOffset).split('\n');
      const sourceLineStart = lineStart(sourceText, startLine + prefixLines.length - 1);
      nextByteOffset =
        Buffer.byteLength(sourceText.slice(0, sourceLineStart)) + Buffer.byteLength(prefixLines.at(-1)!);
    } else if (endLine < totalLines) {
      nextByteOffset = Buffer.byteLength(sourceText.slice(0, lineStart(sourceText, endLine)));
    }
    return {
      text: slice.text,
      actualByteOffset: slice.actualByteOffset,
      totalBytes,
      nextByteOffset,
      totalLines,
      ...(nextWindowByteOffset !== null ? { nextWindowByteOffset } : {}),
      ...(nextWindowByteOffset === null && endLine < totalLines ? { nextLineOffset: endLine } : {}),
    };
  }

  const slice = sliceUtf8Range(Buffer.from(sourceText, 'utf8'), byteOffset, maxBytes);
  if (!slice) return;
  return {
    text: slice.text,
    actualByteOffset: slice.actualByteOffset,
    totalBytes: slice.totalBytes,
    nextByteOffset: slice.nextByteOffset,
    totalLines,
  };
}

// Only change the model projection. Retained results and formatter inputs keep both fields.
export function compactToolOutcome(outcome: ToolOutcome): ToolOutcome {
  if (
    outcome.status !== 'success' ||
    outcome.content.length !== 1 ||
    !outcome.data ||
    typeof outcome.data !== 'object'
  )
    return outcome;
  const part = outcome.content[0];
  if (part?.type !== 'text' || part.text.length > largeContextInlineLimit || !/^[\[{]/.test(part.text))
    return outcome;
  try {
    if (canonicalJson(JSON.parse(part.text)) !== canonicalJson(outcome.data)) return outcome;
    const { data: _duplicate, ...projected } = outcome;
    return projected;
  } catch {
    return outcome;
  }
}

export function modelToolOutcomeWithEvidence(result: ToolResult) {
  const { effect, evidenceRef, outcome, unknownDisposition } = result;
  return unknownDisposition
    ? { ...outcome, effect, ...(evidenceRef === undefined ? {} : { evidence_ref: evidenceRef }) }
    : outcome;
}

export function modelToolOutcome(result: ToolResult, options?: ModelToolOutcomeOptions): ToolOutcome {
  const { toolCallId } = result;
  const outcome = modelToolOutcomeWithEvidence(result);
  const inlineLimit = resolveInlineLimit(options);
  if (Buffer.byteLength(canonicalJson(outcome)) <= inlineLimit) return outcome;
  const rawText = extractOutcomeText(outcome);
  const textBuf = Buffer.from(rawText, 'utf8');
  const totalBytes = textBuf.length;
  const totalLines = rawText.length === 0 ? 0 : rawText.split(/\r?\n/).length;
  const omission = `Output truncated (${totalBytes} bytes, ${totalLines} lines).`;
  const pointer =
    options?.canReadRetainedResult === false
      ? omission
      : `${omission} Read with read_tool_result, tool_call_id=${toolCallId}, byte_offset=0 (supports max_bytes, line_offset, line_count, query).`;

  if (outcome.status !== 'success') {
    const { data: originalData, ...base } = outcome;
    const data = boundedMetadata(originalData);
    const preview = buildHeadTailPreview(textBuf, inlineLimit);
    const message = preview ? `${preview}\n${pointer}` : pointer;
    const projected = {
      ...base,
      error: { ...outcome.error, message },
      ...(data === undefined ? {} : { data }),
    };
    return Buffer.byteLength(canonicalJson(projected)) <= inlineLimit
      ? projected
      : { ...base, error: { ...outcome.error, message: pointer } };
  }

  const data = boundedMetadata(outcome.data);
  const preview = buildHeadTailPreview(textBuf, inlineLimit);
  const content = [{ type: 'text' as const, text: preview ? `${preview}\n${pointer}` : pointer }];
  const projected = { status: 'success' as const, content, ...(data === undefined ? {} : { data }) };
  return Buffer.byteLength(canonicalJson(projected)) <= inlineLimit
    ? projected
    : { ...projected, content: [{ type: 'text', text: pointer }] };
}

export async function formatModelToolOutcome(
  result: ToolResult,
  format: NonNullable<RuntimeHooks['formatToolResult']>,
  preview?: ModelToolOutcomeOptions,
): Promise<ToolOutcome> {
  const outcome = preview ? modelToolOutcome(result, preview) : modelToolOutcomeWithEvidence(result);
  const text = outcome.status === 'success' ? extractOutcomeText(outcome) : outcome.error.message;
  const replacement = await format(structuredClone(result), text);
  if (replacement === undefined) return outcome;
  if (typeof replacement !== 'string')
    throw new RuntimeError('INVALID_TOOL_RESULT_FORMAT', 'Tool result formatter must return text');
  const formatted: ToolOutcome =
    outcome.status === 'success'
      ? {
          ...outcome,
          content: [
            { type: 'text', text: replacement },
            ...outcome.content.filter((part) => part.type !== 'text'),
          ],
        }
      : { ...outcome, error: { ...outcome.error, message: replacement } };
  return preview ? modelToolOutcome({ ...result, outcome: formatted }, preview) : formatted;
}

function resolveInlineLimit(options?: ModelToolOutcomeOptions): number {
  if (options?.inlineLimit !== undefined) {
    return Math.max(defaultInlineLimit, Math.trunc(options.inlineLimit));
  }
  if (options?.contextWindow !== undefined && options.contextWindow >= largeContextWindowThreshold) {
    return largeContextInlineLimit;
  }
  return defaultInlineLimit;
}

function extractOutcomeText(outcome: ToolOutcome): string {
  if (outcome.status !== 'success') {
    const error = `${outcome.error.code}: ${outcome.error.message}`;
    if (outcome.data === undefined) return error;
    if (outcome.data && typeof outcome.data === 'object' && !Array.isArray(outcome.data)) {
      const { stdout, stderr } = outcome.data as { readonly [key: string]: JsonValue };
      if (typeof stdout === 'string' || typeof stderr === 'string')
        return `${error}\nstdout:\n${typeof stdout === 'string' ? stdout : ''}\nstderr:\n${typeof stderr === 'string' ? stderr : ''}`;
    }
    return `${error}\n${canonicalJson(outcome.data)}`;
  }
  const textParts = outcome.content.filter((part) => part.type === 'text').map((part) => part.text);
  if (textParts.length > 0) return textParts.join('\n');
  if (outcome.data !== undefined) return canonicalJson(outcome.data);
  return canonicalJson(outcome);
}

function buildHeadTailPreview(buf: Buffer, inlineLimit: number): string {
  if (buf.length === 0) return '';
  const useLarge = inlineLimit >= largeContextInlineLimit;
  const headBytes = useLarge ? largePreviewHeadBytes : defaultPreviewHeadBytes;
  const tailBytes = useLarge ? largePreviewTailBytes : defaultPreviewTailBytes;
  const thresholdBytes = useLarge ? largeHeadTailThresholdBytes : defaultHeadTailThresholdBytes;
  if (buf.length <= thresholdBytes) return sliceUtf8Prefix(buf, headBytes);
  const head = sliceUtf8Prefix(buf, headBytes);
  const tail = sliceUtf8Suffix(buf, tailBytes);
  const omittedBytes = Math.max(
    0,
    buf.length - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
  );
  if (omittedBytes === 0) return buf.toString('utf8');
  return `${head}\n... [${omittedBytes} bytes omitted] ...\n${tail}`;
}

function sliceUtf8Prefix(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Suffix(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

function sliceUtf8Range(
  bytes: Buffer,
  offset: number,
  length: number,
): { text: string; actualByteOffset: number; totalBytes: number; nextByteOffset: number | null } | undefined {
  if (offset > bytes.length) return;
  while (offset > 0 && offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset--;
  let end = Math.min(offset + length, bytes.length);
  while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end === offset && offset < bytes.length) {
    end = offset + 1;
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end++;
  }
  return {
    text: bytes.toString('utf8', offset, end),
    actualByteOffset: offset,
    totalBytes: bytes.length,
    nextByteOffset: end < bytes.length ? end : null,
  };
}

function lineStart(text: string, line: number): number {
  let start = 0;
  for (let i = 0; i < line; i++) start = text.indexOf('\n', start) + 1;
  return start;
}

function boundedMetadata(data: JsonValue | undefined): JsonValue | undefined {
  if (data === undefined) return;
  if (Buffer.byteLength(canonicalJson(data)) <= 512) return data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    // Process output is already previewed in the message; retain its handle and
    // paging cursors so the model can continue without re-reading the full result.
    const metadata = Object.fromEntries(
      Object.entries(data).filter(([key]) => !['stdout', 'stderr', 'scope'].includes(key)),
    );
    if (Buffer.byteLength(canonicalJson(metadata)) <= 512) return metadata;
  }
  return;
}
