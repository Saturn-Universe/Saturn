// After pnpm build, create the fixture once and measure each build in a fresh process.
// node --max-old-space-size=8192 scripts/bench-legacy-checkpoint.mjs create .tmp/legacy
// Use create-entropy to stress a legacy SQLite BLOB with 309 MB of compressed data.
// Use create-framed instead of create for the current format. Run host in a
// 2 CPU, 512 MiB, swap-disabled container to include runtime and page latency.
// node scripts/bench-legacy-checkpoint.mjs host .tmp/legacy
// node scripts/bench-legacy-checkpoint.mjs measure .tmp/legacy [path/to/baseline/packages/storage/dist]
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { mkdir, copyFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Sqlite } from '../packages/storage/dist/driver.js';
import {
  encodeProjectionCheckpoint,
  readCheckpoint,
  snapshotDigest,
} from '../packages/storage/dist/projection-checkpoint.js';
import { compressStoredJson } from '../packages/storage/dist/stored-json.js';

const [mode, directory, dist = 'packages/storage/dist'] = process.argv.slice(2);
if (!directory || !['create', 'create-entropy', 'create-framed', 'measure', 'host'].includes(mode))
  throw new Error('Expected create|create-entropy|create-framed|measure|host <directory> [storage dist]');
const { openSqliteStore } = await import(pathToFileURL(path.resolve(dist, 'index.js')).href);
const filename = path.resolve(directory, 'history.sqlite');
const eventCount = 2 + 50 * (3 + 144 * 9);

async function create() {
  await mkdir(directory);
  const writer = await openSqliteStore({
    filename,
    instanceId: randomUUID(),
    checkpointInterval: eventCount,
  });
  try {
    const time = '2026-01-01T00:00:00.000Z',
      workspaceId = 'workspace',
      ws = { kind: 'workspace', workspaceId };
    const ev = (type, scope, payload) => ({
      id: randomUUID(),
      type,
      eventVersion: 1,
      scope,
      occurredAt: time,
      causationId: null,
      payload,
    });

    async function commit(events, expected) {
      await writer.commit({
        commandId: randomUUID(),
        commandHash: randomBytes(32).toString('hex'),
        correlationId: randomUUID(),
        actor: { kind: 'runtime', id: 'test' },
        hostEpoch: writer.epoch,
        expected,
        events,
      });
    }
    const batch = [
      ev('workspace.created', ws, {
        workspace: { id: workspaceId, rootUri: 'file:///test', status: 'open', createdAt: time },
      }),
      ev('agent.created', ws, {
        agent: {
          id: 'main',
          workspaceId,
          role: 'main',
          defaultScope: 'session',
          modeRef: 'default',
          createdAt: time,
        },
      }),
    ];
    const streams = [{ stream: { kind: 'workspace', id: workspaceId }, lastSeq: 0 }];
    for (let i = 0; i < 50; i++) {
      const sessionId = 's' + i,
        agentSessionId = 'a' + i,
        agentId = 'main',
        ss = { kind: 'session', workspaceId, sessionId };
      batch.push(
        ev('session.created', ss, {
          session: { id: sessionId, workspaceId, title: 'Test ' + i, status: 'open', createdAt: time },
        }),
        ev(
          'agent_session.created',
          { ...ss, kind: 'agent_session', agentSessionId, agentId },
          {
            agentSession: {
              id: agentSessionId,
              workspaceId,
              agentId,
              owner: { scope: 'session', sessionId },
              status: 'open',
              createdAt: time,
            },
          },
        ),
        ev('session.agent.bound', ss, { binding: { sessionId, agentId, agentSessionId, role: 'main' } }),
      );
      streams.push(
        { stream: { kind: 'session', id: sessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: agentSessionId }, lastSeq: 0 },
      );
    }
    await commit(batch, streams);
    const config = {
      modeRef: 'default',
      model: { providerId: 'local', modelId: 'm', profileRef: 'p' },
      policyVersion: '1',
      toolSetVersion: '1',
      limits: {
        maxModelAttempts: 10,
        maxToolCalls: 10,
        maxSteps: 10,
        maxTotalTokens: 10000,
        modelTimeoutMs: 10000,
        toolTimeoutMs: 10000,
        maxParallelTools: 2,
      },
      retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
      responses: { storage: 'local_stateless' },
    };
    // Grow each session with completed cancellation sequences. Keep the newest
    // history page small so query cost stays separate from checkpoint decoding.
    for (let ordinal = 1; ordinal <= 144; ordinal++) {
      const events = [],
        expected = [];
      for (let i = 0; i < 50; i++) {
        const sessionId = 's' + i,
          agentSessionId = 'a' + i,
          agentId = 'main',
          runId = 'r' + i + '-' + ordinal,
          turnId = 't' + runId,
          inputMessageId = 'm' + runId;
        const run = { kind: 'run', workspaceId, sessionId, runId },
          agent = { ...run, kind: 'agent_session', agentSessionId, agentId };
        const text =
          ordinal <= 119
            ? mode === 'create-entropy'
              ? createHash('shake256', { outputLength: 51500 }).update(runId).digest('base64')
              : createHash('shake256', { outputLength: 5800 }).update(runId).digest('base64') +
                '汉'.repeat(20350)
            : 'message ' + runId;
        events.push(
          ev('run.created', run, { runId, inputMessageId, workingDirectoryUri: '/test' }),
          ev('run.agent.attached', run, {
            membership: { runId, agentSessionId, agentId, role: 'main', config },
          }),
          ev('run.started', run, { startedAt: time }),
          ev('turn.queued', agent, { turnId, ordinal, inputMessageId }),
          ev('message.user.added', agent, {
            message: {
              id: inputMessageId,
              agentSessionId,
              runId,
              turnId,
              role: 'user',
              content: [{ type: 'text', text }],
            },
          }),
          ev('turn.started', agent, { turnId, startedAt: time }),
          ev('turn.interrupted', agent, {
            turnId,
            reason: 'cancelled',
            usage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
            unresolvedCallIds: [],
          }),
          ev('run.cancel_requested', run, { reason: 'done' }),
          ev('run.cancelled', run, { reason: 'done', unresolvedCallIds: [] }),
        );
        expected.push(
          { stream: { kind: 'run', id: runId }, lastSeq: 0 },
          { stream: { kind: 'agent_session', id: agentSessionId }, lastSeq: 1 + 4 * (ordinal - 1) },
        );
      }
      await commit(events, expected);
    }
  } finally {
    await writer.close();
  }
  const db = new Sqlite(filename);
  try {
    const { state } = readCheckpoint(db, 1, String(eventCount));
    assert.equal(state.through, String(eventCount));
    const {
      digest,
      compressed: blob,
      bytes,
    } = mode === 'create-framed' ? encodeProjectionCheckpoint(state, 1) : legacy(state);
    db.transaction(() => {
      db.prepare('UPDATE checkpoints SET snapshot_hash=?,snapshot_json=?').run(digest, blob);
      db.prepare('UPDATE projection_generations SET digest=?').run(digest);
    })();
    console.log({ eventCount, bytes, compressedBytes: blob.length });
  } finally {
    db.close();
  }
}

function legacy(state) {
  const buf = Buffer.from(JSON.stringify(state));
  return { digest: snapshotDigest(buf), compressed: compressStoredJson(buf), bytes: buf.length };
}

async function measure() {
  const root = await mkdtemp(path.join(tmpdir(), 'saturn-legacy-'));
  try {
    const copy = path.join(root, 'copy.sqlite');
    await copyFile(filename, copy);
    process.env.SATURN_HOME = path.join(root, 'home');
    const runtime = mode === 'host' ? await import('../apps/runtime-host/dist/composition.js') : undefined;
    const start = performance.now(),
      store = await openSqliteStore({
        filename: copy,
        instanceId: randomUUID(),
        autoCompact: Boolean(runtime),
      });
    let host;
    try {
      if (runtime) host = await runtime.composeRuntime(store, root, {});
      const send = (command) =>
        host.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID(),
          command,
        });
      const opened = performance.now();
      const command = { type: 'session.list', limit: 50 };
      const list = await (host ? send(command) : store.sessionList(command)),
        listed = performance.now(),
        hash = createHash('sha256').update(JSON.stringify(list));
      assert.equal(list.length, 50);
      const latencies = [];
      for (const session of list) {
        let cursor = {};
        for (let i = 0; i < (host ? 3 : 1); i++) {
          const pageCommand = { type: 'session.history', sessionId: session.id, limit: 25, ...cursor };
          const before = performance.now();
          const page = await (host ? send(pageCommand) : store.sessionHistory(pageCommand));
          latencies.push(performance.now() - before);
          // Long messages reach the response byte budget before the row limit.
          if (!i) assert.equal(page.messages.length, 25);
          else assert.ok(page.messages.length > 0 && page.messages.length <= 25);
          let previous = cursor.before ? BigInt(cursor.before) : BigInt(eventCount) + 1n;
          for (const message of page.messages.toReversed()) {
            assert.ok(BigInt(message.position) < previous);
            previous = BigInt(message.position);
          }
          assert.equal(page.nextBefore, String(previous));
          hash.update(JSON.stringify(page));
          assert.ok(page.nextBefore);
          cursor = { before: page.nextBefore, through: page.through };
        }
      }
      const read = performance.now();
      latencies.sort((a, b) => a - b);
      assert.equal(await store.head(), String(eventCount));
      assert.ok(store.startupTimings.checkpointMs > 0);
      console.log(
        JSON.stringify({
          openMs: Math.round(opened - start),
          listMs: Math.round(listed - opened),
          historyMs: Math.round(read - listed),
          pages: latencies.length,
          pageP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
          ...store.startupTimings,
          peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
          digest: hash.digest('hex'),
        }),
      );
    } finally {
      await host?.close();
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
if (mode.startsWith('create')) await create();
else await measure();
