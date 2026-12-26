import { freezeSnapshot, retainedToolReference, RuntimeError } from '@saturn-universe/core';
import { stripVTControlCharacters } from 'node:util';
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
import type { RunDetails } from '@saturn-universe/storage';
import type { ToolReconciliationPreview } from '@saturn-universe/protocol';
import { redactExportValue } from './logger.js';

const credentialKey =
  /authorization|api[_-]?key|token|secret|pass(?:word|wd)?|cookie|credential|private[_-]?key|(?:^|[._-])key(?:$|[._-])/i;

function fields(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function secretValues(entries: Readonly<Record<string, unknown>> | undefined): string[] {
  return Object.entries(entries ?? {}).flatMap(([name, value]) => {
    if (!credentialKey.test(name) || typeof value !== 'string' || !value.trim()) return [];
    const authorization = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1];
    return authorization ? [value, authorization] : [value];
  });
}

export function runQueryTools(
  tools: RunDetails['tools'],
  hostSecrets: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const secrets = [...hostSecrets, ...secretValues(env)];
  for (const { call } of tools) {
    const args = call.arguments.kind === 'json' ? fields(call.arguments.value) : undefined;
    secrets.push(
      ...secretValues(args),
      ...secretValues(fields(args?.auth)),
      ...secretValues(fields(args?.env)),
      ...secretValues(fields(args?.headers)),
    );
  }
  const preview = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return;
    const text = (redactExportValue(stripVTControlCharacters(value), secrets) as string)
      .replace(
        /(?<![\w.-])(?=[\w.-]*(?:authorization|api[_-]?key|token|secret|pass(?:word|wd)?|cookie|credential|private[_-]?key))([\w.-]+["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi,
        '$1[REDACTED]',
      )
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .trim();
    return text.length > 240 ? text.slice(0, 239).replace(/[\uD800-\uDBFF]$/, '') + '…' : text || undefined;
  };
  return tools.map(({ unknownEvidence, ...tool }) => {
    if (tool.status !== 'outcome_unknown') return tool;
    const { arguments: args, ...call } = tool.call;
    const argsValue = args.kind === 'json' ? fields(args.value) : undefined;
    const observation = unknownEvidence?.observation;
    const outcome = observation?.outcome;
    const data = fields(outcome?.data);
    const textPart =
      outcome?.status === 'success' ? outcome.content.find((part) => part.type === 'text') : undefined;
    const reconciliationPreview: ToolReconciliationPreview = {
      target: preview(argsValue?.path),
      reason: preview(unknownEvidence?.reason),
      reference: preview(observation?.evidenceRef),
      handle: preview(data?.process_id ?? data?.handle ?? data?.receipt_id ?? argsValue?.process_id),
      error: preview(outcome && 'error' in outcome ? outcome.error.message : undefined),
      stdout: preview(data?.stdout),
      stderr: preview(data?.stderr),
      output: preview(data?.partial_output ?? data?.output ?? textPart?.text),
    };
    return { ...tool, call, reconciliationPreview };
  });
}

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

export function createToolResultReader(
  reader: ToolExecutionReader & Partial<Pick<SqliteStore['toolReader'], 'resultIndex'>>,
  secrets: readonly string[] = [],
): ToolBinding {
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
        // An existing, authorized ID always wins. Foreign IDs behave exactly
        // like missing ones, including for the virtual directory selector.
        const selector = /^index(?::(\d{1,16}):(\d{1,16}))?$/.exec(tool_call_id);
        let directory: ToolOutcome | undefined;
        let anchor: string | undefined;
        let nextIndex: string | undefined;
        let matches = 0;
        if (selector && reader.resultIndex && call?.agentSessionId !== context.agentSessionId) {
          let seq = Number(selector[1] ?? Number.MAX_SAFE_INTEGER);
          let part = Number(selector[2] ?? Number.MAX_SAFE_INTEGER);
          if (Number.isSafeInteger(seq) && Number.isSafeInteger(part)) {
            const needle = query?.replaceAll('\\', '/').toLowerCase();
            const lines: string[] = [];
            const hidden = [...secrets, ...secretValues(process.env)].filter(Boolean);
            // Skip empty windows for targeted queries. Bound database work and
            // keep byte/line pagination anchored to the first matching window.
            for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
              const window = await reader.resultIndex(context.agentSessionId, seq, part);
              context.signal.throwIfAborted();
              for (const { id, tool, path } of window.entries) {
                const ref = retainedToolReference(id, tool, path);
                if (!ref) continue;
                const file =
                  'path' in ref &&
                  typeof ref.path === 'string' &&
                  !hidden.some((secret) => ref.path.includes(secret))
                    ? ref.path
                    : undefined;
                if (needle && !tool.toLowerCase().includes(needle) && !file?.toLowerCase().includes(needle))
                  continue;
                lines.push(JSON.stringify({ tool_call_id: id, tool, path: file }));
              }
              matches = lines.length;
              anchor = window.anchor;
              nextIndex = window.next;
              if (!needle || matches || !nextIndex) break;
              const cursor = /^index:(\d{1,16}):(\d{1,16})$/.exec(nextIndex);
              if (!cursor) break;
              seq = Number(cursor[1]);
              part = Number(cursor[2]);
              if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(part)) break;
            }
            directory = { status: 'success', content: [{ type: 'text', text: lines.join('\n') }] };
          }
        }
        const unknown = call?.status === 'outcome_unknown' ? call.unknownEvidence : undefined;
        if (!directory && (call?.agentSessionId !== context.agentSessionId || (!call.result && !unknown)))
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
        const outcome = directory ??
          call?.result?.outcome ??
          unknown?.observation?.outcome ?? {
            status: 'error',
            error: { code: 'TOOL_OUTCOME_UNKNOWN', message: unknown!.reason, retryable: false },
          };
        const page = toolResultTextPage(outcome, {
          ...(byte_offset !== undefined ? { byteOffset: byte_offset } : {}),
          ...(max_bytes !== undefined ? { maxBytes: max_bytes } : {}),
          ...(line_offset !== undefined ? { lineOffset: line_offset } : {}),
          ...(line_count !== undefined ? { lineCount: line_count } : {}),
          ...(!directory && query !== undefined ? { query } : {}),
          ...(format !== undefined ? { format } : {}),
        });
        if (!page)
          return {
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'INVALID_ARGUMENTS',
                message: 'Offset is outside the selected result',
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
              ...(directory
                ? {
                    matched_lines: matches,
                    ...(anchor ? { index_id: anchor } : {}),
                    ...(nextIndex ? { next_index_id: nextIndex } : {}),
                  }
                : {}),
              actual_byte_offset: page.actualByteOffset,
              next_byte_offset: page.nextByteOffset,
              ...(page.nextWindowByteOffset !== undefined
                ? { next_window_byte_offset: page.nextWindowByteOffset }
                : {}),
              ...(page.nextLineOffset !== undefined ? { next_line_offset: page.nextLineOffset } : {}),
              total_bytes: page.totalBytes,
              total_lines: page.totalLines,
              ...(unknown
                ? {
                    effect: 'unknown',
                    attempt_id: unknown.attemptId,
                    reason: unknown.reason,
                    ...(unknown.observation?.evidenceRef !== undefined
                      ? { evidence_ref: unknown.observation.evidenceRef }
                      : {}),
                  }
                : {}),
              ...(page.matchedLines !== undefined ? { matched_lines: page.matchedLines } : {}),
            },
          },
        };
      },
    },
  };
}
