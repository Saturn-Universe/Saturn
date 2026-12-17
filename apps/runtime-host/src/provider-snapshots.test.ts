import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { type RunId } from '@saturn-universe/core';
import { withSqliteWriteLock } from '@saturn-universe/protocol';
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
