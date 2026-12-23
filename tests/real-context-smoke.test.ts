import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  groupSurfaceUnits,
  type SurfaceItem,
  type RunId,
  type TurnId,
  type ModelGateway,
} from '@saturn-universe/core';
import { createModelGateway, ProviderRegistry } from '@saturn-universe/model';
import { resolveCredentialMap, userConfigPath } from '@saturn-universe/protocol';
import { generateCompactionSummary } from '@saturn-universe/runtime';
import { BackgroundCompaction } from '../packages/runtime/src/background-compaction.js';
import {
  catalogRegistrations,
  parseProviderToml,
  profileModel,
} from '../apps/runtime-host/src/provider-catalog.js';
import { config, hash } from './fixtures/event-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';

// Use explicitly selected profiles only. No project files or user conversation data enter the prompt.
it.skipIf(
  process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE !== '1' || !process.env.SATURN_CONTEXT_SMOKE_PROFILES,
)(
  'compresses two synthetic sources and answers a follow-up through a real gateway',
  { timeout: 480000 },
  async () => {
    const env = { ...process.env, SATURN_HOME: process.env.SATURN_REAL_PROVIDER_HOME! };
    if (!env.SATURN_HOME) throw Error('Set SATURN_REAL_PROVIDER_HOME explicitly');
    const catalog = parseProviderToml(await readFile(userConfigPath(env), 'utf8'));
    const empty = await mkdtemp(path.join(tmpdir(), 'saturn-smoke-'));
    const { values } = await resolveCredentialMap(empty, env).finally(() => rmdir(empty));
    const registry = new ProviderRegistry();
    for (const p of catalogRegistrations(catalog)) registry.register(p);
    for (const name of process.env.SATURN_CONTEXT_SMOKE_PROFILES!.split(',')) {
      const p = catalog.profiles.find((p) => p.name === name);
      if (!p || p.pool) throw Error('Choose a configured single profile');
      const model = profileModel(p);
      const gateway = createModelGateway(registry, {
        resolve: async (ref) => {
          const value = values.get(ref.slice(4));
          if (!value) throw Error('Missing configured key');
          return value;
        },
      });
      const messages = [
        'The project identifier is ORBIT-742. Preserve this exact identifier. Draft location old/report.txt.',
        'I checked the intermediate draft. ' +
          Array.from({ length: 420 }, (_, i) => 'Build step ' + i + ' passed.').join(' '),
        'Correction: the final path must be latest/final.csv. Leave the old copy untouched. Review is still pending. Preserve the literal path and identifier.',
        'Recorded latest/final.csv as the destination. Review is pending. ' +
          Array.from({ length: 360 }, (_, i) => 'Verified record ' + i + '.').join(' '),
      ];
      const items = messages.map((text, i) => ({
        active: true,
        sourceEventId: 'source-' + i,
        orderSeq: i + 1,
        orderPart: 0,
        message: {
          agentSessionId: 'a',
          id: 'm' + i,
          turnId: i < 2 ? 't1' : 't2',
          runId: 'synthetic',
          content: [{ type: 'text', text }],
          ...(i % 2 ? { role: 'assistant', toolCalls: [] } : { role: 'user' }),
        },
      })) as unknown as SurfaceItem[];
      const attempts: { elapsed: number; input?: number; output?: number; code?: string }[] = [];
      const traced: ModelGateway = {
        ...gateway,
        generate: async (req, opts) => {
          const t = performance.now();
          try {
            const res = await gateway.generate(req, opts);
            attempts.push({
              elapsed: Math.round(performance.now() - t),
              input: res.usage.inputTokens,
              output: res.usage.outputTokens,
            });
            return res;
          } catch (e) {
            attempts.push({
              elapsed: Math.round(performance.now() - t),
              code: (e as { error?: { code: string } }).error?.code ?? 'unknown',
            });
            throw e;
          }
        },
      };
      if (process.env.SATURN_CONTEXT_SMOKE_REUSE === '1') {
        await verifyRealReuse(name, traced, model, messages, attempts);
        continue;
      }
      const begin = performance.now();
      const result = await generateCompactionSummary(
        { gateway: traced, hash, id: randomUUID },
        {
          runId: 'synthetic' as RunId,
          turnId: 't3' as TurnId,
          config: { ...config, model },
          units: groupSurfaceUnits(items),
          signal: AbortSignal.timeout(100000),
          options: { summaryTimeoutMs: 90000 },
        },
      );
      const summaryMs = Math.round(performance.now() - begin);
      console.log(JSON.stringify({ name, attempts, summaryMs, reason: result.ok ? 'ok' : result.reason }));
      if (!result.ok) throw Error(result.reason);
      const facts = ['ORBIT-742', 'latest/final.csv'];
      const kept = facts.every((f) => result.summary.includes(f));
      const prompt =
        'Return exactly the project identifier and corrected final path from this historical summary. No tools or explanation.\n' +
        result.summary;
      const f = await runtimeHarness({
        prompt,
        providerGateway: gateway,
        config: {
          ...config,
          model,
          limits: { ...config.limits, maxModelAttempts: 2 },
          retry: { ...config.retry, modelMaxAttemptsPerCall: 1 },
        },
        desiredOutputTokens: 1024,
      });
      try {
        const start = performance.now();
        await f.runtime.loop.drive(f.task.runId, AbortSignal.timeout(90000));
        const rows = await f.store.stateReader.modelAttempts(f.task.turnId);
        const last = rows.at(-1);
        const answer =
          last?.status === 'responded'
            ? last.response.content.map((p) => (p.type === 'text' ? p.text : '')).join('')
            : '';
        const recovered = facts.every((f) => answer.includes(f));
        console.log(
          JSON.stringify({
            name,
            kept,
            recovered,
            summaryChars: result.summary.length,
            historyChars: messages.join('').length,
            answerMs: Math.round(performance.now() - start),
            status: last?.status,
            code: last?.status === 'failed' ? last.error.code : undefined,
          }),
        );
        expect(kept && recovered).toBe(true);
      } finally {
        await f.close();
      }
    }
  },
);

// Force only the pressure trigger. The model, history, compaction commit and
// subsequent context assembly all run through the selected gateway and SQLite.
async function verifyRealReuse(
  name: string,
  gateway: ModelGateway,
  model: ReturnType<typeof profileModel>,
  messages: string[],
  attempts: readonly unknown[],
) {
  const { binding, capabilities } = await gateway.describe(model);
  const options = {
    prompt: messages.join('\n') + '\nRemember these project details. Reply only OK. No tools.',
    providerGateway: gateway,
    config: {
      ...config,
      model,
      providerBinding: binding,
      limits: { ...config.limits, maxModelAttempts: 2 },
      retry: { ...config.retry, modelMaxAttemptsPerCall: 1 },
    },
    desiredOutputTokens: 1024,
  };
  const f = await runtimeHarness(options);
  const worker = new BackgroundCompaction();
  const signal = AbortSignal.timeout(240000);
  try {
    await f.runtime.loop.drive(f.task.runId, signal);
    expect((await f.store.stateReader.run(f.task.runId)).status, 'history run').toBe('completed');
    options.prompt = 'Keep the details on file. Reply only OK. No tools.';
    const second = await f.submit();
    await f.runtime.loop.drive(second.runId, signal);
    expect((await f.store.stateReader.run(second.runId)).status, 'tail run').toBe('completed');
    const { route } = await f.environment.load(second.runId);
    const units = groupSurfaceUnits(
      (await f.store.surfaceReader.read(route.agentSessionId)).items.filter((i) => i.active),
    );
    const tailBudget = units.slice(-2).reduce((n, u) => n + u.estimatedTokens, 1);
    const input = {
      route,
      turnId: second.turnId,
      binding,
      contextWindow: capabilities.contextWindow,
      config: options.config,
      signal,
      options: {
        minRecentSteps: 1,
        tailWindowRatio: tailBudget / capabilities.contextWindow,
        summaryTimeoutMs: 90000,
      },
    };
    let complete!: (reason: string) => void;
    const prepared = new Promise<string>((resolve) => {
      complete = resolve;
    });
    const deps = {
      gateway,
      hash,
      id: randomUUID,
      journal: f.runtime.journal,
      state: f.store.stateReader,
      surface: f.store.surfaceReader,
      prewarmTrace: {
        operationId: () => undefined,
        finish: async (_cancelled: boolean, ready: boolean, reason?: string) =>
          complete(ready ? 'ok' : (reason ?? 'failed')),
      },
    };
    const before = attempts.length;
    const start = performance.now();
    worker.warm(deps, input, 75000, 80000);
    expect(await prepared).toBe('ok');
    const summaryMs = Math.round(performance.now() - start);
    worker.finish(route.agentSessionId, second.turnId, true);
    options.prompt =
      'Return the original project identifier and the corrected final path. No tools or explanation.';
    const third = await f.submit();
    const current = await f.environment.load(third.runId);
    const adoption = performance.now();
    const outcome = await worker.ready(deps, {
      ...input,
      route: current.route,
      turnId: third.turnId,
      signal: AbortSignal.timeout(90000),
    });
    const adoptionMs = Math.round((performance.now() - adoption) * 100) / 100;
    expect(outcome).toMatchObject({ compacted: true, replacedCount: 2 });
    const summaryCalls = attempts.length - before;
    expect(summaryCalls).toBe(1);
    await f.runtime.loop.drive(third.runId, signal);
    const last = (await f.store.stateReader.modelAttempts(third.turnId)).at(-1);
    const answer =
      last?.status === 'responded'
        ? last.response.content.map((p) => (p.type === 'text' ? p.text : '')).join('')
        : '';
    const recovered = ['ORBIT-742', 'latest/final.csv'].every((fact) => answer.includes(fact));
    console.log(JSON.stringify({ name, summaryMs, adoptionMs, summaryCalls, recovered }));
    expect(recovered).toBe(true);
    const saved = await f.store.surfaceReader.read(route.agentSessionId);
    await f.reopen();
    await f.store.rebuild();
    expect((await f.store.surfaceReader.read(route.agentSessionId)).items).toEqual(saved.items);
  } finally {
    worker.close();
    await f.close();
  }
}
