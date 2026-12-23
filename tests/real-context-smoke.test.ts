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
