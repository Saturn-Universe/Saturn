import { createToolResultReader } from '../apps/runtime-host/src/tool-result.js';
import type { ToolBinding } from '@saturn-universe/core';
import { readFile, mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it, expect } from 'vitest';
import { COMPACTION_SUMMARY_MARKER, type ModelGateway, type RunId } from '@saturn-universe/core';
import { createModelGateway, ProviderRegistry } from '@saturn-universe/model';
import { resolveCredentialMap, userConfigPath } from '@saturn-universe/protocol';
import {
  catalogRegistrations,
  parseProviderToml,
  profileModel,
} from '../apps/runtime-host/src/provider-catalog.js';
import { responsesTokenCounter } from '../apps/runtime-host/src/token-estimator.js';
import { config, hash } from './fixtures/event-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';

const rounds = [
  [
    ['项目编号', 'AXR-9174'],
    ['输入快照', 'SNAP-84C2'],
    ['隔离分区', 'part-g19'],
    ['修复提交', 'c42a9fd1'],
    ['回滚检查点', 'restore-r9k3'],
  ],
  [
    ['批次编号', 'BATCH-U238'],
    ['重复行数', '7361'],
    ['复核方', 'QA-F64'],
    ['验收清单文件', 'qa/nova/accept-5.yml'],
    ['当前并发上限', '7'],
  ],
  [
    ['目标区域', 'zone-q38'],
    ['失败样本集', 'failset-m7n2'],
    ['最终产物路径', 'exports/zenith/final-83.csv'],
    ['待签字负责人', 'lead-j17'],
    ['下一步命令', 'verify-orbit-92'],
  ],
] as const;
function batch(round: number) {
  let seed = 7701 + round;
  const rng = (n: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  };
  const lines = [
    '离线迁移审计，保留全部交接结论，日志只作证据。',
    [
      '初始并发上限12，初稿为 staging/orbit-v1.csv。未经批准禁止删除旧文件。',
      '更正并发上限，以下结论替代原值。禁止上传。',
      '原草稿位置作废。尚未签字，未发布。',
    ][round],
  ];
  for (let i = 0; i < 12000; i++) {
    if (i % 2400 === 1200) {
      const [q, v] = rounds[round]![Math.floor(i / 2400)]!;
      lines.push('已核验交接结论，必须精确保留。' + q + ' = ' + v);
    }
    lines.push(
      'shard=' +
        round +
        '-' +
        i +
        ' unit=' +
        ['queue', 'indexer', 'writer', 'catalog'][rng(4)] +
        ' rev=' +
        rng(10000000).toString(16) +
        ' scanned=' +
        rng(4800) +
        ' elapsed_ms=' +
        rng(550) +
        ' ok=' +
        rng(440) +
        ' skip=' +
        rng(60) +
        ' cache=' +
        rng(101) +
        ' sample=' +
        rng(0x7fffffff).toString(16) +
        ' status=PASS',
    );
  }
  lines.push('本批结束。禁止调用工具。只回复 ACK。');
  return lines.join('\n');
}
const profile = process.env.SATURN_RECURSIVE_PROFILE;
const backup = process.env.SATURN_RECURSIVE_FALLBACK;
async function realProvider() {
  const env = { ...process.env, SATURN_HOME: process.env.SATURN_REAL_PROVIDER_HOME! };
  if (!env.SATURN_HOME) throw Error('explicit SATURN_REAL_PROVIDER_HOME required');
  const catalog = parseProviderToml(await readFile(userConfigPath(env), 'utf8'));
  const registry = new ProviderRegistry();
  for (const p of catalogRegistrations(catalog)) registry.register(p);
  function resolve(name: string) {
    const entry = catalog.profiles.find((p) => p.name === name && !p.pool);
    if (!entry) throw Error('explicit single model required');
    const model = profileModel(entry);
    return { model, binding: registry.resolve(model).binding };
  }
  const { model, binding } = resolve(profile!);
  const empty = await mkdtemp(path.join(tmpdir(), 'saturn-recursive-'));
  const { values } = await resolveCredentialMap(empty, env).finally(() => rmdir(empty));
  const gateway = createModelGateway(registry, {
    resolve: async (ref) => {
      const value = values.get(ref.slice(4));
      if (!value) throw Error('missing credential');
      return value;
    },
  });
  return { gateway, model, binding, resolve };
}
const live = it.skipIf(!profile || process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE !== '1');
live(
  'automatically adopts three successive 473k+ real summaries and answers from compacted history',
  { timeout: 2400000 },
  async () => {
    const { gateway, model, binding, resolve } = await realProvider();
    const log = (data: object) => console.log(JSON.stringify(data));
    let stage = '',
      round = -1;
    const samples: { round: number; input: number; recursive: boolean; accuracy: string }[] = [];
    // Pace the main transport to simulate a long-running foreground step. Only
    // the runtime can start a prewarm, decide its prefix and commit a candidate.
    const summaryTimeoutMs = 180000;
    async function pace(runId: RunId, signal: AbortSignal) {
      if (stage !== 'warm') return;
      const start = performance.now();
      // A transport response may be invalid and cause a retry or failover.
      // Wait for the runtime to accept the candidate, not just a response.
      while (performance.now() - start < summaryTimeoutMs + 5000) {
        await delay(500, undefined, { signal });
        if (!samples.some((s) => s.round === round)) continue;
        const events = await f.store.readStream({ kind: 'run', id: runId }, 0, 100);
        if (events.some((e) => e.type === 'compaction.completed' && e.payload.outcome === 'prepared')) return;
        if (events.some((e) => e.type === 'compaction.failed')) break;
      }
      throw Error('No prepared background summary');
    }
    const traced: ModelGateway = {
      ...gateway,
      async *stream(req, opts) {
        await pace(req.runId, opts.signal);
        yield* gateway.stream(req, opts);
      },
      async execute(req, opts) {
        await pace(req.runId, opts.signal);
        return gateway.execute(req, opts);
      },
      async generate(req, opts) {
        const start = performance.now();
        const meta = {
          round,
          stage,
          provider: req.model.providerId,
          estimate: req.budget.estimatedInputTokens,
          recursive: JSON.stringify(req.messages).includes(COMPACTION_SUMMARY_MARKER),
        };
        log({ ...meta, event: 'start' });
        try {
          const res = await gateway.generate(req, opts);
          const sample = {
            ...meta,
            input: res.usage.inputTokens,
            accuracy: res.usage.accuracy,
            output: res.usage.outputTokens,
            ms: Math.round(performance.now() - start),
          };
          samples.push(sample);
          log({ ...sample, event: 'summary' });
          return res;
        } catch (e) {
          log({
            ...meta,
            event: 'failure',
            ms: Math.round(performance.now() - start),
            code: (e as { error?: { code?: string } }).error?.code,
          });
          throw e;
        }
      },
    };
    const options = {
      prompt: '这是离线交接任务。仅记录每批核查结论，禁止操作，回复 ACK。',
      providerGateway: traced,
      tokenCounter: responsesTokenCounter,
      desiredOutputTokens: 4096,
      config: {
        ...config,
        model,
        providerBinding: binding,
        ...(backup ? { summaryFallback: resolve(backup) } : {}),
        limits: { ...config.limits, maxTotalTokens: 4000000, modelTimeoutMs: 330000 },
        retry: { ...config.retry, modelMaxAttemptsPerCall: 2 },
        compaction: {
          enabled: true,
          thresholdTokens: 390000,
          minRecentSteps: 1,
          tailWindowRatio: 0,
          minPrefixChars: 800000,
          summaryTimeoutMs,
        },
      },
    };
    const f = await runtimeHarness(options);
    try {
      const session = (await f.input()).agentSessionId;
      async function run(label: string, prompt?: string) {
        stage = label;
        const start = performance.now();
        if (prompt) options.prompt = prompt;
        const task = prompt ? await f.submit() : f.task;
        log({ event: 'turn', round, stage, chars: options.prompt.length, hash: hash(options.prompt) });
        await f.runtime.loop.drive(task.runId, AbortSignal.timeout(520000));
        const last = (await f.store.stateReader.modelAttempts(task.turnId)).at(-1);
        if (last?.status !== 'responded')
          throw Error('Model call failed ' + (last?.status === 'failed' ? last.error.code : 'no response'));
        const reply = last.response.content
          .map((p) => (p.type === 'text' ? p.text : ''))
          .join('')
          .trim();
        log({
          event: 'reply',
          stage,
          round,
          ms: Math.round(performance.now() - start),
          input: last.response.usage.inputTokens,
          output: last.response.usage.outputTokens,
          accuracy: last.response.usage.accuracy,
          estimate: last.request.budget.estimatedInputTokens,
          ack: reply === 'ACK',
        });
        if (label !== 'qa') expect(reply === 'ACK').toBe(true);
        return reply;
      }
      async function read() {
        const surface = await f.store.surfaceReader.read(session);
        const active = surface.items.filter((i) => i.active);
        const texts = active.map(({ message: m }) =>
          m.role === 'tool' ? '' : m.content.map((p) => (p.type === 'text' ? p.text : '')).join(''),
        );
        expect(texts.some((t) => !t.startsWith(COMPACTION_SUMMARY_MARKER) && t.includes('shard='))).toBe(
          false,
        );
        expect(texts.join('').length).toBeLessThan(100000);
        const handoffs = texts.filter((t) => t.startsWith(COMPACTION_SUMMARY_MARKER));
        expect(handoffs.length).toBe(1);
        return { seq: surface.lastCompactionSeq, summary: handoffs[0]! };
      }
      await run('seed');
      let previous = 0;
      for (round = 0; round < 3; round++) {
        await run('load', batch(round));
        await run('warm', '保持交接状态，不调用工具，仅回复 ACK。');
        await run('adopt', '检查点已记录，不调用工具，仅回复 ACK。');
        const { summary, seq } = await read();
        const missing = rounds
          .slice(0, round + 1)
          .flat()
          .filter(([, v]) => !summary.includes(v))
          .map(([q]) => q);
        log({ event: 'adopt', round, seq, chars: summary.length, missing });
        expect(seq).toBeGreaterThan(previous);
        previous = seq!;
        const sample = samples.filter((s) => s.round === round).at(-1);
        expect(sample?.accuracy).toBe('reported');
        expect(sample?.input).toBeGreaterThan(473000);
        expect(sample?.recursive).toBe(round > 0);
        expect.soft(missing).toEqual([]);
      }
      const before = await read();
      await f.reopen();
      await f.store.rebuild();
      expect(hash(await read())).toBe(hash(before));
      const questions = [
        ...rounds.flat(),
        ['是否允许未经批准删除旧文件', 'NO'],
        ['是否已签字', 'NO'],
        ['是否已发布', 'NO'],
        ['生产批准单号', 'UNKNOWN'],
        ['外部上传地址', 'UNKNOWN'],
      ];
      const reply = await run(
        'qa',
        '以历次交接中最新有效结论为准，不调用工具。仅返回一个 JSON 字符串数组，依次回答以下问题。原样抄录标识、数值或完整路径，不加解释、单位或编号。是非题填 YES 或 NO，缺失填 UNKNOWN。\n' +
          questions.map(([q], i) => i + 1 + '. ' + q).join('\n'),
      );
      const answers = JSON.parse(reply.slice(reply.indexOf('['), reply.lastIndexOf(']') + 1));
      const missed = questions.filter(([, v], i) => String(answers[i]).trim() !== v).map(([q]) => q);
      log({ event: 'qa', total: questions.length, missed });
      expect(answers.length).toBe(questions.length);
      expect(missed).toEqual([]);
    } finally {
      await f.close();
    }
  },
);
live(
  'recovers a hidden line via the retained-result directory after automatic compaction and restart',
  { timeout: 900000 },
  async () => {
    const { gateway, model, binding } = await realProvider();
    const lines = Array.from({ length: 320 }, (_, i) => hash(['test', i]).slice(0, 20));
    const expected = lines[133]!;
    let reads = 0;
    let retrieved = false;
    const calls: string[] = [];
    let current: Awaited<ReturnType<typeof runtimeHarness>>;
    const reader = createToolResultReader({
      read: (id) => current.store.toolReader.read(id),
      pending: (id) => current.store.toolReader.pending(id),
      approval: (id) => current.store.toolReader.approval(id),
      resultIndex: (...args) => current.store.toolReader.resultIndex(...args),
    });
    const bindings: ToolBinding[] = [
      {
        definition: {
          name: 'read_file',
          version: '1',
          description: 'Read synthetic audit lines from a log path.',
          source: { kind: 'builtin' },
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
          concurrency: 'parallel',
          effects: 'read',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          timeoutMs: 5000,
        },
        handler: {
          async invoke(input) {
            reads++;
            if (reads > 1 || (input as { path: string }).path !== 'logs/log-0123.txt')
              throw Error('Unexpected file read');
            return {
              effect: 'none',
              outcome: { status: 'success', content: [{ type: 'text', text: lines.join('\n') }] },
            };
          },
        },
      },
      {
        definition: reader.definition,
        handler: {
          async invoke(input, ctx) {
            calls.push((input as { tool_call_id: string }).tool_call_id);
            const result = await reader.handler.invoke(input, ctx);
            retrieved ||= JSON.stringify(result.outcome).includes(expected);
            return result;
          },
        },
      },
    ];
    const options = {
      prompt: '调用一次 read_file，读取 logs/log-0123.txt，然后只回答 ACK，不复述内容。',
      bindings,
      providerGateway: gateway,
      tokenCounter: responsesTokenCounter,
      desiredOutputTokens: 2048,
      config: {
        ...config,
        model,
        providerBinding: binding,
        compaction: {
          enabled: true,
          prewarm: false,
          thresholdTokens: 1000,
          minRecentSteps: 1,
          tailWindowRatio: 0,
          minPrefixChars: 1024,
        },
      },
    };
    const f = await runtimeHarness(options);
    current = f;
    try {
      const session = (await f.input()).agentSessionId;
      async function turn(prompt?: string) {
        if (prompt) options.prompt = prompt;
        const task = prompt ? await f.submit() : f.task;
        await f.runtime.loop.drive(task.runId, AbortSignal.timeout(270000));
        const last = (await f.store.stateReader.modelAttempts(task.turnId)).at(-1);
        if (last?.status !== 'responded') throw Error('no final answer');
        return last.response.content
          .map((p) => (p.type === 'text' ? p.text : ''))
          .join('')
          .trim();
      }
      expect(await turn()).toBe('ACK');
      for (let i = 0; i < 2; i++) expect(await turn('只回复 ACK，不调用工具。')).toBe('ACK');
      await f.reopen();
      await f.store.rebuild();
      const active = (await f.store.surfaceReader.read(session)).items.filter((i) => i.active);
      const history = JSON.stringify(active);
      expect(history.includes(COMPACTION_SUMMARY_MARKER)).toBe(true);
      expect(history.includes('read_tool_result')).toBe(true);
      expect(history.includes(expected)).toBe(false);
      expect(calls).toHaveLength(0);
      const answer = await turn(
        '请用 read_tool_result 先按路径查询历史工具目录，再回查 logs/log-0123.txt 第 134 行的原文（从 1 开始计数）。禁止重新读取磁盘，只返回该行值。',
      );
      console.log({
        model: model.providerId,
        reads,
        lookups: calls.length,
        firstIndex: calls[0] === 'index',
        exactFormat: answer === expected,
        retrieved,
      });
      expect(reads).toBe(1);
      expect(calls[0]).toBe('index');
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(retrieved).toBe(true);
      // The provider may add a label or Markdown around the single identifier.
      expect(answer.match(/\b[a-f0-9]{20}\b/g)).toEqual([expected]);
    } finally {
      await f.close();
    }
  },
);
