import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type {
  EventPosition,
  MessageId,
  RunId,
  RuntimeEvent,
  SessionId,
  WorkspaceId,
} from '@saturn-universe/core';
import { resolveCredentialMap, userConfigPath } from '@saturn-universe/protocol';
import { openSqliteStore } from '@saturn-universe/storage';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { parseProviderToml, formatProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { sendHostCmd, waitForRunTerminal } from './fixtures/host-harness.js';
import { questions, rounds, unpacedPrompts } from './fixtures/recursive-logs.js';
import { hash } from './fixtures/event-fixtures.js';

// Audit only after the last run. In particular, never wait on a prewarm event between submits.
function audit(events: readonly RuntimeEvent[]) {
  const prewarms = new Set<string>();
  const completedTurns = new Set<string>();
  const prepared = new Map<string, EventPosition>();
  const started = new Map<string, EventPosition>();
  const writes = new Set<MessageId>();
  const triggers: string[] = [];
  const batches = new Map<MessageId, number[]>();
  const coverage: { fields: number; missingLiterals: string[] }[] = [];
  let rawBatches: number[] = [];
  let latest: MessageId | undefined;
  let recursive = 0,
    ready = 0,
    adopted = 0,
    omitted = 0,
    waitingMs = 0,
    syncMs = 0;
  let cancelled = 0,
    preparedAfterTurn = 0,
    transportFailures = 0,
    over473k = 0,
    successfulMs = 0;
  let peak = 0,
    overflows = 0;
  let reply = '';
  for (const event of events) {
    if (event.type === 'message.user.added') {
      const m = event.payload.message;
      const text = m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
      const batch = rounds.findIndex((fields) => text.includes(fields[0][1]));
      if (batch >= 0) batches.set(m.id, [batch]);
    } else if (event.type === 'turn.completed') {
      completedTurns.add(event.payload.turnId);
    } else if (event.type === 'compaction.started') {
      if (event.payload.trigger === 'prewarm') prewarms.add(event.payload.operationId);
      triggers.push(event.payload.trigger);
      started.set(event.payload.operationId, event.position);
    } else if (event.type === 'compaction.attempt' && event.payload.timing.purpose === 'summary') {
      syncMs += event.payload.timing.elapsedMs;
    } else if (event.type === 'compaction.completed' || event.type === 'compaction.failed') {
      const p = event.payload;
      if (p.outcome === 'prepared') {
        prepared.set(p.operationId, event.position);
        if (completedTurns.has(p.turnId)) preparedAfterTurn++;
      }
      if (p.outcome === 'cancelled' && prewarms.has(p.operationId)) cancelled++;
      waitingMs += p.waitingMs;
      if (p.sourceOperationId) {
        adopted++;
        const done = prepared.get(p.sourceOperationId),
          begin = started.get(p.operationId);
        if (done && begin && BigInt(done) < BigInt(begin) && !p.waitingMs) ready++;
      }
    } else if (event.type === 'surface.compacted') {
      const c = event.payload.compaction;
      if (c.replacedMessageIds.some((id) => writes.has(id))) recursive++;
      latest = c.replacement.id;
      writes.add(latest);
      const covered = [...new Set(c.replacedMessageIds.flatMap((id) => batches.get(id) ?? []))];
      batches.set(latest, covered);
      const text = c.replacement.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
      const fields = covered.flatMap<readonly [string, string]>((index) => rounds[index]!);
      // Literal coverage is diagnostic. The final questions check the meaning and superseded values.
      const missingLiterals = fields
        .filter(([, value]) =>
          value === '7'
            ? !/(?:并发|concurrency)[^。;；\n]{0,55}(?<!\d)7(?!\d)/i.test(text)
            : !text.includes(value),
        )
        .map(([field]) => field);
      coverage.push({ fields: fields.length, missingLiterals });
    } else if (event.type === 'model.requested') {
      const selected = event.payload.request.context.selectedMessageIds;
      if (latest && !selected.includes(latest)) omitted++;
      rawBatches = selected.flatMap((id) => (writes.has(id) ? [] : (batches.get(id) ?? [])));
    } else if (event.type === 'model.failed') {
      if (event.payload.error.code === 'context_overflow') overflows++;
      if (event.payload.error.code === 'transport') transportFailures++;
    } else if (event.type === 'model.responded') {
      const r = event.payload.response;
      successfulMs += event.payload.timing?.elapsedMs ?? 0;
      if (r.usage.accuracy === 'reported') {
        peak = Math.max(peak, r.usage.inputTokens);
        if (r.usage.inputTokens > 473_000) over473k++;
      }
      reply = r.content
        .map((p) => (p.type === 'text' ? p.text : ''))
        .join('')
        .trim();
    }
  }
  const answers: unknown = JSON.parse(reply.slice(reply.indexOf('['), reply.lastIndexOf(']') + 1));
  if (!Array.isArray(answers) || answers.length !== questions.length)
    throw Error('Expected one answer per question');
  const missed = questions.filter(([, v], i) => String(answers[i]).trim() !== v).map(([q]) => q);
  return {
    peak,
    overflows,
    triggers,
    coverage,
    finalRawBatches: rawBatches,
    over473k,
    successfulMs,
    transportFailures,
    prewarms: prewarms.size,
    cancelled,
    preparedAfterTurn,
    prepared: prepared.size,
    adopted,
    ready,
    waitingMs,
    syncMs,
    writes: writes.size,
    recursive,
    omitted,
    missed,
  };
}

const profile = process.env.SATURN_RECURSIVE_PROFILE;
const group = process.env.SATURN_UNPACED_GROUP;
const realHome = process.env.SATURN_REAL_PROVIDER_HOME;
it.skipIf(
  !profile ||
    !realHome ||
    !['A', 'B'].includes(group ?? '') ||
    process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE !== '1',
)(
  'runs unpaced long conversations through the default Host and audits recursive handoffs',
  { timeout: 5_400_000 },
  async () => {
    const env = { ...process.env, SATURN_HOME: realHome! };
    const catalog = parseProviderToml(await readFile(userConfigPath(env), 'utf8'));
    const entry = catalog.profiles.find((p) => p.name === profile && !p.pool);
    if (!entry || !entry.credentialRef.startsWith('env:'))
      throw Error('Select an explicit provider model and credential reference');
    const provider = catalog.providers?.[entry.providerId];
    if (!provider) throw Error('A provider catalog entry is required');
    const dir = await mkdtemp(path.join(tmpdir(), 'saturn-unpaced-'));
    const root = path.join(dir, 'workspace'),
      home = path.join(dir, 'home');
    try {
      await mkdir(path.join(root, '.saturn'), { recursive: true });
      await mkdir(home);
      const { values } = await resolveCredentialMap(root, env);
      const key = entry.credentialRef.slice(4);
      const value = values.get(key);
      if (!value) throw Error('Missing selected credential');
      const configFile = path.join(home, 'config.toml');
      await writeFile(
        configFile,
        formatProviderCatalog({
          defaultProfile: profile!,
          profiles: [],
          taskProfiles: {},
          providers: { [entry.providerId]: provider },
        }),
      );
      vi.stubEnv('SATURN_HOME', home);
      vi.stubEnv(key, value);
      const prompts = unpacedPrompts(group === 'B');
      const store = await openSqliteStore({
        filename: path.join(root, '.saturn', 'runtime.sqlite'),
        instanceId: randomUUID(),
      });
      try {
        const host = await composeRuntime(store, root, { configFile });
        try {
          const { workspaceId } = (await sendHostCmd(host, {
            type: 'workspace.create',
            rootUri: pathToFileURL(root).href,
          })) as { workspaceId: WorkspaceId };
          const { sessionId } = (await sendHostCmd(host, {
            type: 'session.create',
            workspaceId,
            title: 'Offline migration review',
          })) as { sessionId: SessionId };
          const start = performance.now();
          for (const { key, text } of prompts) {
            const { runId } = (await sendHostCmd(host, {
              type: 'run.submit',
              input: {
                workspaceId,
                sessionId,
                content: [{ type: 'text', text }],
                config: { streamText: true },
              },
            })) as { runId: RunId };
            const state = await waitForRunTerminal(store, runId, 900_000);
            expect(state.status, key).toBe('completed');
          }
          const elapsedMs = Math.round(performance.now() - start);
          const events = await store.readGlobal('0' as EventPosition, await store.head(), 10000);
          const result = audit(events);
          console.log(JSON.stringify({ profile, group, elapsedMs, inputDigest: hash(prompts), ...result }));
          expect(result.peak).toBeGreaterThan(473_000);
          expect(result.recursive).toBeGreaterThanOrEqual(2);
          expect(result.omitted).toBe(0);
          expect(result.missed).toEqual([]);
        } finally {
          await host.close();
        }
      } finally {
        await store.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
