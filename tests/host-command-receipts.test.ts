import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { connect } from 'node:net';
import type {
  CommandId,
  HostCommand,
  SessionId,
  WorkspaceId,
  RuntimeCommand,
  RunId,
} from '@saturn-universe/core';
import { openSqliteStore, restoreSqliteBackup } from '@saturn-universe/storage';
import { createCommandHandler } from '@saturn-universe/runtime';
import { ProviderRegistry } from '@saturn-universe/model';
import { Sqlite } from '../packages/storage/src/driver.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import {
  parseProviderCatalog,
  formatProviderCatalog,
  catalogRegistrations,
} from '../apps/runtime-host/src/provider-catalog.js';
import { hash, config } from './fixtures/event-fixtures.js';
import { modelFixture, nativeResponse, callItem } from './fixtures/responses-fixtures.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { request } from '../apps/cli/dist/client.js';

const { startHost, hostCommand, until, facts } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

it('rolls back v2 identity with events, heads, checkpoint and receipt and preserves v1 full commands after restart/rebuild', async () => {
  const f = await modelFixture();
  const root = await mkdtemp(path.resolve('.tmp/m4c1-atomic-'));
  const file = path.join(root, 'config.toml');
  const name = 'M4C1_ATOMIC_KEY';
  const saved = process.env[name];
  process.env[name] = 'synthetic-atomic';
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'fixture',
    profiles: {
      fixture: {
        provider_id: 'fixture',
        revision: '1',
        codec_version: 1,
        base_url: f.baseURL,
        model_id: 'fixed',
        credential_ref: 'env:' + name,
        capabilities: f.profile.models.fixed,
      },
    },
  });
  await writeFile(file, formatProviderCatalog(catalog));
  const filename = path.join(root, 'runtime.sqlite');
  let store = await openSqliteStore({ filename, instanceId: 'atomic', checkpointInterval: 1 });
  const dependencies = () => ({
    commit: store,
    reader: store,
    receipt: store.receipt,
    hash,
    now: () => new Date().toISOString(),
    id: randomUUID,
    epoch: store.epoch,
    rootUri: pathToFileURL(root).href,
  });
  let handler = createCommandHandler(dependencies());
  const id = () => randomUUID() as CommandId;
  try {
    const w = (await handler.handle(id(), {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as { workspaceId: WorkspaceId };
    const s = (await handler.handle(id(), {
      type: 'session.create',
      workspaceId: w.workspaceId,
      title: 'atomic',
    })) as { sessionId: SessionId };
    const registry = new ProviderRegistry();
    for (const p of catalogRegistrations(catalog)) registry.register(p);
    const frozen = { ...config, providerBinding: registry.resolve(config.model).binding };
    const command: RuntimeCommand = {
      type: 'run.submit',
      input: {
        workspaceId: w.workspaceId,
        sessionId: s.sessionId,
        content: [{ type: 'text', text: 'OK' }],
        config: frozen,
      },
    };
    const commandId = id();
    const identity = { version: 2 as const, hash: hash({ version: 2, command }) };
    const database = new Sqlite(filename);
    const before = await store.snapshot();
    const head = await store.head();
    database.exec(
      "CREATE TRIGGER reject_identity BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT,'fixture receipt rejection'); END",
    );
    await expect(handler.handle(commandId, command, identity)).rejects.toThrow();
    expect(await store.receipt(commandId)).toBeNull();
    expect(await store.head()).toBe(head);
    expect(await store.snapshot()).toEqual(before);
    database.exec('DROP TRIGGER reject_identity');
    database.close();
    const legacyId = id();
    const { providerBinding: _binding, ...legacyConfig } = frozen;
    const request: RuntimeCommand = { ...command, input: { ...command.input, config: legacyConfig } };
    const probeHost = await composeRuntime(store, root, { configFile: file });
    let preparedConfig: typeof command.input.config | undefined;
    const admissionStopped = new Error('Stop after preparing the legacy fixture');
    const commit = vi.spyOn(store, 'commit').mockImplementationOnce(async ({ events }) => {
      const attached = events.find((event) => event.type === 'run.agent.attached');
      if (attached?.type === 'run.agent.attached') preparedConfig = attached.payload.membership.config;
      throw admissionStopped;
    });
    try {
      await expect(
        probeHost.handle({ protocolVersion: 1, requestId: randomUUID(), commandId: id(), command: request }),
      ).rejects.toBe(admissionStopped);
    } finally {
      commit.mockRestore();
      await probeHost.close();
    }
    if (!preparedConfig) throw new Error('Missing the resolved configuration for the legacy receipt');
    // Version-one Hosts stored complete caller limits and did not record per-field override intent.
    const {
      executionPolicy: _policy, // v1 receipts predate per-Run execution policies.
      reasoningResolution: _resolution, // v1 did not record reasoning provenance.
      runtimeOverrides: _overrides,
      teamMaxConcurrency: _teamCap,
      workerSoftCheckpointMs: _workerSoftCheckpoint,
      workerSoftCheckpointOnce: _workerSoftCheckpointOnce,
      ...legacyPreparedConfig
    } = preparedConfig;
    expect(_resolution).toMatchObject({ role: 'main' });
    expect(legacyPreparedConfig).not.toHaveProperty('reasoningResolution');
    const legacyCommand = {
      ...command,
      input: {
        ...command.input,
        config: {
          ...legacyPreparedConfig,
          limits: legacyConfig.limits,
          // v1 replaced the whole responses object even for a storage-only request.
          responses: legacyConfig.responses,
        },
      },
    };
    const original = (await handler.handle(legacyId, legacyCommand)) as { runId: string; turnId: string };
    expect(
      (await store.receipt(legacyId))!.events.find((e) => e.type === 'run.created')!.payload
        .submissionIdentityVersion,
    ).toBeUndefined();
    await store.rebuild();
    await store.close();
    store = await openSqliteStore({ filename, instanceId: 'legacy-restart' });
    handler = createCommandHandler(dependencies());
    expect(await handler.handle(legacyId, legacyCommand)).toEqual(original);
    const host = await composeRuntime(store, root, { configFile: file });
    const send = (command: HostCommand) =>
      host.handle({ protocolVersion: 1, requestId: randomUUID(), commandId: legacyId, command });
    try {
      expect(await send(request)).toEqual({
        runId: original.runId,
        turnId: original.turnId,
      });
      await expect(
        send({
          ...command,
          input: { ...command.input, config: legacyConfig, content: [{ type: 'text', text: 'changed' }] },
        }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    } finally {
      await host.close();
    }
    expect(f.requests).toHaveLength(0);
  } finally {
    await store.close();
    await f.close();
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}, 30000);

it('recovers a committed submission whose client never reads the reply, without another model request', async () => {
  const f = await modelFixture(() => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }));
  const root = await mkdtemp(path.resolve('.tmp/m4c1-lost-reply-'));
  await mkdir(path.join(root, '.saturn'));
  const file = path.join(root, '.saturn/config.toml');
  const profile = {
    provider_id: 'fixture',
    revision: '1',
    codec_version: 1,
    base_url: f.baseURL,
    model_id: 'fixed',
    credential_ref: 'env:M4C1_LOST_KEY',
    capabilities: f.profile.models.fixed,
  };
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'one',
    profiles: { one: profile, two: { ...profile, provider_id: 'alternate' } },
    counter: { approval: 'ask' },
  });
  await writeFile(file, formatProviderCatalog(catalog));
  const env = { ...fixtureProcessEnvironment(), M4C1_LOST_KEY: 'synthetic-lost' };
  const children = new Set();
  let host = startHost(root, file, env, children);
  try {
    const ready = await host.ready;
    const w = await hostCommand(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href });
    const s = await hostCommand(root, {
      type: 'session.create',
      workspaceId: w.workspaceId,
      title: 'lost reply',
    });
    const command = {
      type: 'run.submit',
      input: {
        workspaceId: w.workspaceId,
        sessionId: s.sessionId,
        content: [{ type: 'text', text: 'one controlled call' }],
      },
    };
    const commandId = randomUUID();
    const socket = connect(ready.endpoint);
    socket.pause();
    socket.on('error', () => {
      /* The response lane is intentionally disconnected. */
    });
    await new Promise<void>((resolve) =>
      socket.once('connect', () => {
        socket.write(
          JSON.stringify({ protocolVersion: 1, requestId: randomUUID(), commandId, command }) + '\n',
        );
        resolve();
      }),
    );
    const events = await until(
      () => facts(root),
      (events: { event_type: string }[]) => events.some((e) => e.event_type === 'tool.approval.requested'),
    );
    const original = events.find((e: { event_type: string }) => e.event_type === 'run.created').payload.runId;
    const originalTurn = events.find((e: { event_type: string }) => e.event_type === 'turn.queued').payload
      .turnId;
    socket.destroy();
    host.child.kill('SIGKILL');
    await host.exited;
    await writeFile(file, formatProviderCatalog({ ...catalog, defaultProfile: 'two' }));
    host = startHost(root, file, env, children);
    await host.ready;
    expect(await request(root, command, commandId)).toMatchObject({
      ok: true,
      result: { runId: original, turnId: originalTurn },
    });
    // The approval event can commit before the run driver parks for approval.
    await hostCommand(root, { type: 'run.cancel', runId: original, reason: 'fixture cleanup' });
    await until(
      () => hostCommand(root, { type: 'run.query', runId: original }),
      ({ status }: { status: string }) => status === 'cancelled',
    );
    expect(f.requests).toHaveLength(1);
    expect(facts(root).filter((e: { event_type: string }) => e.event_type === 'run.created')).toHaveLength(1);
    await hostCommand(root, { type: 'host.shutdown' });
    expect(await host.exited).toBe(0);
  } finally {
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await f.close();
  }
}, 30000);

it('deduplicates the caller command across configuration, restart, lost reply, rebuild and backup restore', async () => {
  const fixture = await modelFixture(() => ({
    response: nativeResponse([callItem('counter', '{"delta":1}')]),
  }));
  const root = await mkdtemp(path.resolve('.tmp/m4c1-identity-'));
  await mkdir(path.join(root, '.saturn'));
  const file = path.join(root, '.saturn/config.toml');
  const env = { ...fixtureProcessEnvironment(), M4C1_KEY: 'identity-fixture-key' };
  const profile = {
    provider_id: 'first',
    revision: '1',
    codec_version: 1,
    base_url: fixture.baseURL,
    model_id: 'fixed',
    credential_ref: 'env:M4C1_KEY',
    capabilities: fixture.profile.models.fixed,
  };
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'one',
    profiles: {
      one: profile,
      two: { ...profile, provider_id: 'second' },
    },
    task_profiles: { test: 'one' },
    counter: { approval: 'ask' },
  });
  await writeFile(file, formatProviderCatalog(catalog));
  const children = new Set();
  let host = startHost(root, file, env, children);
  const send = (command: unknown, id?: string) => hostCommand(root, command, id);
  const shutdown = async () => {
    await send({ type: 'host.shutdown' });
    expect(await host.exited).toBe(0);
  };
  try {
    await host.ready;
    const w = await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href });
    const s = await send({ type: 'session.create', workspaceId: w.workspaceId, title: 'identity' });
    const command = {
      type: 'run.submit',
      input: {
        workspaceId: w.workspaceId,
        sessionId: s.sessionId,
        content: [{ type: 'text', text: 'increment once' }],
      },
    };
    const id = randomUUID();
    const result = await send(command, id);
    expect(result).toMatchObject({ runId: expect.any(String), turnId: expect.any(String) });
    expect(await Promise.all([send(command, id), send(command, id)])).toEqual([result, result]);
    const secondSession = await send({
      type: 'session.create',
      workspaceId: w.workspaceId,
      title: 'task identity',
    });
    const taskCommand = {
      ...command,
      input: { ...command.input, sessionId: secondSession.sessionId, taskProfile: 'test' },
    };
    const taskId = randomUUID();
    const task = await send(taskCommand, taskId);
    await until(
      () => send({ type: 'run.query', runId: result.runId }),
      (v: { status: string }) => v.status === 'paused',
    );
    await until(
      () => send({ type: 'run.query', runId: task.runId }),
      (v: { status: string }) => v.status === 'paused',
    );
    const posts = fixture.requests.length;
    await shutdown();
    await writeFile(
      file,
      formatProviderCatalog({
        ...catalog,
        defaultProfile: 'two',
        taskProfiles: { test: 'two' },
        runDefaults: { ...catalog.runDefaults, max_model_attempts: 9 },
        profiles: catalog.profiles.map((p) =>
          p.name === 'one' ? { ...p, capabilities: { ...p.capabilities!, maxOutputTokens: 128 } } : p,
        ),
      }),
    );
    host = startHost(root, file, env, children);
    await host.ready;
    expect(await send(command, id)).toEqual(result);
    expect(await send(taskCommand, taskId)).toEqual(task);
    expect(
      await request(
        root,
        { ...command, input: { ...command.input, content: [{ type: 'text', text: 'different' }] } },
        id,
      ),
    ).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } });
    await shutdown();
    const store = await openSqliteStore({
      filename: path.join(workspaceDataDir(root), 'runtime.sqlite'),
      instanceId: 'identity-audit',
    });
    const backup = path.join(root, 'identity-backup.sqlite');
    try {
      const frozen = await store.environmentReader.load(result.runId as RunId);
      expect(frozen.config.model.providerId).toBe('first');
      expect(frozen.config.limits.maxModelAttempts).not.toBe(9);
      expect(frozen.config.providerBinding?.capabilityDigest).not.toBeUndefined();
      const before = await store.snapshot();
      expect(Object.keys(before.state.runs)).toHaveLength(2);
      await store.rebuild();
      expect((await store.snapshot()).state).toEqual(before.state);
      await store.backup(backup);
    } finally {
      await store.close();
    }
    host = startHost(root, file, env, children);
    await host.ready;
    expect(await send(command, id)).toEqual(result);
    await shutdown();
    const restored = await mkdtemp(path.resolve('.tmp/m4c1-restored-'));
    await mkdir(path.join(restored, '.saturn'));
    await restoreSqliteBackup({
      source: backup,
      destination: path.join(restored, '.saturn/runtime.sqlite'),
      instanceId: 'restore-identity',
    });
    const restoredStore = await openSqliteStore({
      filename: path.join(restored, '.saturn/runtime.sqlite'),
      instanceId: 'restore-check',
    });
    try {
      const events = await restoredStore.readGlobal('0' as never, await restoredStore.head(), 10000);
      const receipt = events.find((e) => e.metadata.commandId === id)!;
      expect(
        (await restoredStore.receipt(id, receipt.metadata.commandHash))?.events.find(
          (e) => e.type === 'run.created',
        )?.payload.runId,
      ).toBe(result.runId);
    } finally {
      await restoredStore.close();
    }
    // Host intentionally binds a database to its original workspace root.
    await rename(
      path.join(workspaceDataDir(root), 'runtime.sqlite'),
      path.join(workspaceDataDir(root), 'before-restore.sqlite'),
    );
    await rename(
      path.join(restored, '.saturn/runtime.sqlite'),
      path.join(workspaceDataDir(root), 'runtime.sqlite'),
    );
    host = startHost(root, file, env, children);
    await host.ready;
    expect(await send(command, id)).toEqual(result);
    await shutdown();
    expect(fixture.requests).toHaveLength(posts);
  } finally {
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await fixture.close();
  }
}, 60000);
