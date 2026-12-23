import { expect, it } from 'vitest';
import type { RunConfig, ToolBinding, ToolRegistrationOptions } from '@saturn-universe/core';
import { Registry } from '../src/index.js';

const config = { toolSetVersion: '1' } as RunConfig;

function tool(name: string, version = '1'): ToolBinding {
  return {
    definition: {
      name,
      version,
      description: `Describe ${name}`,
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      outputSchema: { type: 'string' },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 1000,
    },
    handler: {
      async invoke() {
        return { outcome: { status: 'success', content: [], data: 'result' }, effect: 'none' };
      },
    },
  };
}

it('soft-deactivates discovery while preserving frozen specs, the original handler, and validators', async () => {
  const registry = new Registry();
  const { definition, handler } = tool('lookup');
  const stop = registry.register(definition, handler);
  const snapshot = await registry.snapshot(config);
  const specs = await registry.specs(config);

  expect(registry.isActive('lookup', '1')).toBe(true);
  expect(snapshot.definitions).toEqual([definition]);
  expect(specs).toHaveLength(1);
  expect(() => registry.register(definition, handler)).toThrowError(
    expect.objectContaining({ code: 'TOOL_CONFIG' }),
  );
  stop();
  stop();

  expect(registry.isActive('lookup', '1')).toBe(false);
  expect((await registry.snapshot(config)).definitions).toEqual([]);
  expect(await registry.specs(config)).toEqual([]);
  const frozen = { ...config, toolSnapshot: snapshot };
  expect(await registry.snapshot(frozen)).toEqual(snapshot);
  expect(await registry.specs(frozen)).toEqual(specs);
  expect((await registry.resolve('lookup', '1')).handler).toBe(handler);
  expect(registry.validateInput('lookup', '1', { query: 'Saturn' })).toBe(true);
  expect(registry.validateInput('lookup', '1', { query: 1 })).toBe(false);
  expect(registry.describeInvalidInput('lookup', '1', { query: 1 })).toBe('Expected string for query');
  expect(registry.validateOutput('lookup', '1', 'result')).toBe(true);
  expect(registry.validateOutput('lookup', '1', 1)).toBe(false);

  const replacement = tool('lookup');
  expect(() => registry.register(replacement.definition, replacement.handler)).toThrowError(
    expect.objectContaining({ code: 'TOOL_CONFIG' }),
  );
  expect(registry.release('lookup', '1')).toBe(true);
  expect(registry.release('lookup', '1')).toBe(false);
  await expect(registry.resolve('lookup', '1')).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  registry.register(replacement.definition, replacement.handler);
  stop();
  expect(registry.isActive('lookup', '1')).toBe(true);
  expect((await registry.resolve('lookup', '1')).handler).toBe(replacement.handler);
  registry.deactivate('lookup', '1');
  expect(registry.isActive('lookup', '1')).toBe(false);
});

it('serializes explicitly ordered tools identically across registration orders', async () => {
  const entries = [
    { name: 'tail', version: '1', order: { tier: 'tail', priority: -10 } },
    { name: 'shared_a', version: '2', order: { tier: 'shared' } },
    { name: 'variant', version: '1', order: { tier: 'team-variant', priority: -20 } },
    { name: 'shared_z', version: '1', order: { tier: 'shared', priority: -1 } },
    { name: 'shared_b', version: '1', order: { tier: 'shared' } },
    { name: 'shared_a', version: '10', order: { tier: 'shared', priority: 0 } },
  ] satisfies (ToolRegistrationOptions & { name: string; version: string })[];

  async function snapshot(input: typeof entries) {
    const registry = new Registry();
    for (const { name, version, order } of input) {
      const { definition, handler } = tool(name, version);
      registry.register(definition, handler, undefined, { order });
    }
    return registry.snapshot(config);
  }

  const forward = await snapshot(entries);
  expect(forward.definitions.map(({ name, version }) => `${name}@${version}`)).toEqual([
    'shared_z@1',
    'shared_a@10',
    'shared_a@2',
    'shared_b@1',
    'variant@1',
    'tail@1',
  ]);
  expect(JSON.stringify(await snapshot([...entries].reverse()))).toBe(JSON.stringify(forward));
});

it('preserves the unannotated prefix and filters ordered tools by tool set and mode', async () => {
  const registry = new Registry('1', ['1', '6', 'planner']);
  for (const name of ['legacy_z', 'shared_z', 'legacy_a', 'shared_a']) {
    const { definition, handler } = tool(name);
    if (name.startsWith('legacy')) registry.register(definition, handler, ['1', '6']);
    else registry.register(definition, handler, ['6', 'planner'], { order: { tier: 'shared' } });
  }

  const names = async (run: RunConfig) => (await registry.specs(run)).map((spec) => spec.canonicalName);
  expect(await names(config)).toEqual(['legacy_z', 'legacy_a']);
  expect(await names({ ...config, toolSetVersion: '6' })).toEqual([
    'legacy_z',
    'legacy_a',
    'shared_a',
    'shared_z',
  ]);
  expect(
    await names({
      ...config,
      toolSetVersion: 'planner',
      contextExtensions: { mode: { ref: 'm@1', instructions: '', allowedTools: ['shared_z'] }, skills: [] },
    }),
  ).toEqual(['shared_z']);
});

it('diagnoses unavailable frozen bindings without selecting an alias or a replacement', async () => {
  const registry = new Registry();
  const { definition, handler } = tool('lookup');
  expect(registry.frozenFailure(definition)).toBe('missing_binding');
  registry.register({ ...definition, version: '2' }, handler);
  expect(registry.frozenFailure(definition)).toBe('version_unavailable');
  registry.register({ ...definition, scopeKey: 'worker' }, handler);
  expect(registry.frozenFailure(definition)).toBe('scope_mismatch');
  registry.register({ ...definition, description: 'replacement' }, handler);
  expect(registry.frozenFailure(definition)).toBe('definition_mismatch');
  expect(registry.frozenFailure({ ...definition, source: { kind: 'plugin', sourceId: 'old' } })).toBe(
    'source_mismatch',
  );
  await expect(registry.resolveFrozen(definition)).rejects.toMatchObject({
    code: 'PLUGIN_VERSION_UNAVAILABLE',
  });
});
