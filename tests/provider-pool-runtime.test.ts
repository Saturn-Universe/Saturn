import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Sqlite } from '../packages/storage/src/driver.js';
import type { CommandId } from '@saturn-universe/core';
import { createModelGateway, ProviderRegistry } from '@saturn-universe/model';
import { resolveCredentialMap } from '@saturn-universe/protocol';
import {
  catalogRegistrations,
  parseProviderCatalog,
  profileModel,
  selectProfile,
} from '../apps/runtime-host/src/provider-catalog.js';
import { loadProviderConfiguration } from '../apps/runtime-host/src/host-configuration.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { config } from './fixtures/event-fixtures.js';

const response = () =>
  Response.json({
    id: 'fixture',
    object: 'chat.completion',
    created: 1,
    model: 'backup',
    choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
  });
const throttled = () =>
  Response.json(
    { error: { code: 'rate_limit_exceeded' } },
    { status: 429, headers: { 'retry-after': '40' } },
  );

async function fixture(
  backup: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>,
  route = { url: 'https://backup.example/v1', model: 'backup', key: 'secondary-fixture' },
) {
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'pool/fast',
    providers: {
      primary: {
        base_url: 'https://primary.example/v1',
        protocol: 'openai-chat',
        models: ['one'],
        credential_ref: 'env:TEST_PRIMARY',
      },
      backup: {
        base_url: route.url,
        protocol: 'openai-chat',
        models: [route.model],
        credential_ref: 'env:TEST_BACKUP',
      },
    },
    model_pools: {
      fast: {
        strategy: 'priority',
        members: [{ profile: 'primary/one' }, { profile: 'backup/' + route.model }],
      },
    },
  });
  const registry = new ProviderRegistry();
  for (const p of catalogRegistrations(catalog)) registry.register(p);
  const model = profileModel(selectProfile(catalog, {}));
  let posts = 0;
  const gateway = createModelGateway(
    registry,
    {
      async resolve(ref) {
        return ref === 'env:TEST_PRIMARY' ? 'primary-fixture' : route.key;
      },
    },
    async (input, init) => {
      posts++;
      if (String(input).startsWith('https://primary.example/')) return throttled();
      if (
        !String(input).startsWith(route.url + '/') ||
        new Headers(init?.headers).get('authorization') !== 'Bearer ' + route.key
      )
        throw new Error('Incorrect member');
      return backup(input, init);
    },
  );
  const f = await runtimeHarness({
    config: { ...config, model },
    providerGateway: gateway,
    desiredOutputTokens: 4096,
    prompt: 'Reply with OK only. Do not call tools.',
  });
  return { f, posts: () => posts };
}

it('waits for the earliest pool member even when its cooldown exceeds the ordinary retry cap', async () => {
  let calls = 0;
  const f = await runtimeHarness({
    gateway: (g) => ({
      ...g,
      async execute(request, opts) {
        calls++;
        if (calls <= 2)
          throw Object.assign(new Error('limited'), {
            error: {
              code: 'rate_limit',
              message: 'limited',
              retryable: true,
              outcomeUnknown: false,
              retryAfterMs: 90000,
              pool: {
                member: calls,
                alternateAvailable: calls === 1,
                partialOutput: false,
                ...(calls === 2 ? { retryAtMs: Date.parse('2026-11-10T06:00:40Z') } : {}),
              },
            },
          });
        return g.execute(request, opts);
      },
    }),
  });
  try {
    const start = Date.parse(f.clock.now());
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    expect(Date.parse(f.clock.now()) - start).toBe(40000);
    expect(calls).toBe(3);
    await f.reopen();
    const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
    expect(attempts[1]).toMatchObject({ retryAt: '2026-11-10T06:00:40.000Z' });
  } finally {
    await f.close();
  }
});

it('fails over without sleeping, commits one assistant answer and replays the same members', async () => {
  const { f, posts } = await fixture(async () => response());
  try {
    const start = f.clock.now();
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    expect(f.clock.now()).toBe(start);
    const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
    expect(attempts).toMatchObject([
      { status: 'failed', error: { pool: { member: 1, alternateAvailable: true } } },
      { status: 'responded', response: { poolMember: 2 } },
    ]);
    await f.reopen();
    expect(await f.store.stateReader.modelAttempts(f.task.turnId)).toEqual(attempts);
    const db = new Sqlite(path.join(f.root, 'runtime.sqlite'), { readonly: true });
    try {
      expect(
        db
          .prepare(
            'SELECT purpose,dispatched,pool_member,error_code,queue_ms FROM model_attempt_timings ORDER BY position',
          )
          .all(),
      ).toEqual([
        {
          purpose: 'main',
          dispatched: 1,
          pool_member: 1,
          error_code: 'rate_limit',
          queue_ms: expect.any(Number),
        },
        { purpose: 'main', dispatched: 1, pool_member: 2, error_code: null, queue_ms: expect.any(Number) },
      ]);
    } finally {
      db.close();
    }
    expect(
      (await f.store.surfaceReader.read((await f.input()).agentSessionId)).items.map((x) => x.message.role),
    ).toEqual(['user', 'assistant']);
    expect(posts()).toBe(2);
  } finally {
    await f.close();
  }
});

it('pauses a main turn after an interrupted pool stream, then resumes across restart without duplicating the answer', async () => {
  let first = true;
  const f = await runtimeHarness({
    gateway: (g) => ({
      ...g,
      async execute(request, opts) {
        if (first) {
          first = false;
          throw Object.assign(new Error('interrupted'), {
            error: {
              code: 'transport',
              message: 'interrupted',
              retryable: true,
              outcomeUnknown: true,
              pool: { member: 1, alternateAvailable: false, partialOutput: true },
            },
          });
        }
        return g.execute(request, opts);
      },
    }),
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('paused');
    expect(f.fixture.requests).toHaveLength(0);
    await f.reopen();
    await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    expect(f.fixture.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.skipIf(
  process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE !== '1' || process.env.SATURN_REAL_POOL_SMOKE !== '1',
)(
  'recovers from a synthetic primary 429 through one real Chat completion',
  async () => {
    const root = process.cwd();
    const env = { ...process.env, SATURN_HOME: process.env.SATURN_REAL_PROVIDER_HOME! };
    const { catalog } = await loadProviderConfiguration(root, undefined, env);
    const p = selectProfile(catalog!, {});
    if (p.protocol !== 'openai-chat' || p.pool) throw new Error('Requires one configured Chat profile');
    const { values } = await resolveCredentialMap(root, env);
    const key = values.get(p.credentialRef.slice(4));
    if (!key) throw new Error('Missing credential');
    const { f, posts } = await fixture((input, init) => fetch(input, init), {
      url: p.baseURL,
      model: p.modelId,
      key,
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
      expect(posts()).toBe(2);
      expect((await f.store.stateReader.modelAttempts(f.task.turnId)).at(-1)?.status).toBe('responded');
    } finally {
      await f.close();
    }
  },
  60000,
);
