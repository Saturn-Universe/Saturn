import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ToolContext } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { createSaturnInspectTool } from '../apps/runtime-host/src/saturn-inspect.js';
import {
  createWorkspaceSessionAndSubmit,
  sendHostCmd,
  stubHostEnvProbe,
  waitForRunTerminal,
  writeFixtureCatalog,
} from './fixtures/host-harness.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('inspects the current Run and public Mode catalog under strict permissions and retains results after restart', async () => {
  const directory = await mkdtemp(path.resolve('.tmp/inspect-'));
  const root = path.join(directory, 'workspace');
  const home = path.join(directory, 'home');
  await mkdir(root);
  await mkdir(home);
  stubHostEnvProbe(root);
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_INSPECT_TEST_KEY', 'private-provider-value');
  const calls = [
    { section: 'mode', mode: 'notes' },
    { section: 'mode', mode: 'absent@1' },
    { section: 'mode' },
    { section: 'team' },
    { section: 'session' },
  ];
  let first = true;
  const fixture = await modelFixture(() => {
    if (first) {
      first = false;
      return {
        response: nativeResponse(
          calls.map((input, i) => callItem('saturn_inspect', JSON.stringify(input), 'check' + i)),
        ),
      };
    }
    return { response: nativeResponse([textItem('Done', 'final_answer', 'done')]) };
  });
  const configFile = path.join(home, 'config.toml');
  await writeFixtureCatalog(configFile, fixture, {
    credentialEnv: 'SATURN_INSPECT_TEST_KEY',
    extraCatalog: {
      modes: {
        'default@1': { team: { default_concurrency: 2, max_concurrency: 5 } },
        'notes@1': { description: 'First version' },
        'notes@2': { display_name: 'Notes', instructions: 'PRIVATE_MODE_PROMPT' },
      },
    },
  });
  const open = () =>
    openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
  let store = await open();
  let host = await composeRuntime(store, root, { configFile });
  try {
    await host.recover();
    const { runId } = await createWorkspaceSessionAndSubmit(host, root, {
      title: 'Guide',
      prompt: 'How do I use notes?',
      extraInput: { permissionMode: 'strict', teamHint: { concurrency: 8 } },
    });
    await waitForRunTerminal(store, runId);
    const query = async () => {
      const details = (await sendHostCmd(host, { type: 'run.query', runId })) as {
        tools: { call: { providerCallId: string }; result?: { outcome: unknown } }[];
      };
      return Object.fromEntries(details.tools.map((t) => [t.call.providerCallId, t.result?.outcome]));
    };
    expect(fixture.requests[0]?.body.tools).toContainEqual(
      expect.objectContaining({ name: 'saturn_inspect' }),
    );
    const original = await query();
    expect(original).toMatchObject({
      check0: {
        status: 'success',
        data: {
          activeMode: 'default@1',
          selected: { ref: 'notes@2', description: null },
          switchCommand: '/mode notes@2',
        },
      },
      check1: { data: { matches: [], total: 0 } },
      check2: { data: { total: 3 } },
      check3: {
        data: {
          runRequest: 8,
          defaultConcurrency: 2,
          runCeiling: 5,
          effectiveConcurrency: 5,
          basis: 'run_defaults_before_dispatch',
        },
      },
      check4: { data: { activeMode: 'default@1', configSource: 'explicit', model: 'fixed' } },
    });
    for (const secret of ['PRIVATE_MODE_PROMPT', 'private-provider-value', directory])
      expect(JSON.stringify(original)).not.toContain(secret);
    await host.close();
    await store.close();
    store = await open();
    host = await composeRuntime(store, root, { configFile });
    await host.recover();
    expect(await query()).toEqual(original);
    expect(fixture.requests).toHaveLength(2);
  } finally {
    await host.close();
    await store.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('denies remote and worker callers before reading team data and rejects arbitrary lookup keys', async () => {
  const team = vi.fn();
  const load = vi.fn();
  const tool = createSaturnInspectTool(
    { environmentReader: { load }, stateReader: { team } } as unknown as Parameters<
      typeof createSaturnInspectTool
    >[0],
    [],
    undefined,
    [],
    'user',
  );
  const ctx = {} as ToolContext;
  for (const env of [
    { config: { remoteInitiated: true } },
    { config: {}, membership: { role: 'worker', teamMemberId: 'child' } },
  ]) {
    load.mockResolvedValueOnce(env);
    expect(await tool.handler.invoke({ section: 'team' }, ctx)).toMatchObject({
      outcome: { status: 'denied' },
    });
  }
  expect(await tool.handler.invoke({ section: 'session', path: '.env' }, ctx)).toMatchObject({
    outcome: { status: 'error' },
  });
  expect(team).not.toHaveBeenCalled();
  load.mockResolvedValueOnce({
    config: { modeRef: 'default@1', teamMaxConcurrency: 8, teamHint: { concurrency: 8 } },
  });
  team.mockResolvedValueOnce({
    concurrency: 3,
    members: [
      { parent: null, status: 'running' },
      { parent: 'main', status: 'running' },
      { parent: 'main', status: 'waiting' },
    ],
    inbox: [{ text: 'PRIVATE' }],
  });
  const observed = await tool.handler.invoke({ section: 'team' }, ctx);
  expect(observed).toMatchObject({
    outcome: {
      data: { basis: 'current_team', effectiveConcurrency: 3, workersByStatus: { running: 1, waiting: 1 } },
    },
  });
  expect(JSON.stringify(observed)).not.toContain('PRIVATE');
});
