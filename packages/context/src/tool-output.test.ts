import { describe, expect, it } from 'vitest';
import type { ToolCallId, ToolOutcome, ToolResult } from '@saturn-universe/core';
import { compactToolOutcome, modelToolOutcome, toolResultPage, toolResultTextPage } from './tool-output.js';

function successOutcome(text: string): ToolOutcome {
  return { status: 'success', content: [{ type: 'text', text }] };
}

describe('tool-output', () => {
  it('snaps interior UTF-8 offsets back and advances even on a one-byte page', () => {
    const value = successOutcome('A中🌍B');
    for (const [offset, actual, next, text] of [
      [2, 1, 4, '中'],
      [3, 1, 4, '中'],
      [5, 4, 8, '🌍'],
      [7, 4, 8, '🌍'],
    ] as const) {
      expect(toolResultTextPage(value, { byteOffset: offset, maxBytes: 1 })).toMatchObject({
        actualByteOffset: actual,
        nextByteOffset: next,
        text,
      });
    }
    expect(toolResultTextPage(value, { byteOffset: 9 })).toMatchObject({
      actualByteOffset: 9,
      nextByteOffset: null,
      text: '',
    });
    for (const byteOffset of [-1, 10, 1.5]) expect(toolResultTextPage(value, { byteOffset })).toBeUndefined();
  });
  it.each([{}, { format: 'raw_json' as const }, { query: '中' }, { lineOffset: 1, lineCount: 2 }])(
    'round trips UTF-8 using returned cursors %j',
    (options) => {
      const value = successOutcome('head\r\nA中🌍B\r\n尾行\r\nend');
      const full = toolResultTextPage(value, options)!;
      const interior = Buffer.from(full.text).indexOf('🌍') + 2;
      expect(toolResultTextPage(value, { ...options, byteOffset: interior, maxBytes: 1 })).toMatchObject({
        actualByteOffset: interior - 2,
        text: '🌍',
      });
      let byteOffset: number | null = 0,
        text = '';
      while (byteOffset !== null) {
        const page: NonNullable<ReturnType<typeof toolResultTextPage>> = toolResultTextPage(value, {
          ...options,
          byteOffset,
          maxBytes: 1,
        })!;
        expect(page.actualByteOffset).toBe(byteOffset);
        text += page.text;
        const next: number | null =
          'lineOffset' in options ? (page.nextWindowByteOffset ?? null) : page.nextByteOffset;
        if (next !== null) expect(next).toBeGreaterThan(byteOffset);
        byteOffset = next;
      }
      expect(text).toBe(full.text);
    },
  );
  it('projects redundant structured data once without changing the durable result', () => {
    const text = '{"b":[1,2],"a":"sample"}';
    const data = { a: 'sample', b: [1, 2] };
    const result = {
      status: 'success' as const,
      content: [{ type: 'text' as const, text }],
      data,
    };
    expect(compactToolOutcome(result)).toEqual(successOutcome(text));
    expect(result.data).toBe(data);
    for (const other of ['short summary', '{"b":[1,2]}', '{invalid']) {
      const formatted = { ...result, content: [{ type: 'text' as const, text: other }] };
      expect(compactToolOutcome(formatted)).toBe(formatted);
    }
    const multiple = { ...result, content: [...result.content, ...result.content] };
    expect(compactToolOutcome(multiple)).toBe(multiple);
  });

  it('includes evidence in new unknown tool results and preserves legacy model history', () => {
    const result: ToolResult = {
      toolCallId: 'write-call' as ToolCallId,
      effect: 'unknown',
      evidenceRef: 'receipt',
      outcome: {
        status: 'error',
        error: { code: 'WRITE_UNCONFIRMED', message: 'Verify the write', retryable: false },
        data: { output: 'x'.repeat(20_000) },
      },
    };
    expect(modelToolOutcome(result)).not.toHaveProperty('effect');
    expect(modelToolOutcome(result)).not.toHaveProperty('evidence_ref');
    expect(modelToolOutcome({ ...result, unknownDisposition: 'agent_first' })).toMatchObject({
      effect: 'unknown',
      evidence_ref: 'receipt',
      error: { code: 'WRITE_UNCONFIRMED' },
    });
  });

  it('preserves managed process handles and output cursors when truncating a large result', () => {
    const projected = modelToolOutcome({
      toolCallId: 'managed-output' as ToolCallId,
      effect: 'none',
      outcome: {
        status: 'success',
        content: [{ type: 'text', text: 'large process output\n' + 'a'.repeat(20000) }],
        data: {
          process_id: 'a'.repeat(64),
          status: 'running',
          next_stdout_offset: 20000,
          next_stderr_offset: 0,
          stdout: 'a'.repeat(20000),
          stderr: '',
          scope: { workspaceId: 'workspace', runId: 'run', agentId: 'agent' },
        },
      },
    });
    expect(projected).toMatchObject({
      data: { process_id: 'a'.repeat(64), next_stdout_offset: 20000, next_stderr_offset: 0 },
    });
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(8192);
  });

  it('bounds timeout output while retaining its code and paging the original stdout and stderr', () => {
    const outcome: ToolOutcome = {
      status: 'error',
      error: { code: 'TIMEOUT', message: 'Process exceeded its deadline', retryable: false },
      data: {
        stdout: 'PARTIAL_HEAD\n' + 'x'.repeat(16000),
        stderr: 'PARTIAL_TAIL',
        exitCode: null,
        terminationConfirmed: true,
      },
    };
    const projected = modelToolOutcome({
      toolCallId: 'timeout-call' as ToolCallId,
      outcome,
      effect: 'applied',
    });
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(8192);
    expect(projected).toMatchObject({ status: 'error', error: { code: 'TIMEOUT', retryable: false } });
    expect(JSON.stringify(projected)).toContain('PARTIAL_HEAD');
    expect(JSON.stringify(projected)).toContain('PARTIAL_TAIL');
    expect(JSON.stringify(projected)).toContain('tool_call_id=timeout-call');
    expect(toolResultTextPage(outcome, { lineOffset: 4, lineCount: 2 })?.text).toContain('PARTIAL_TAIL');
    expect(toolResultTextPage(outcome, { format: 'raw_json' })?.text).toContain('"data"');
  });

  it('inlines outcomes up to 8192 bytes and produces head+tail preview above 8192 bytes', () => {
    const mediumText = 'line\n'.repeat(1200); // ~7200 bytes canonicalJson (< 8192)
    const mediumResult: ToolResult = {
      toolCallId: 'call-med' as ToolCallId,
      outcome: successOutcome(mediumText),
      effect: 'none',
    };
    expect(modelToolOutcome(mediumResult)).toEqual(mediumResult.outcome);

    const largeText =
      'HEAD_MARKER_' + 'a'.repeat(2000) + '\nMIDDLE_OMITTED_MARKER\n' + 'b'.repeat(7000) + '_TAIL_MARKER';
    const largeResult: ToolResult = {
      toolCallId: 'call-big' as ToolCallId,
      outcome: successOutcome(largeText),
      effect: 'none',
    };
    const projected = modelToolOutcome(largeResult);
    expect(projected.status).toBe('success');
    if (projected.status === 'success') {
      const text = projected.content[0]?.type === 'text' ? projected.content[0].text : '';
      expect(text).toContain('HEAD_MARKER_');
      expect(text).toContain('_TAIL_MARKER');
      expect(text).not.toContain('MIDDLE_OMITTED_MARKER');
      expect(text).toContain('bytes omitted');
      expect(text).toContain('tool_call_id=call-big, byte_offset=0');
      expect(text).toContain('query');
    }
    const withoutReader = JSON.stringify(modelToolOutcome(largeResult, { canReadRetainedResult: false }));
    expect(Buffer.byteLength(withoutReader)).toBeLessThanOrEqual(8192);
    expect(withoutReader).toContain('Output truncated');
    expect(withoutReader).not.toContain('read_tool_result');
  });

  it('keeps UTF-8 boundaries safe in head+tail previews', () => {
    const utf8Large = '中'.repeat(3000) + 'TAIL_界';
    const projected = modelToolOutcome({
      toolCallId: 'call-utf8' as ToolCallId,
      outcome: successOutcome(utf8Large),
      effect: 'none',
    });
    expect(projected.status).toBe('success');
    if (projected.status === 'success') {
      const text = projected.content[0]?.type === 'text' ? projected.content[0].text : '';
      expect(text).not.toContain('\uFFFD');
      expect(text).toContain('TAIL_界');
    }
  });

  it('keeps toolResultPage backward-compatible for raw JSON', () => {
    const outcome = successOutcome('hello\nworld');
    const page = toolResultPage(outcome, 0, 64);
    expect(page).toBeDefined();
    expect(page!.text).toContain('hello\\nworld');
    expect(page!.totalBytes).toBeGreaterThan(20);
  });

  it('scales inline and head+tail preview budgets up to 32 KiB for large context windows', () => {
    const mediumLargeText = 'FUNC_LINE\n'.repeat(2000); // ~20 KB (< 32 KiB, > 8 KiB)
    const mediumLargeResult: ToolResult = {
      toolCallId: 'call-large-ctx-inline' as ToolCallId,
      outcome: successOutcome(mediumLargeText),
      effect: 'none',
    };
    expect(modelToolOutcome(mediumLargeResult, { contextWindow: 128000 })).toEqual(mediumLargeResult.outcome);

    const hugeText =
      'LARGE_HEAD_' + 'a'.repeat(10000) + '\nMIDDLE_CHUNK\n' + 'b'.repeat(26000) + '_LARGE_TAIL';
    const hugeProjected = modelToolOutcome(
      {
        toolCallId: 'call-large-ctx-trunc' as ToolCallId,
        outcome: successOutcome(hugeText),
        effect: 'none',
      },
      { contextWindow: 1050000 },
    );
    expect(hugeProjected.status).toBe('success');
    if (hugeProjected.status === 'success') {
      const text = hugeProjected.content[0]?.type === 'text' ? hugeProjected.content[0].text : '';
      expect(text).toContain('LARGE_HEAD_');
      expect(text).toContain('_LARGE_TAIL');
      expect(text).not.toContain('MIDDLE_CHUNK');
      expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(8192);
      expect(Buffer.byteLength(JSON.stringify(hugeProjected), 'utf8')).toBeLessThanOrEqual(32768);
    }
  });

  it('extracts plain text by default in toolResultTextPage with 4096 default and 32768 max cap', () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `line-${i}: payload_${'x'.repeat(30)}`);
    const outcome = successOutcome(lines.join('\n'));

    const page1 = toolResultTextPage(outcome);
    expect(page1).toBeDefined();
    expect(page1!.text.startsWith('line-0:')).toBe(true);
    expect(page1!.text).not.toContain('\\n');
    expect(Buffer.byteLength(page1!.text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(page1!.nextByteOffset).toBeGreaterThan(0);
    expect(page1!.totalLines).toBe(1200);

    const capped = toolResultTextPage(outcome, { maxBytes: 65536 });
    expect(capped).toBeDefined();
    expect(Buffer.byteLength(capped!.text, 'utf8')).toBeGreaterThan(8192);
    expect(Buffer.byteLength(capped!.text, 'utf8')).toBeLessThanOrEqual(32768);

    const raw = toolResultTextPage(outcome, { format: 'raw_json', maxBytes: 512 });
    expect(raw).toBeDefined();
    expect(raw!.text).toContain('"content":[{"text":"line-0:');
  });

  it('supports line_offset/line_count windowing and case-insensitive query with context', () => {
    const lines = Array.from(
      { length: 20 },
      (_, i) => `row ${i}: ${i === 10 ? 'Target_Match_Here' : 'noise'}`,
    );
    const outcome = successOutcome(lines.join('\n'));

    const windowPage = toolResultTextPage(outcome, { lineOffset: 5, lineCount: 3 });
    expect(windowPage).toBeDefined();
    expect(windowPage!.text).toBe('row 5: noise\nrow 6: noise\nrow 7: noise');
    expect(windowPage!.totalLines).toBe(20);

    const queryPage = toolResultTextPage(outcome, { query: 'target_match' });
    expect(queryPage).toBeDefined();
    expect(queryPage!.matchedLines).toBe(1);
    expect(queryPage!.text).toContain('11: row 10: Target_Match_Here');
    expect(queryPage!.text).toContain('9: row 8: noise');
    expect(queryPage!.text).toContain('13: row 12: noise');

    const missPage = toolResultTextPage(outcome, { query: 'nonexistent_needle' });
    expect(missPage).toBeDefined();
    expect(missPage!.matchedLines).toBe(0);
    expect(missPage!.nextByteOffset).toBeNull();
  });

  it('extracts error message cleanly when outcome is not success', () => {
    const errOutcome: ToolOutcome = {
      status: 'error',
      error: { code: 'PROCESS_START_FAILED', message: 'Binary missing', retryable: false },
    };
    const page = toolResultTextPage(errOutcome);
    expect(page).toEqual({
      actualByteOffset: 0,
      text: 'PROCESS_START_FAILED: Binary missing',
      totalBytes: Buffer.byteLength('PROCESS_START_FAILED: Binary missing', 'utf8'),
      nextByteOffset: null,
      totalLines: 1,
    });
  });

  it('resumes a UTF-8 line window and preserves the absolute cursor across CRLF separators', () => {
    const source = 'header\r\n第一行\r\n第二行\r\nfooter';
    const outcome = successOutcome(source);
    const window = { lineOffset: 1, lineCount: 2 };
    const first = toolResultTextPage(outcome, { ...window, maxBytes: 13 });
    expect(first).toMatchObject({
      text: '第一行\n第',
      nextWindowByteOffset: 13,
      nextByteOffset: Buffer.byteLength('header\r\n第一行\r\n第'),
    });
    const second = toolResultTextPage(outcome, { ...window, byteOffset: first!.nextWindowByteOffset! });
    expect(second).toMatchObject({ text: '二行', nextLineOffset: 3 });
    expect(second?.nextWindowByteOffset).toBeUndefined();
    expect(toolResultTextPage(outcome, { byteOffset: first!.nextByteOffset! })?.text).toBe('二行\r\nfooter');
    expect(toolResultTextPage(outcome, { lineOffset: second!.nextLineOffset!, lineCount: 2 })?.text).toBe(
      'footer',
    );
  });
});
