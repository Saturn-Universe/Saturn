import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { type RunId } from '@saturn-universe/core';
import { withSqliteWriteLock } from '@saturn-universe/protocol';
import { Context } from '@deepseek-ai/cordis';
import { digest } from '@saturn-universe/model';
import { createModelResponsesPlugin } from './cordis/model-responses-plugin.js';
import { providerSnapshots } from './provider-snapshots.js';

it('reconciles complete revisions under the writer lock, retires on the last release and respects workspace precedence', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'saturn-catalog-'));
  const root = path.join(home, 'test-root');
  vi.stubEnv('SATURN_HOME', home);
  try {
    await mkdir(path.join(root, '.saturn'), { recursive: true });
    const config = path.join(home, 'config.toml');
    const local = path.join(root, '.saturn', 'config.toml');
    const env = path.join(home, 'credentials.env');
    const catalog = (model: string) => `version = 1
default_profile = "docs/${model}"
[providers.docs]
base_url = "http://127.0.0.1:9099/v1"
credential_ref = "env:SATURN_DOCS_FIXTURE"
models = ["${model}"]
`;
    await writeFile(config, catalog('a'));
    await writeFile(env, 'SATURN_DOCS_FIXTURE=first');
    const secrets: string[] = [];
    const service = await providerSnapshots(root, {}, secrets);
    const first = service.current;
    const a = 'a' as RunId,
      b = 'b' as RunId;
    for (const id of [a, b]) service.pin(id, { ...first.defaultModel!, providerSnapshot: first.id });
    const reload = () =>
      service.refresh(async () => {
        throw new Error('Unexpected cancellation');
      });
    let pending: Promise<void> | undefined;
    await withSqliteWriteLock(
      path.join(home, '.config-write.lock'),
      () => new Error('Busy'),
      async () => {
        await writeFile(env, 'SATURN_DOCS_FIXTURE=second');
        pending = reload();
        await writeFile(config, catalog('b'));
        expect(service.current).toBe(first);
      },
    );
    await pending;
    expect(service.current.defaultModel?.modelId).toBe('b');
    expect(service.current.credentials.get('env:SATURN_DOCS_FIXTURE')).toBe('second');
    expect(service.status.generation).toBe(2);
    service.release(a);
    expect(first.credentials.size).toBe(1);
    service.release(b);
    expect(first.credentials.size).toBe(0);
    expect(secrets).toEqual(['second']);
    expect(() => service.snapshot(first.id)).toThrow('original Provider revision');
    await writeFile(local, catalog('override'));
    await reload();
    expect(service.current.defaultModel?.modelId).toBe('override');
    await writeFile(config, catalog('c'));
    await reload();
    expect(service.status.generation).toBe(3);
    await writeFile(config, 'broken');
    await reload();
    expect(service.status).toEqual({ generation: 3, state: 'failed' });
    expect(service.current.defaultModel?.modelId).toBe('override');
    await writeFile(config, catalog('c'));
    await reload();
    expect(service.status).toEqual({ generation: 3, state: 'applied' });
    const old = service.current;
    const frozen = { ...old.defaultModel!, providerSnapshot: old.id };
    service.pin(a, frozen);
    await writeFile(local, catalog('newer'));
    await reload();
    expect(old.credentials.size).toBe(1);
    await writeFile(local, catalog('override'));
    await reload();
    expect(service.current.id).toBe(old.id);
    expect(old.credentials.size).toBe(0);
    expect(service.snapshot(old.id).credentials.get('env:SATURN_DOCS_FIXTURE')).toBe('second');
    service.release(a);
    service.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it('pins secondary credentials across rotation and drops them from redaction only after release', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'saturn-pool-'));
  const root = path.join(home, 'workspace');
  vi.stubEnv('SATURN_HOME', home);
  try {
    await mkdir(root);
    await writeFile(
      path.join(home, 'config.toml'),
      `version=1
default_profile="docs/fixture"
[providers.docs]
base_url="https://example.invalid/v1"
credential_refs=["env:SATURN_POOL_MISSING","env:SATURN_POOL_SECOND","env:SATURN_POOL_THIRD"]
models=["fixture"]
`,
    );
    const env = path.join(home, 'credentials.env');
    await writeFile(env, 'SATURN_POOL_SECOND=key-two\nSATURN_POOL_THIRD=key-three');
    const secrets: string[] = [];
    const service = await providerSnapshots(root, {}, secrets);
    const first = service.current;
    const id = 'run' as RunId;
    service.pin(id, { ...first.defaultModel!, providerSnapshot: first.id });
    expect(secrets).toEqual(['key-two', 'key-three']);
    const context = new Context();
    try {
      await context
        .plugin(
          createModelResponsesPlugin({
            snapshots: service,
            catalog: first.catalog,
            entryProfile: undefined,
            profile: undefined,
            taskProfile: undefined,
            credential: () => undefined,
            hash: digest,
          }),
        )
        .await();
      const summary = context.saturnModel.statusSummary();
      expect(summary.profiles?.[0]).toMatchObject({
        ready: true,
        pool: {
          active: 2,
          total: 3,
          members: [{ available: false }, { available: true }, { available: true }],
        },
      });
      expect(JSON.stringify(summary)).not.toMatch(/key-two|key-three|SATURN_POOL_/);
      const { model, resolvedModel } = context.saturnModel.selectRunModel({});
      expect(model.providerSnapshot).toBe(first.id);
      expect(resolvedModel.binding.credentialScopeRef).toMatch(/^pool:/);
      first.disabled.add('docs');
      expect(() => context.saturnModel.providers.resolve(model)).toThrow('deactivated');
      first.disabled.delete('docs');
    } finally {
      await context.fiber.dispose();
    }

    await writeFile(env, 'SATURN_POOL_SECOND=rotated-key-two\nSATURN_POOL_THIRD=key-three');
    await service.refresh(async () => {
      throw new Error('Unexpected cancellation');
    });
    expect(service.current.id).not.toBe(first.id);
    expect(service.credential('snapshot:' + first.id + ':env:SATURN_POOL_SECOND')).toBe('key-two');
    expect(secrets).toContain('rotated-key-two');
    service.release(id);
    expect(secrets).not.toContain('key-two');
    expect(secrets).toContain('key-three');
    expect(() => service.snapshot(first.id)).toThrow('original Provider revision');
    const current = service.current.id;
    service.close();
    const restarted = await providerSnapshots(root, {}, []);
    expect(restarted.current.id).toBe(current);
    restarted.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it('isolates workspace key overrides, pool routing state and provider shadowing', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'saturn-pool-roots-'));
  const rootA = path.join(home, 'a'),
    rootB = path.join(home, 'b');
  vi.stubEnv('SATURN_HOME', home);
  try {
    await writeFile(
      path.join(home, 'config.toml'),
      `version=1
default_profile="pool/shared"
[providers.first]
base_url="https://a.example/v1"
credential_ref="env:SATURN_POOL_A"
models=["demo"]
[providers.second]
base_url="https://b.example/v1"
credential_ref="env:SATURN_POOL_B"
models=["demo"]
[model_pools.shared]
members=[{profile="first/demo"},{profile="second/demo"}]
`,
    );
    await writeFile(path.join(home, 'credentials.env'), 'SATURN_POOL_A=from-user\nSATURN_POOL_B=from-user-b');
    await mkdir(path.join(rootA, '.saturn'), { recursive: true });
    await mkdir(rootB);
    await writeFile(path.join(rootA, '.env'), 'SATURN_POOL_A=from-a');
    const a = await providerSnapshots(rootA, {}, []),
      b = await providerSnapshots(rootB, {}, []);
    expect(a.current.credentials.get('env:SATURN_POOL_A')).toBe('from-a');
    expect(b.current.credentials.get('env:SATURN_POOL_A')).toBe('from-user');
    expect(() => b.snapshot(a.current.id)).toThrow('original Provider revision');
    await writeFile(
      path.join(rootA, '.saturn', 'config.toml'),
      `version=1
default_profile="first/demo"
[providers.first]
base_url="https://local.example/v1"
credential_ref="env:SATURN_POOL_LOCAL"
models=["demo"]
`,
    );
    await a.refresh(async () => {
      throw new Error('Unexpected cancellation');
    });
    expect(a.current.catalog?.profiles.map((p) => p.name)).toEqual(['first/demo', 'second/demo']);
    expect(a.current.credentials.has('env:SATURN_POOL_A')).toBe(false);
    expect(b.current.defaultModel?.providerId).toBe('pool');
    a.close();
    b.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
