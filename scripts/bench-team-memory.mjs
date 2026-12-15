// Run after building, in a disposable Linux container with --cpus=2
// --memory=512m --memory-swap=512m --network=none. Only loopback is used.
// node scripts/bench-team-memory.mjs 8 12 [path/to/generated/history.sqlite]
// node scripts/bench-team-memory.mjs 8 32 --same-session
// node scripts/bench-team-memory.mjs 256 1 --bulk
// Use bench-legacy-checkpoint.mjs create-framed for the optional fixture.
import { buildRuntimeHostEnv } from '../apps/cli/dist/host-launcher.js';
import { startHost, hostCommand, until } from '../tests/fixtures/host-process-fixture.mjs';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/dist/provider-catalog.js';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
// The test sources use .js specifiers for their TypeScript siblings. Resolve
// those only while loading fixtures, without a second test runner in memory.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(new URL('../tests/fixtures/', import.meta.url).href) &&
      specifier.startsWith('.') &&
      specifier.endsWith('.js')
    )
      return next(specifier.slice(0, -3) + '.ts', context);
    return next(specifier, context);
  },
});
const { modelFixture, nativeResponse, sseResponse, callItem, textItem } = await import(
  '../tests/fixtures/responses-fixtures.ts'
);
hooks.deregister();
const args = process.argv.slice(2);
const bulk = args.includes('--bulk');
const reuse = args.includes('--same-session');
const [workers = '8', iterations = '3', large] = args.filter(
  (arg) => arg !== '--bulk' && arg !== '--same-session',
);
const num = Number(workers),
  rounds = Number(iterations);
assert.ok(Number.isSafeInteger(num) && num >= 1 && Number.isSafeInteger(rounds) && rounds >= 1);
const concurrency = bulk ? 8 : num;
const temp = await mkdtemp(path.join(tmpdir(), 'saturn-team-'));
const root = large ? '/test' : path.join(temp, 'workspace');
// The generated history is bound to file:///test. Never reuse a user workspace.
await mkdir(root);
process.env.SATURN_HOME = path.join(temp, 'home');
process.env.SATURN_BENCH_KEY = 'local-bench';

let round = 0,
  active = 0,
  peak = 0,
  streams = 0,
  completedReads = 0,
  sequence = 0;
const seen = new Set(),
  finished = new Set();
const f = await modelFixture(async (body) => {
  const user = JSON.stringify(
    body.input.find((x) => x.role === 'user' && !JSON.stringify(x).includes('<environment_context>')) ??
      body.input[0],
  );
  const worker = user.match(/BENCH_WORK_(\d+)/)?.[1];
  const spawnId = 'spawn_' + round;
  const readId = 'read_' + round + '_' + worker;
  const done = (id) => body.input.some((x) => x.type === 'function_call_output' && x.call_id === id);
  const call = (name, args, id) => callItem(name, JSON.stringify(args), id);
  let items;
  if (worker !== undefined) {
    active++;
    peak = Math.max(peak, active);
    seen.add(worker);
    await sleep(bulk ? 20 : 240);
    active--;
    if (!bulk && !done(readId)) items = [call('read_file', { path: 'note.txt' }, readId)];
    else {
      if (!bulk && JSON.stringify(body.input).includes('OK_FROM_NOTE')) completedReads++;
      finished.add(worker);
      items = [textItem('FINISHED_' + worker)];
    }
  } else if (!seen.size && !done(spawnId)) {
    items = [
      call(
        'spawn_team',
        {
          reason: 'Split work',
          concurrency,
          members: Array.from({ length: num }, (_, i) => ({
            id: 'w' + i,
            parent: 'main',
            task:
              'BENCH_WORK_' +
              i +
              (bulk ? ' Inspect this module and submit concrete review findings and tests.'.repeat(17) : ''),
          })),
        },
        spawnId,
      ),
    ];
  } else items = [textItem('ALL_DONE')];
  if (body.stream) streams++;
  const response = nativeResponse(items, { id: 'resp_' + sequence++ });
  return body.stream ? { sse: true, chunks: sseResponse(response).split(/(?<=\n\n)/) } : { response };
});
const config = root + '/.saturn/config.toml';
await mkdir(root + '/.saturn');
if (large) await copyFile(large, root + '/.saturn/runtime.sqlite');
await writeFile(root + '/note.txt', 'OK_FROM_NOTE\n' + 'line\n'.repeat(2000));
await writeFile(
  config,
  formatProviderCatalog(
    parseProviderCatalog({
      version: 1,
      default_profile: 'fixture',
      workspace_tools: true,
      run_defaults: { max_model_attempts: 0 },
      modes: { 'default@1': { team: { max_concurrency: concurrency } } },
      profiles: {
        fixture: {
          provider_id: 'fixture',
          revision: '1',
          codec_version: 1,
          base_url: f.baseURL,
          model_id: 'fixed',
          credential_ref: 'env:SATURN_BENCH_KEY',
          capabilities: f.profile.models.fixed,
        },
      },
    }),
  ),
);
const send = (type, args = {}, id) => hostCommand(root, { type, ...args }, id);
const start = () => startHost(root, config, buildRuntimeHostEnv(process.env), new Set());
let h = start();
try {
  await h.ready;
  const { workspaceId } = large
    ? { workspaceId: 'workspace' }
    : await send('workspace.create', { rootUri: pathToFileURL(root).href });
  const snapshots = [];
  const createSession = () => send('session.create', { workspaceId, title: 'benchmark' });
  const shared = reuse ? await createSession() : undefined;
  for (round = 1; round <= rounds; round++) {
    peak = 0;
    streams = 0;
    completedReads = 0;
    const { sessionId } = shared ?? (await createSession());
    const t = performance.now();
    const input = {
      workspaceId,
      sessionId,
      config: { streamText: true },
      content: [{ type: 'text', text: 'BENCH_TEAM' }],
    };
    const commandId = randomUUID();
    const { runId } = await send('run.submit', { input }, commandId);
    const samples = [];
    const r = await until(
      async () => {
        const now = performance.now();
        const s = await send('run.query', { runId });
        samples.push(Math.round(performance.now() - now));
        return s;
      },
      (r) => ['completed', 'failed', 'cancelled'].includes(r.status),
      150000,
    );
    console.log(
      JSON.stringify({
        round,
        queryP95Ms: samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1],
        status: r.status,
        runMs: Math.round(performance.now() - t),
        peak,
        workers: finished.size,
        streams,
        completedReads,
        modelAttempts: r.modelAttempts,
        tools: r.toolCallsStarted,
      }),
    );
    const page = await send('session.history', { sessionId, limit: 25 });
    assert.equal(page.messages.at(-1).text, 'ALL_DONE');
    snapshots.push({ sessionId, page, runId, input, commandId });
    assert.equal(completedReads, bulk ? 0 : num);
    assert.equal(seen.size, num);
    if (!bulk) assert.ok(peak >= Math.min(num, 2));
    assert.ok(streams > 0);
    assert.equal(r.toolCallsStarted, bulk ? 1 : num + 1);
    assert.equal(r.status, 'completed');
    assert.equal(finished.size, num);
    f.requests.length = 0;
    seen.clear();
    finished.clear();
  }
  const stop = async () => {
    const t = performance.now();
    await send('host.shutdown');
    assert.equal(await h.exited, 0);
    console.log(JSON.stringify({ closeMs: Math.round(performance.now() - t) }));
  };
  await stop();
  h = start();
  await h.ready;
  for (const { sessionId, page, input, runId, commandId } of snapshots) {
    assert.deepEqual(await send('session.history', { sessionId, limit: 25, through: page.through }), page);
    assert.equal((await send('run.submit', { input }, commandId)).runId, runId);
  }
  assert.equal(f.requests.length, 0);
  await stop();
  console.log(JSON.stringify({ verifiedAfterRestart: snapshots.length }));
} finally {
  if (h.child.exitCode === null) h.child.kill();
  await h.exited;
  await f.close();
  if (large) await rm(root, { recursive: true, force: true });
  await rm(temp, { recursive: true, force: true });
}
