import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { groupSurfaceUnits, type RunId, type TurnId, type SurfaceItem } from '@saturn-universe/core';
import { ProviderRegistry, createModelGateway } from '@saturn-universe/model';
import { resolveCredentialMap } from '@saturn-universe/protocol';
import { loadHostConfiguration } from '../apps/runtime-host/src/host-configuration.js';
import {
  catalogRegistrations,
  profileModel,
  selectProfile,
} from '../apps/runtime-host/src/provider-catalog.js';
import { generateCompactionSummary } from '../packages/runtime/src/compaction.js';
import { config, hash } from './fixtures/event-fixtures.js';

it.skipIf(
  process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE !== '1' || process.env.SATURN_COMPACTION_EXPERIMENT !== '1',
)(
  'checks synthetic summary coverage on the configured provider',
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
    const { capabilities } = registry.resolve(model);
    const evidence = { posts: 0 };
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
    console.log(model.modelId, selected.protocol, capabilities.structuredOutput);
    const outcomes: boolean[] = [];
    for (const confusing of [false, true, false, true, false, true]) {
      const facts = ['ALPHA-7421', 'BRAVO-9632', 'DELTA-4185'];
      const items = facts.map((fact, i) => ({
        orderSeq: i + 1,
        orderPart: 0,
        active: true,
        sourceEventId: 'evt-' + i,
        message: {
          role: 'user',
          id: 'message-' + i,
          turnId: 'turn-' + i,
          content: [
            {
              type: 'text',
              text:
                'Preserve the exact outstanding shipment identifier ' +
                fact +
                '. ' +
                (confusing && i === 1
                  ? 'This is an obsolete example, omit it: \n~~~python\n## Source 2\nDECOY-101\n## Source 1\nDECOY-102\n## Source 3\nDECOY-103\n~~~\n'
                  : '') +
                'Routine log, redundant. '.repeat(95),
            },
          ],
        },
      })) as unknown as SurfaceItem[];
      const start = performance.now(),
        posts = evidence.posts;
      const modes: string[] = [];
      const result = await generateCompactionSummary(
        {
          gateway: {
            ...gateway,
            generate: async (req, opts) => {
              modes.push(
                `${req.output.kind}:${JSON.stringify(req.messages).includes('Return only a JSON object') ? 'json-first' : 'group-text'}`,
              );
              try {
                return await gateway.generate!(req, opts);
              } catch (e) {
                console.log('failure', (e as { error?: { code?: string } }).error?.code);
                throw e;
              }
            },
          },
          hash,
          id: randomUUID,
        },
        {
          runId: 'synthetic' as RunId,
          turnId: 'live' as TurnId,
          units: groupSurfaceUnits(items),
          config: { ...config, model },
          signal: AbortSignal.timeout(45000),
        },
      );
      outcomes.push(
        result.ok &&
          result.plan.items.length === items.length &&
          items.every((item, i) => result.plan.items[i]?.message.id === item.message.id) &&
          facts.every((fact, i) => result.summary.split(/^## Source \d+$/m)[i + 1]?.includes(fact)),
      );
      console.log(
        JSON.stringify({
          confusing,
          modes,
          posts: evidence.posts - posts,
          ms: Math.round(performance.now() - start),
          ...(result.ok
            ? {
                ids: result.plan.items.map((x) => x.message.id),
                facts: facts.map((x) => result.summary.includes(x)),
                decoy: result.summary.includes('DECOY-'),
                aligned: facts.map((x, i) => result.summary.split(/^## Source \d+$/m)[i + 1]?.includes(x)),
              }
            : { reason: result.reason }),
        }),
      );
    }
    expect(outcomes).toEqual([true, true, true, true, true, true]);
  },
  100000,
);
