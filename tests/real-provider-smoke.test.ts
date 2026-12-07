import { expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProviderRegistry, createModelGateway } from '@saturn-universe/model';
import { resolveCredentialMap } from '@saturn-universe/protocol';
import { loadHostConfiguration } from '../apps/runtime-host/src/host-configuration.js';
import {
  catalogRegistrations,
  profileModel,
  selectProfile,
} from '../apps/runtime-host/src/provider-catalog.js';
import { inProcessModelFixture, nativeResponse, sealRequest } from './fixtures/responses-fixtures.js';

it.skipIf(process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE !== '1')(
  'uses the configured TOML profile for one explicit real Provider attempt',
  async () => {
    const workspace = process.env.SATURN_REAL_PROVIDER_WORKSPACE || process.cwd();
    const env = {
      ...process.env,
      ...(process.env.SATURN_REAL_PROVIDER_HOME
        ? { SATURN_HOME: process.env.SATURN_REAL_PROVIDER_HOME }
        : {}),
    };
    const { catalog } = await loadHostConfiguration(workspace, undefined, env);
    if (!catalog) throw new Error('Opt-in smoke requires a TOML Provider profile');
    const entryProfile = process.env.SATURN_PROVIDER_PROFILE;
    const selected = selectProfile(catalog, entryProfile ? { entryProfile } : {});
    const { values } = await resolveCredentialMap(workspace, env);
    const registry = new ProviderRegistry();
    for (const profile of catalogRegistrations(catalog)) registry.register(profile);
    const model = profileModel(selected);
    const { binding, capabilities } = registry.resolve(model);
    const maxOutputTokens = Math.min(4096, capabilities.maxOutputTokens);
    const { request: template } = await inProcessModelFixture(nativeResponse());
    const request = sealRequest(
      {
        ...template,
        model,
        binding,
        maxOutputTokens,
        budget: {
          ...template.budget,
          reservedTotalTokens: template.budget.estimatedInputTokens + maxOutputTokens,
        },
        responses: { ...template.responses, binding, instructions: 'Reply with OK only.' },
      },
      capabilities.responses.instructionPlacement,
    );
    const evidence = {
      status: 'FAILED',
      provider: new URL(selected.baseURL).origin,
      model: selected.modelId,
      attempts: 1,
      posts: 0,
      maxOutputTokens,
      credentialsSaved: false,
      rawResponseSaved: false,
      normalizedModelFactsPersisted: false,
      errorCode: '',
    };
    const gateway = createModelGateway(
      registry,
      {
        async resolve(ref) {
          const value = values.get(ref.slice(4));
          if (!value?.trim()) throw new Error('Credential reference unavailable');
          return value;
        },
      },
      async (input, init) => {
        if (init?.method === 'POST') evidence.posts++;
        return fetch(input, init);
      },
    );
    try {
      const response = await gateway.execute(request, {
        signal: new AbortController().signal,
        timeoutMs: 30000,
      });
      expect(evidence.posts).toBe(1);
      expect(response.content.length).toBeGreaterThan(0);
      evidence.status = 'PASSED';
    } catch (error) {
      const failure = error instanceof Error && 'error' in error ? error.error : undefined;
      evidence.errorCode =
        typeof failure === 'object' && failure !== null && 'code' in failure
          ? String(failure.code)
          : 'protocol';
      throw new Error(`Real Provider failed: ${evidence.errorCode}`);
    } finally {
      const output = await mkdtemp(path.resolve('.tmp/real-provider-smoke-'));
      await writeFile(path.join(output, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    }
  },
  40000,
);
