import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (process.argv.length !== 3) throw new Error('Usage: node scripts/verify-release-compat.mjs EXTRACTED_DIR');

const release = path.resolve(process.argv[2]);
const launcher = path.join(release, 'saturn.mjs');
const load = (name) =>
  import(
    pathToFileURL(path.join(release, 'node_modules', '@saturn-universe', name, 'dist', 'index.js')).href
  );
const Database = createRequire(launcher)('better-sqlite3');
const { openSqliteStore, workspaceDataDir } = await load('storage');
const { createCommandHandler } = await load('runtime');
const { canonicalJson } = await load('core');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const database = (workspace) => path.join(workspaceDataDir(workspace), 'runtime.sqlite');
const open = (workspace) => openSqliteStore({ filename: database(workspace), instanceId: randomUUID() });
const root = await mkdtemp(path.join(tmpdir(), 'saturn-release-compat-'));
process.env.SATURN_HOME = path.join(root, 'home');

function run(action, workspace, backup, expectedError) {
  const input = spawnSync(process.execPath, [launcher, action, workspace, backup], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (input.error) throw input.error;
  if (expectedError) {
    assert.notEqual(input.status, 0, `${action} should report ${expectedError}`);
    assert.equal(input.stderr.trim(), expectedError);
    return;
  }
  assert.equal(input.status, 0, `${action}: ${input.stderr}`);
  return JSON.parse(input.stdout);
}

function inspect(filename) {
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    return {
      migrations: db.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all(),
      events: db.prepare('SELECT * FROM events ORDER BY position').safeIntegers().all(),
    };
  } finally {
    db.close();
  }
}

async function verifyRetiredDatabase() {
  const legacyWorkspace = path.join(root, 'legacy');
  const filename = path.join(legacyWorkspace, '.saturn', 'runtime.sqlite');
  await mkdir(path.dirname(filename), { recursive: true });
  const fixture = new URL('../packages/storage/test/fixtures/projection-v4/backup.sqlite', import.meta.url);
  await copyFile(fixture, filename);
  const originalBytes = await readFile(filename);
  const original = inspect(filename);
  assert.deepEqual(
    original.migrations.map(({ version }) => version),
    [1],
  );
  assert.ok(original.events.length);

  const backup = path.join(root, 'legacy-backup', 'runtime.sqlite');
  run('backup', legacyWorkspace, backup, 'MIGRATION_REQUIRED');
  for (const suffix of ['', '.artifacts', '.complete', '.manifest.json'])
    assert.equal(existsSync(backup + suffix), false);
  assert.deepEqual(await readFile(filename), originalBytes);
  assert.deepEqual(inspect(filename), original);

  const restoredWorkspace = path.join(root, 'legacy-restored');
  await mkdir(restoredWorkspace);
  run('restore', restoredWorkspace, fileURLToPath(fixture), 'MIGRATION_REQUIRED');
  assert.equal(existsSync(database(restoredWorkspace)), false);
}

async function createArtifactRun(workspace, bytes) {
  const store = await open(workspace);
  try {
    const rootUri = pathToFileURL(workspace).href;
    const handler = createCommandHandler({
      commit: store,
      reader: store,
      receipt: (id, digest) => store.receipt(id, digest),
      hash: (value) => sha256(canonicalJson(value)),
      id: randomUUID,
      now: () => new Date().toISOString(),
      epoch: store.epoch,
      rootUri,
    });
    const { workspaceId } = await handler.handle(randomUUID(), { type: 'workspace.create', rootUri });
    const { sessionId } = await handler.handle(randomUUID(), {
      type: 'session.create',
      workspaceId,
      title: 'Artifact compatibility',
    });
    const artifact = await store.artifactStore.put(bytes, 'application/octet-stream');
    const { runId } = await handler.handle(randomUUID(), {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        content: [{ type: 'file', artifact, name: 'compatibility.bin' }],
        config: {
          modeRef: 'default',
          model: { providerId: 'fixture', profileRef: 'fixture@1', modelId: 'fixed' },
          policyVersion: '1',
          toolSetVersion: '1',
          responses: { storage: 'local_stateless' },
          limits: {
            maxModelAttempts: 1,
            maxToolCalls: 1,
            maxSteps: 1,
            maxTotalTokens: 1000,
            wallTimeMs: 10000,
            modelTimeoutMs: 1000,
            toolTimeoutMs: 1000,
            maxParallelTools: 1,
          },
          retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 1, maxDelayMs: 1 },
        },
      },
    });
    return { artifact, runId };
  } finally {
    await store.close();
  }
}

async function verifyArtifactBackup() {
  const workspace = path.join(root, 'artifact');
  await mkdir(workspace);
  const bytes = Uint8Array.from([0, 1, 127, 128, 255]);
  const { artifact, runId } = await createArtifactRun(workspace, bytes);
  const backup = path.join(root, 'artifact-backup', 'runtime.sqlite');
  const { through } = run('backup', workspace, backup);
  const manifest = JSON.parse(await readFile(backup + '.manifest.json', 'utf8'));
  assert.equal(manifest.artifactCoverage, 'complete');
  assert.equal(manifest.artifacts.length, 1);
  const bundledPath = manifest.artifacts[0].path;
  assert.equal(bundledPath, `artifacts/sha256/${artifact.sha256}`);
  const bundled = path.join(backup + '.artifacts', ...bundledPath.split('/'));
  assert.deepEqual(await readFile(bundled), Buffer.from(bytes));

  const restoredWorkspace = path.join(root, 'artifact-restored');
  await mkdir(restoredWorkspace);
  assert.equal(run('restore', restoredWorkspace, backup).artifactCoverage, 'complete');
  const restored = await open(restoredWorkspace);
  try {
    assert.equal(await restored.head(), through);
    assert.deepEqual(await restored.artifactStore.read(artifact), bytes);
    const events = await restored.readRunPage(runId, '0', through, 100);
    const input = events.find(({ type }) => type === 'message.user.added');
    assert.deepEqual(input?.payload.message.content[0].artifact, artifact);
  } finally {
    await restored.close();
  }

  await unlink(bundled);
  const failedRestore = path.join(root, 'missing-bundle-object');
  await mkdir(failedRestore);
  run('restore', failedRestore, backup, 'ARTIFACT_NOT_FOUND');
  assert.equal(existsSync(database(failedRestore)), false);
  assert.equal(existsSync(path.join(workspaceDataDir(failedRestore), 'artifacts')), false);

  await unlink(path.join(workspaceDataDir(workspace), 'artifacts', 'sha256', artifact.sha256));
  const failedBackup = path.join(root, 'missing-source-object', 'runtime.sqlite');
  run('backup', workspace, failedBackup, 'ARTIFACT_NOT_FOUND');
  for (const suffix of ['', '.artifacts', '.complete', '.manifest.json'])
    assert.equal(existsSync(failedBackup + suffix), false);
}

try {
  await verifyRetiredDatabase();
  await verifyArtifactBackup();
  console.log(
    JSON.stringify({ retiredDatabaseRejected: true, artifacts: true, missingArtifactRejected: true }),
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
