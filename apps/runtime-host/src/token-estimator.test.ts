import { describe, expect, it } from 'vitest';
import type { ModelRef, ToolSpec } from '@saturn-universe/core';
import { estimateStringTokens, responsesTokenCounter } from './token-estimator.js';

const model: ModelRef = { providerId: 'p', modelId: 'm', profileRef: 'p@1' };

describe('responsesTokenCounter', () => {
  it('avoids 2.5x-4x inflation on realistic English, code, and Chinese payloads while staying conservatively above 1x', async () => {
    const english =
      'The planner inspects the workspace directory and reads relevant source files before deciding whether to run a single agent or a parallel team. '.repeat(
        40,
      ); // ~5600 chars (~1100-1300 real BPE tokens)
    const englishEst = estimateStringTokens(english);
    expect(englishEst).toBeGreaterThan(1300);
    expect(englishEst).toBeLessThan(2100);

    const code =
      `export async function handleRequest(id: string, payload: Record<string, unknown>) {\n  return { ok: true, id, keys: Object.keys(payload) };\n}\n`.repeat(
        50,
      ); // ~7450 chars (~1800-2200 real BPE tokens)
    const codeEst = estimateStringTokens(code);
    expect(codeEst).toBeGreaterThan(2100);
    expect(codeEst).toBeLessThan(2800);

    const chinese = '这是一个用于验证中文字符分词估算准确度的测试句子，不应该按三字节三倍计算。'.repeat(30); // 1110 codepoints, 3330 UTF-8 bytes
    const chineseEst = estimateStringTokens(chinese);
    expect(chineseEst).toBeGreaterThan(1200);
    expect(chineseEst).toBeLessThan(1800);
  });

  it('estimates full request with instructions, tool schemas, and items cleanly without massive inflation', async () => {
    const tools: ToolSpec[] = Array.from({ length: 6 }, (_, i) => ({
      canonicalName: `tool_${i}`,
      wireName: `tool_${i}`,
      version: '1',
      description: 'Inspect workspace files or execute a read-only diagnostic command cleanly.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          query: { type: 'string', minLength: 1, maxLength: 256 },
        },
        required: ['path'],
      },
    }));

    const largeBody = 'function verify(x: number) { return x * 2; }\n'.repeat(400); // ~18 KB
    const result = await responsesTokenCounter.estimate({
      model,
      messages: [],
      tools,
      responses: {
        version: 1,
        binding: {} as never,
        epochId: 'e1',
        decision: { kind: 'new' },
        instructions: 'Follow the runtime protocol and verify changes empirically. '.repeat(20),
        fullInput: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: largeBody }] }],
        fullInputDigest: 'd1',
        configurationDigest: 'c1',
        replaySources: [],
        transport: { kind: 'local_replay' },
      },
    });

    // ~20 KB total text (~5k-6k real BPE tokens) should stay ~6.5k-8.5k, nowhere near 22k+
    expect(result.accuracy).toBe('conservative_estimate');
    expect(result.inputTokens).toBeGreaterThan(5500);
    expect(result.inputTokens).toBeLessThan(9500);
  });

  it('preserves replay delta path and encrypted reasoning guard', async () => {
    const replayed = await responsesTokenCounter.estimate({
      model,
      messages: [],
      tools: [],
      replay: {
        inputCount: 2,
        outputStart: 1,
        usage: { inputTokens: 1000, outputTokens: 200, accuracy: 'reported' },
      },
      responses: {
        version: 1,
        binding: {} as never,
        epochId: 'e1',
        decision: { kind: 'append', previousResponseEventId: 'ev-1' as never },
        fullInput: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next question' }] },
        ],
        fullInputDigest: 'd1',
        configurationDigest: 'c1',
        replaySources: [],
        transport: { kind: 'local_replay' },
      },
    });
    expect(replayed.inputTokens).toBeGreaterThan(1300);
    expect(replayed.inputTokens).toBeLessThan(1600);

    await expect(
      responsesTokenCounter.estimate({
        model,
        messages: [],
        tools: [],
        responses: {
          version: 1,
          binding: {} as never,
          epochId: 'e1',
          decision: { kind: 'new' },
          fullInput: [{ type: 'reasoning', encrypted_content: 'opaque-blob' }],
          fullInputDigest: 'd1',
          configurationDigest: 'c1',
          replaySources: [],
          transport: { kind: 'local_replay' },
        },
      }),
    ).rejects.toMatchObject({ code: 'UNESTIMABLE_CONTINUATION' });
  });

  it('reserves vision tokens independently of image encoding size', async () => {
    const estimate = (encoded: string) =>
      responsesTokenCounter.estimate({
        model,
        messages: [],
        tools: [],
        responses: {
          version: 1,
          binding: {} as never,
          epochId: 'image-epoch',
          decision: { kind: 'new' },
          fullInput: [
            {
              type: 'function_call_output',
              call_id: 'view',
              output: [
                { type: 'input_text', text: 'Image 1 from view_image' },
                { type: 'input_image', image_url: `data:image/png;base64,${encoded}` },
              ],
            },
          ],
          fullInputDigest: 'd1',
          configurationDigest: 'c1',
          replaySources: [],
          transport: { kind: 'local_replay' },
        },
      });
    const short = await estimate('YQ==');
    expect(short.inputTokens).toBeGreaterThan(4000);
    expect(await estimate('A'.repeat(1_000_000))).toEqual(short);
  });
});
