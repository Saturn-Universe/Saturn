import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { saturnHomeDir } from '@saturn-universe/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeError, canonicalJson } from '@saturn-universe/core';
import type { ArtifactStore, ToolContext } from '@saturn-universe/core';
import type { SandboxJob, SandboxJobDefinition } from '@saturn-universe/plugin-sdk';
import { assertSandboxPathContained } from '@saturn-universe/tools';
import type { ProcessManager } from '@saturn-universe/tools';
import type { SandboxManager } from './sandbox-manager.js';
import { resolvePluginSessionPaths } from './session-paths.js';

type JobOwner = Pick<ToolContext, 'workspaceId' | 'sessionId' | 'runId' | 'agentSessionId' | 'agentId'>;
type JobContext = JobOwner & Pick<ToolContext, 'signal'>;

interface JobServices {
  root: string;
  processes: ProcessManager;
  artifacts: ArtifactStore;
  deliveries?: ReturnType<typeof createSandboxJobDeliveries>;
  sandbox(context: JobContext): ReturnType<SandboxManager['jobSandbox']>;
}
type Output = SandboxJobDefinition['outputs'][number];
type FileReceipt = { path: string; byteLength: number; sha256: string };
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const jobHandle = /^[a-f0-9]{64}$/u;

async function jobDataDirectory(root: string): Promise<{ configured: string; verified: string }> {
  const canonicalRoot = await realpath(root);
  const configured = workspaceDataDir(canonicalRoot);
  const anchor = configured === path.join(canonicalRoot, '.saturn') ? canonicalRoot : saturnHomeDir();
  const relative = path.relative(anchor, configured);
  const canonicalAnchor = await realpath(anchor);
  const verified = await assertSandboxPathContained(canonicalAnchor, relative);
  if (path.relative(path.join(canonicalAnchor, relative), verified))
    throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Redirected workspace data directory');
  return { configured, verified };
}

export function createSandboxJobDeliveries(root: string) {
  const publishers = new Map<string, (context: JobContext, handle: string) => Promise<unknown>>();
  async function runDirectory(runId: JobOwner['runId']) {
    const { verified } = await jobDataDirectory(root);
    const relative = path.join('pending-job-outputs', digest(runId));
    try {
      const actual = await assertSandboxPathContained(verified, relative);
      const expected = path.join(verified, relative);
      if (path.relative(expected, actual))
        throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Redirected sandbox job delivery directory');
      return actual;
    } catch (error) {
      // A workspace with no state directory cannot have pending deliveries.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path.join(verified, relative);
      throw error;
    }
  }

  return {
    register(key: string, publish: (context: JobContext, handle: string) => Promise<unknown>) {
      publishers.set(key, publish);
    },
    async remember(runId: JobOwner['runId'], handle: string, key: string) {
      const directory = await runDirectory(runId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(directory, `${handle}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, key + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temporary, path.join(directory, handle));
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async published(runId: JobOwner['runId'], handle: string) {
      const directory = await runDirectory(runId);
      await rm(path.join(directory, handle), { force: true });
    },
    async pending(runId: JobOwner['runId']) {
      try {
        const directory = await runDirectory(runId);
        return (await readdir(directory)).filter((name) => jobHandle.test(name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
    async collect(context: JobContext, handle: string) {
      const directory = await runDirectory(context.runId);
      const marker = path.join(directory, handle);
      if (path.relative(marker, await assertSandboxPathContained(directory, handle)))
        throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Redirected sandbox job delivery record');
      let key: string;
      try {
        const record = await open(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await record.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size !== 65)
            throw new RuntimeError('JOB_EXPORT_FAILED', 'Invalid pending sandbox job delivery record');
          const bytes = Buffer.alloc(65);
          const { bytesRead } = await record.read(bytes);
          key = bytes.subarray(0, bytesRead).toString('utf8').trim();
        } finally {
          await record.close();
        }
      } catch (error) {
        // Explicit publication may have completed after the pending records were listed.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      const publish = publishers.get(key);
      if (!publish)
        throw new RuntimeError('INVALID_PLUGIN_JOB', 'Pending sandbox job declaration is unavailable');
      await publish(context, handle);
    },
  };
}

// Open and verify the same descriptor inside the container. The Host never follows
// sandbox-controlled filesystem paths, even if a parent directory changes concurrently.
const readOutput = [
  'test -f "$1" && exec 3<"$1" || exit 1',
  'test -f /proc/self/fd/3 && test "$(readlink /proc/self/fd/3)" = "$1" || exit 1',
  'exec cat <&3',
].join('\n');

async function copyOutput(
  sandbox: ReturnType<JobServices['sandbox']>,
  workdir: string,
  output: Output,
  directory: string,
  signal: AbortSignal,
): Promise<FileReceipt> {
  const destination = path.join(directory, output.path);
  await mkdir(path.dirname(destination), { recursive: true });
  signal.throwIfAborted();
  const child = sandbox.runner.spawnExec(
    sandbox.session.containerId,
    ['/bin/sh', '-c', readOutput, '--', path.posix.join(workdir, output.path)],
    sandbox.session.containerWorkDir,
    signal,
  );
  const exited = once(child, 'close').then(
    ([code]) => code,
    () => null,
  );
  child.stderr?.resume();
  let byteLength = 0;
  const hash = createHash('sha256');
  try {
    if (!child.stdout) throw new RuntimeError('JOB_EXPORT_FAILED', 'Missing container output stream');
    await pipeline(
      child.stdout,
      async function* (source) {
        for await (const chunk of source) {
          byteLength += chunk.length;
          if (byteLength > output.maxBytes) throw new RuntimeError('JOB_OUTPUT_LIMIT', output.path);
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    if ((await exited) !== 0)
      throw new RuntimeError('JOB_EXPORT_FAILED', `Unable to read declared output: ${output.path}`);
    return { path: output.path, byteLength, sha256: hash.digest('hex') };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

function validateDefinition(job: SandboxJobDefinition) {
  const invalid = () => {
    throw new RuntimeError('INVALID_PLUGIN_JOB', 'Invalid fixed sandbox job declaration');
  };
  if (
    !/^[a-z][a-z0-9_-]{0,63}$/u.test(job.id) ||
    !path.posix.isAbsolute(job.program) ||
    path.posix.normalize(job.program) !== job.program ||
    /[\\\0\r\n]/u.test(job.program) ||
    job.program.startsWith('/workspace/') ||
    job.program.startsWith('/readonly/') ||
    job.program.startsWith('/tmp/')
  )
    invalid();
  if (
    job.args !== undefined &&
    (!Array.isArray(job.args) || job.args.some((arg) => typeof arg !== 'string' || arg.includes('\0')))
  )
    invalid();
  if (
    job.timeoutMs !== undefined &&
    (!Number.isInteger(job.timeoutMs) || job.timeoutMs < 1 || job.timeoutMs > 86400000)
  )
    invalid();
  if (!Array.isArray(job.outputs)) invalid();
  const paths = new Set<string>();
  for (const output of job.outputs) {
    const segments = output.path.split('/');
    if (
      segments.some(
        (s: string) =>
          !s ||
          /[<>:"\\|?*\u0000-\u001f]/u.test(s) ||
          /[. ]$/u.test(s) ||
          /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(s),
      ) ||
      !Number.isSafeInteger(output.maxBytes) ||
      output.maxBytes < 0
    )
      invalid();
    const name = output.path.normalize('NFC').toLowerCase();
    if ([...paths].some((p) => p === name || p.startsWith(name + '/') || name.startsWith(p + '/'))) invalid();
    paths.add(name);
  }
}

export function defineSandboxJob(
  pluginId: string,
  definition: SandboxJobDefinition,
  services: JobServices,
): SandboxJob {
  const job = structuredClone(definition);
  validateDefinition(job);
  const deliveries = job.outputs.length ? services.deliveries : undefined;
  const key = digest([pluginId, job]);
  const scope = (ctx: JobOwner) => ({
    workspaceId: ctx.workspaceId,
    runId: ctx.runId,
    agentId: digest([ctx.sessionId, ctx.agentSessionId, ctx.agentId, pluginId, job]),
  });
  const directoryName = (handle: string) => '.saturn-job-' + handle;
  async function find(ctx: JobOwner, handle: string) {
    if (!jobHandle.test(handle)) throw new RuntimeError('PROCESS_NOT_FOUND', 'Invalid sandbox job handle');
    const state = await services.processes.reconcile(handle, scope(ctx));
    if (!state) throw new RuntimeError('PROCESS_NOT_FOUND', 'Unknown sandbox job in this scope');
    return state;
  }
  deliveries?.register(key, publish);
  return {
    async start(ctx) {
      const handle = digest([scope(ctx), ctx.executionKey]);
      const previous = await services.processes.reconcile(handle, scope(ctx));
      if (previous) return { handle, state: previous };
      const { session, runner } = services.sandbox(ctx);
      const input = runner.buildExecProcessInput(
        session.containerId,
        session.containerWorkDir,
        {
          program: '/bin/sh',
          args: [
            '-c',
            'mkdir -m 700 -- "$1" && cd -- "$1" && shift && exec "$@"',
            '--',
            directoryName(handle),
            job.program,
            ...(job.args ?? []),
          ],
          cwd: session.containerWorkDir,
          ...(job.timeoutMs !== undefined ? { timeoutMs: job.timeoutMs } : {}),
        },
        handle,
      );
      await deliveries?.remember(ctx.runId, handle, key);
      ctx.signal.throwIfAborted();
      const state = await services.processes.start(input, scope(ctx), handle, ctx.signal);
      return { handle, state };
    },
    async read(ctx, handle, offsets) {
      const state = await find(ctx, handle);
      return services.processes.read(state.processId, scope(ctx), offsets, ctx.signal);
    },
    async stop(ctx, handle) {
      const state = await find(ctx, handle);
      return services.processes.stop(state.processId, scope(ctx));
    },
    publish,
  };
  async function publish(ctx: JobContext, handle: string) {
    const state = await find(ctx, handle);
    if (state.status !== 'exited' || state.exitCode !== 0 || state.stopReason || state.startError)
      throw new RuntimeError('JOB_NOT_SUCCESSFUL', 'Only a successfully completed job can publish outputs');
    const paths = resolvePluginSessionPaths(services.root, ctx.sessionId, pluginId);
    const { configured: configuredDir, verified: dataDir } = await jobDataDirectory(services.root);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const parent = await assertSandboxPathContained(
      dataDir,
      path.join(path.relative(configuredDir, paths.pluginDataDir), 'jobs'),
    );
    const dest = path.join(parent, handle);
    const manifestPath = await assertSandboxPathContained(dataDir, path.join(dest, 'manifest.json'));
    async function receipt(verifyFiles: boolean) {
      const bytes = await readFile(manifestPath);
      const saved = JSON.parse(bytes.toString('utf8')) as { handle: string; files: FileReceipt[] };
      if (saved.handle !== handle || !Array.isArray(saved.files) || saved.files.length !== job.outputs.length)
        throw new RuntimeError('JOB_OUTPUT_CORRUPT', 'Published job manifest does not match the declaration');
      const directory = path.join(dest, 'files');
      if (verifyFiles) {
        for (const [index, declared] of job.outputs.entries()) {
          const file = saved.files[index];
          if (!file || file.path !== declared.path)
            throw new RuntimeError('JOB_OUTPUT_CORRUPT', declared.path);
          const actualPath = await assertSandboxPathContained(directory, path.join(directory, declared.path));
          const hash = createHash('sha256');
          let size = 0;
          for await (const chunk of createReadStream(actualPath, { signal: ctx.signal })) {
            size += chunk.length;
            if (size > declared.maxBytes) throw new RuntimeError('JOB_OUTPUT_CORRUPT', declared.path);
            hash.update(chunk);
          }
          if (size !== file.byteLength || hash.digest('hex') !== file.sha256)
            throw new RuntimeError('JOB_OUTPUT_CORRUPT', declared.path);
        }
      }
      const manifest = await services.artifacts.put(bytes, 'application/json');
      await deliveries?.published(ctx.runId, handle);
      return { directory, manifest, files: saved.files };
    }
    try {
      return await receipt(true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const sandbox = services.sandbox(ctx);
    if (
      !state.terminationConfirmed &&
      !(await services.processes.stop(state.processId, scope(ctx))).terminationConfirmed
    )
      throw new RuntimeError('JOB_NOT_SUCCESSFUL', 'Container process cleanup was not confirmed');
    const workdir = path.posix.join(sandbox.session.containerWorkDir, directoryName(handle));
    await mkdir(parent, { recursive: true });
    const temp = await mkdtemp(path.join(parent, '.publishing-'));
    try {
      const directory = path.join(temp, 'files');
      await mkdir(directory);
      const files: FileReceipt[] = [];
      for (const output of job.outputs)
        files.push(await copyOutput(sandbox, workdir, output, directory, ctx.signal));
      await writeFile(
        path.join(temp, 'manifest.json'),
        JSON.stringify({
          runId: ctx.runId,
          pluginId,
          jobId: job.id,
          handle,
          processId: state.processId,
          files,
        }) + '\n',
        { flag: 'wx' },
      );
      for (let attempt = 0; ; attempt++) {
        ctx.signal.throwIfAborted();
        try {
          await rename(temp, dest);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const busy =
            process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES');
          if (!busy && code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error;
          // A concurrent publisher wins only if its complete output verifies.
          try {
            return await receipt(true);
          } catch (existingError) {
            if ((existingError as NodeJS.ErrnoException).code !== 'ENOENT') throw existingError;
            // An open file under the staging directory can block Windows rename.
            if (!busy || attempt >= 5) throw error;
            await delay(20 * 2 ** attempt, undefined, { signal: ctx.signal });
          }
        }
      }
      return await receipt(false);
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
}
