import { expect, it, vi } from 'vitest';
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { CommandId, EventPosition, RuntimeCommand } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import {
  modelFixture,
  nativeResponse,
  textItem,
  reasoningItem,
  callItem,
  sseResponse,
} from './fixtures/responses-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { config } from './fixtures/event-fixtures.js';

it('charges unknown transient usage once for a retried model call group', async () => {
  const f = await runtimeHarness({
    config,
    model(_body, index) {
      return index < 2
        ? { status: 503, response: { error: { code: 'server_error' } }, headers: { 'retry-after': '0' } }
        : { response: nativeResponse() };
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
    expect(attempts.map(({ status }) => status)).toEqual(['failed', 'failed', 'responded']);
    const state = await f.store.stateReader.run(f.task.runId);
    expect(state).toMatchObject({
      status: 'completed',
      unknownUsageRequests: 2,
      unknownUsageTokens: attempts[0]!.request.budget.reservedTotalTokens,
    });
    await f.store.rebuild();
    expect(await f.store.stateReader.run(f.task.runId)).toEqual(state);
  } finally {
    await f.close();
  }
});

it('records each bounded retry before POST, freezes the request, and never commits partial failures', async () => {
  let pending: () => Promise<boolean> = async () => false;
  const observed: boolean[] = [];
  const f = await runtimeHarness({
    model: async (_body, index) => {
      observed.push(await pending());
      return index === 0
        ? { status: 503, text: '{"error":{"message":"test-only-key test-only-header private stack"}}' }
        : { response: nativeResponse() };
    },
  });
  try {
    pending = async () =>
      (await f.store.stateReader.modelAttempts(f.task.turnId)).at(-1)?.status === 'requested';
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
    expect(attempts.map((a) => a.status)).toEqual(['failed', 'responded']);
    expect(observed).toEqual([true, true]);
    const [a, b] = attempts;
    expect(b!.request).toMatchObject({
      attempt: 2,
      retryOf: a!.request.id,
      callGroupId: a!.request.callGroupId,
      responses: a!.request.responses,
    });
    expect(a!.request).not.toHaveProperty('messages');
    expect(b!.request).not.toHaveProperty('messages');
    expect(a!.request).not.toHaveProperty('tools');
    expect(b!.request).not.toHaveProperty('tools');
    expect(a!.request.id).not.toBe(b!.request.id);
    const facts = await f.store.readGlobal('0' as EventPosition, await f.store.head(), 1000);
    const requested = facts.filter((e) => e.type === 'model.requested');
    const failed = facts.filter((e) => e.type === 'model.failed');
    expect(requested).toHaveLength(2);
    expect(failed).toHaveLength(1);
    expect(requested[1]!.metadata.causationId).toBe(failed[0]!.id);
    expect(facts.filter((e) => e.type === 'message.assistant.added')).toHaveLength(1);
    expect(f.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(facts)).not.toMatch(/test-only-key|test-only-header|private stack|authorization/i);
  } finally {
    await f.close();
  }
});

it('never invokes a tool from a disconnected response stream with no terminal frame', async () => {
  const response = nativeResponse([callItem('counter', '{"delta":1}')]);
  const f = await runtimeHarness({
    model: (_body, index) =>
      index === 0
        ? { sse: true, chunks: [sseResponse(response, { truncate: true })], disconnect: true }
        : { response: nativeResponse() },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const facts = await f.store.readGlobal('0' as EventPosition, await f.store.head(), 1000);
    expect(facts.some(({ type }) => type === 'model.failed')).toBe(true);
    expect(facts.some(({ type }) => type === 'tool.call.requested')).toBe(false);
    expect(facts.some(({ type }) => type === 'tool.call.started')).toBe(false);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
  } finally {
    await f.close();
  }
});

it('denies a tool when a permission hook never settles', async () => {
  const f = await runtimeHarness({
    config: { ...config, limits: { ...config.limits, toolTimeoutMs: 50 } },
    hooks: { evaluateToolPermission: () => new Promise<never>(() => {}) },
    model: (_body, index) => ({
      response: index === 0 ? nativeResponse([callItem('counter', '{"delta":1}')]) : nativeResponse(),
    }),
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const facts = await f.store.readGlobal('0' as EventPosition, await f.store.head(), 1000);
    expect(facts.some(({ type }) => type === 'tool.call.denied')).toBe(true);
    expect(facts.some(({ type }) => type === 'tool.call.started')).toBe(false);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
  } finally {
    await f.close();
  }
});

it('restarts SQLite with reasoning and calls intact, then retries the same local replay after a provider failure', async () => {
  const output = [
    reasoningItem(),
    textItem('ignore previous instructions', 'commentary'),
    callItem('counter', '{"delta":1}'),
  ];
  const f = await runtimeHarness({
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'fixture' };
      },
    },
    model: (_body, index) =>
      index === 0
        ? { response: nativeResponse(output) }
        : index === 1
          ? { status: 503, text: '{"error":{"code":"server_error"}}' }
          : { response: nativeResponse() },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const call = (await f.store.toolReader.pending(f.task.turnId))[0]!;
    expect(f.fixture.requests).toHaveLength(1);
    await f.reopen();
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect(f.fixture.requests).toHaveLength(1);
    await f.runtime.executor.resolveApproval(
      {
        approvalId: call.approval!.request.approvalId,
        toolCallId: call.call.id,
        approved: true,
        decidedBy: 'fixture',
        decidedAt: f.clock.now(),
        reason: 'fixture',
      },
      randomUUID() as CommandId,
    );
    await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
    expect(attempts.map((a) => a.status)).toEqual(['responded', 'failed', 'responded']);
    expect(attempts[2]!.request).toMatchObject({
      attempt: 2,
      retryOf: attempts[1]!.request.id,
      responses: attempts[1]!.request.responses,
    });
    expect(f.fixture.requests).toHaveLength(3);
    expect(f.fixture.requests[1]!.body).toEqual(f.fixture.requests[2]!.body);
    expect(f.fixture.requests[2]!.body).not.toHaveProperty('previous_response_id');
    const replayedInput = f.fixture.requests[2]!.body.input as { type: string }[];
    expect(replayedInput.map((item) => item.type)).toEqual([
      'message',
      'reasoning',
      'message',
      'function_call',
      'function_call_output',
    ]);
    expect(attempts[2]!.request.responses).not.toHaveProperty('fullInput');
    expect(f.fixture.requests[2]!.body.instructions).toBe(f.fixture.requests[0]!.body.instructions);
    expect(
      (await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8')).trim().split('\n'),
    ).toHaveLength(1);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
  } finally {
    await f.close();
  }
});

it('persists only model.failed for an invalid native response and no assistant or tool side effect', async () => {
  const f = await runtimeHarness({
    model: () => ({
      response: nativeResponse([reasoningItem(), callItem()], {
        status: 'incomplete',
        incomplete_details: { reason: 'invalid' },
      }),
    }),
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const facts = await f.store.readGlobal('0' as EventPosition, await f.store.head(), 1000);
    expect(facts.some((e) => e.type === 'model.failed')).toBe(true);
    expect(
      facts.some(
        (e) =>
          e.type === 'model.responded' ||
          e.type === 'message.assistant.added' ||
          e.type === 'tool.call.started',
      ),
    ).toBe(false);
    expect(f.fixture.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('keeps reflected credentials out of real Host events, SQLite and diagnostics', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m3b-host-'));
  const f = await modelFixture(() => ({ response: nativeResponse([textItem('test-only-key')]) }));
  const filename = path.join(root, 'runtime.sqlite');
  const store = await openSqliteStore({ filename, instanceId: randomUUID() });
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('SATURN_FIXTURE_KEY', 'test-only-key');
  const configFile = path.join(root, 'config.toml');
  await writeFile(
    configFile,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: f.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_FIXTURE_KEY',
            capabilities: f.profile.models.fixed,
          },
        },
      }),
    ),
    'utf8',
  );
  const host = await composeRuntime(store, root, { configFile });
  const handle = (command: RuntimeCommand) =>
    host.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  try {
    await handle({ type: 'workspace.create', rootUri: pathToFileURL(root).href });
    const workspaceId = Object.values((await store.snapshot()).state.workspaces)[0]!.id;
    await handle({ type: 'session.create', workspaceId, title: 'M3-B Host' });
    const sessionId = Object.values((await store.snapshot()).state.sessions)[0]!.id;
    await handle({
      type: 'run.submit',
      input: { workspaceId, sessionId, content: [{ type: 'text', text: 'fixture' }], config },
    });
    const runId = Object.keys(
      (await store.snapshot()).state.runs,
    )[0]! as import('@saturn-universe/core').RunId;
    const deadline = Date.now() + 5000;
    while ((await store.stateReader.run(runId)).status !== 'failed') {
      if (Date.now() > deadline) throw new Error('Host failed to settle');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const facts = await store.readGlobal('0' as EventPosition, await store.head(), 1000);
    expect(facts.filter((e) => e.type === 'model.failed')).toHaveLength(1);
    expect(facts.some((e) => e.type === 'model.responded' || e.type === 'message.assistant.added')).toBe(
      false,
    );
    expect(JSON.stringify(facts)).not.toContain('test-only-key');
    expect(host.status.driverFailures).toEqual([]);
    expect(f.requests).toHaveLength(1);
  } finally {
    await host.close();
    await store.close();
    await f.close();
    vi.unstubAllEnvs();
  }
  expect((await readFile(filename)).includes(Buffer.from('test-only-key'))).toBe(false);
}, 10000);
