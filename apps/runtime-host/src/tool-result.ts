import { freezeSnapshot, RuntimeError } from '@saturn-universe/core';
import type {
  ContentPart,
  JsonValue,
  RunId,
  SettledToolExecutionPage,
  ToolBinding,
  ToolCallId,
  ToolExecutionQuery,
  ToolExecutionReader,
  ToolOutcome,
} from '@saturn-universe/core';
import { toolResultTextPage } from '@saturn-universe/context';
import type { SqliteStore } from '@saturn-universe/storage';
import { redactExportValue } from './logger.js';

export function createPluginToolExecutionReader(
  reader: Pick<SqliteStore['toolReader'], 'settled'>,
  hostSecrets: readonly string[],
) {
  return async (runId: RunId, query: ToolExecutionQuery): Promise<SettledToolExecutionPage> => {
    const { page, toolCredentials } = await reader.settled(runId, query);
    const secrets = [...hostSecrets, ...toolCredentials];
    const redact = <T extends JsonValue>(value: T) => redactExportValue(value, secrets) as T;
    const records = page.records.map((record) => {
      const { arguments: args, result } = record;
      const { outcome, evidenceRef, ...fact } = result;
      const redactPart = (part: ContentPart): ContentPart => {
        switch (part.type) {
          case 'text':
            return { type: 'text', text: redact(part.text) };
          case 'file':
            return { ...part, name: redact(part.name) };
          case 'image':
            return part.alt === undefined ? part : { ...part, alt: redact(part.alt) };
        }
      };
      const data = outcome.data === undefined ? {} : { data: redact(outcome.data) };
      const redactedOutcome: ToolOutcome =
        outcome.status === 'success'
          ? { status: 'success', content: outcome.content.map(redactPart), ...data }
          : {
              status: outcome.status,
              error: { ...outcome.error, message: redact(outcome.error.message) },
              ...data,
            };
      return {
        ...record,
        arguments: args.kind === 'json' ? { ...args, value: redact(args.value) } : args,
        result: {
          ...fact,
          outcome: redactedOutcome,
          ...(evidenceRef === undefined ? {} : { evidenceRef: redact(evidenceRef) }),
        },
      };
    });
    return freezeSnapshot({ ...page, records });
  };
}

interface ReadToolResultInput {
  tool_call_id: string;
  byte_offset?: number;
  max_bytes?: number;
  line_offset?: number;
  line_count?: number;
  query?: string;
  format?: 'text' | 'raw_json';
}

export function createToolResultReader(reader: ToolExecutionReader): ToolBinding {
  return {
    definition: {
      name: 'read_tool_result',
      version: '1',
      description:
        'Read the retained result for a completed tool call in this agent session. Defaults to plain text (4096 bytes per page, max 32768). Supports byte_offset, max_bytes, line_offset (0-based), line_count, case-insensitive query filtering, and format ("text" | "raw_json").',
      inputSchema: {
        type: 'object',
        properties: {
          tool_call_id: { type: 'string', minLength: 1, maxLength: 200 },
          byte_offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 32768 },
          max_bytes: { type: 'integer', minimum: 1, maximum: 32768 },
          line_offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          line_count: { type: 'integer', minimum: 1, maximum: 1000 },
          query: { type: 'string', minLength: 1, maxLength: 256 },
          format: { type: 'string', enum: ['text', 'raw_json'] },
        },
        required: ['tool_call_id'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 5000,
    },
    handler: {
      async invoke(input, context) {
        const { tool_call_id, byte_offset, max_bytes, line_offset, line_count, query, format } =
          input as unknown as ReadToolResultInput;
        const call = await reader.read(tool_call_id as ToolCallId).catch((error: unknown) => {
          if (error instanceof RuntimeError && error.code === 'NOT_FOUND') return undefined;
          throw error;
        });
        context.signal.throwIfAborted();
        if (!call?.result || call.agentSessionId !== context.agentSessionId || call.status !== 'settled')
          return {
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'NOT_FOUND',
                message: 'No retained result for this tool_call_id',
                retryable: false,
              },
            },
          };
        const page = toolResultTextPage(call.result.outcome, {
          ...(byte_offset !== undefined ? { byteOffset: byte_offset } : {}),
          ...(max_bytes !== undefined ? { maxBytes: max_bytes } : {}),
          ...(line_offset !== undefined ? { lineOffset: line_offset } : {}),
          ...(line_count !== undefined ? { lineCount: line_count } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(format !== undefined ? { format } : {}),
        });
        if (!page)
          return {
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'INVALID_ARGUMENTS',
                message: 'Offset is outside the selected result or splits a UTF-8 character',
                retryable: false,
              },
            },
          };
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: page.text }],
            data: {
              next_byte_offset: page.nextByteOffset,
              ...(page.nextWindowByteOffset !== undefined
                ? { next_window_byte_offset: page.nextWindowByteOffset }
                : {}),
              ...(page.nextLineOffset !== undefined ? { next_line_offset: page.nextLineOffset } : {}),
              total_bytes: page.totalBytes,
              total_lines: page.totalLines,
              ...(page.matchedLines !== undefined ? { matched_lines: page.matchedLines } : {}),
            },
          },
        };
      },
    },
  };
}
