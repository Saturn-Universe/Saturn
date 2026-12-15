import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError, type RunId, type AgentSessionId } from '@saturn-universe/core';
import { inventory } from '@saturn-universe/storage/copy-inventory';
import { saveDeliverables, type DeliveryOwner } from '@saturn-universe/storage/deliverables';
import { sandboxDirectoryExists } from '@saturn-universe/storage/workspace-paths';
import {
  createNativeView,
  releaseNativeView,
  nativeExecutionBackend,
  probeNative,
  runnerPath,
  type NativeView,
} from './native-provider.js';

interface RecordData extends DeliveryOwner {
  readonly key: string;
  readonly readonly: boolean;
  readonly subpath?: string;
  readonly mode: string;
}
interface Lease {
  readonly owner: RecordData;
  readonly view: NativeView;
  readonly baselineHash: string;
  readonly dir: string;
}

function invalid(): never {
  throw new RuntimeError(
    'SANDBOX_UNAVAILABLE',
    'Native workspace is unavailable or belongs to a different Run',
  );
}

export function nativeSessions(
  data: string,
  mode: string,
  outputs: readonly string[],
  snapshot: (source: string, dest: string, baseline: Map<string, string>) => Promise<void>,
  limit?: number,
  workspaceRoot?: string,
) {
  const leases = new Map<AgentSessionId, Lease>();
  const pending = new Map<AgentSessionId, Promise<void>>();
  const closing = new Map<AgentSessionId, Promise<void>>();
  let bin: string | undefined;
  let activated = false;
  let checking: Promise<string> | undefined;
  const lifetime = new AbortController();
  let disposed = false;
  async function ready(signal?: AbortSignal) {
    if (!activated || disposed) invalid();
    signal?.throwIfAborted();
    // Each Host performs the OS probe once, just before the first allocation.
    // A cancelled worker must not cancel another worker's concurrent probe.
    if (!bin) {
      checking ??= probeNative(lifetime.signal).finally(() => {
        checking = undefined;
      });
      bin = await checking;
    }
    signal?.throwIfAborted();
    if (disposed) invalid();
  }
  const backend = nativeExecutionBackend((target) => {
    const lease = target?.agentSessionId && leases.get(target.agentSessionId);
    if (disposed || !bin || !lease || target?.runId !== lease.owner.runId) return invalid();
    return { bin, view: lease.view };
  });

  async function allocate(
    owner: Omit<RecordData, 'key' | 'mode'> & { agentSessionId: AgentSessionId },
    source: string | undefined,
    signal?: AbortSignal,
  ) {
    await ready(signal);
    if (disposed || !bin || closing.has(owner.agentSessionId)) invalid();
    const base = path.join(data, 'native');
    const dir = path.join(
      base,
      createHash('sha256')
        .update(JSON.stringify([owner.runId, owner.agentSessionId]))
        .digest('hex'),
    );
    const work = path.join(dir, 'work');
    const meta = path.join(dir, 'lease.json');
    if (!(await sandboxDirectoryExists(data, dir)) && limit !== undefined && workspaceRoot)
      await inventory(workspaceRoot, data, false, limit);
    await mkdir(base, { recursive: true, mode: 0o700 });
    if (!(await sandboxDirectoryExists(data, base))) invalid();
    const fresh = await mkdir(dir, { mode: 0o700 }).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
        return false;
      },
    );
    let lease: Lease;
    if (fresh) {
      const record = { ...owner, key: randomUUID().replaceAll('-', ''), mode };
      const view = { key: record.key, root: work, readonly: owner.readonly };
      const baseline = new Map<string, string>();
      let baselineHash: string;
      try {
        await createNativeView(bin, view);
        if (source) await snapshot(source, work, baseline);
        signal?.throwIfAborted();
        const encoded = JSON.stringify([...baseline]);
        baselineHash = createHash('sha256').update(encoded).digest('hex');
        await writeFile(path.join(dir, 'inputs.json'), encoded, { flag: 'wx', mode: 0o600, flush: true });
        await writeFile(meta + '.tmp', JSON.stringify({ record, baselineHash, outputs, limit }), {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        });
        await rename(meta + '.tmp', meta);
      } catch (error) {
        // This fresh directory has never been handed to an execution backend.
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
      lease = { owner: record, view, baselineHash, dir };
    } else {
      if (!(await sandboxDirectoryExists(data, work)) || !(await lstat(meta)).isFile()) invalid();
      const {
        record,
        baselineHash,
        status,
        outputs: frozen,
        limit: originalLimit,
      } = JSON.parse(await readFile(meta, 'utf8')) as {
        status?: string;
        outputs?: string[];
        limit?: number;
        record: RecordData;
        baselineHash: string;
      };
      if (
        status !== undefined ||
        (frozen !== undefined &&
          (JSON.stringify(frozen) !== JSON.stringify(outputs) || limit !== originalLimit)) ||
        !/^[a-f0-9]{32}$/.test(record.key) ||
        record.runId !== owner.runId ||
        record.sessionId !== owner.sessionId ||
        record.agentSessionId !== owner.agentSessionId ||
        record.memberId !== owner.memberId ||
        record.mode !== mode ||
        record.subpath !== owner.subpath ||
        record.readonly !== owner.readonly
      )
        invalid();
      lease = {
        owner: record,
        view: { key: record.key, root: work, readonly: record.readonly },
        dir,
        baselineHash,
      };
    }
    if (disposed || path.relative(await realpath(work), work)) invalid();
    leases.set(owner.agentSessionId, lease);
  }
  async function finish(run: string, id: AgentSessionId, status: string) {
    await pending.get(id);
    if (closing.has(id)) return closing.get(id);
    const lease = leases.get(id);
    if (!lease || lease.owner.runId !== run) return;
    leases.delete(id);
    const task = (async () => {
      const { owner, view, baselineHash, dir } = lease;
      await releaseNativeView(bin!, view);
      if (!view.readonly) {
        const closed = async (failure?: string) => {
          const temp = path.join(dir, 'closed-' + randomUUID());
          await writeFile(
            temp,
            JSON.stringify({ record: owner, baselineHash, outputs, limit, status, failure }),
            { flag: 'wx', mode: 0o600, flush: true },
          );
          await rename(temp, path.join(dir, 'held.json'));
        };
        // Mark the released view even when no space remains for a new JSON file.
        // A crash before the rename leaves the original lease recoverable.
        await rename(path.join(dir, 'lease.json'), path.join(dir, 'held.json'));
        try {
          await closed('interrupted');
          const file = path.join(dir, 'inputs.json');
          if (!(await lstat(file)).isFile()) invalid();
          const encoded = await readFile(file, 'utf8');
          if (createHash('sha256').update(encoded).digest('hex') !== baselineHash) invalid();
          const baseline = new Map<string, string>(JSON.parse(encoded));
          await saveDeliverables(data, view.root, owner, status, outputs, baseline, limit);
        } catch (error) {
          await closed((error as NodeJS.ErrnoException).code ?? 'ARTIFACT_SAVE_FAILED').catch(() => {});
          throw error;
        }
      }
      // Keep the working copy whenever publication or verification fails.
      if (!(await sandboxDirectoryExists(data, view.root))) invalid();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    })().finally(() => closing.delete(id));
    closing.set(id, task);
    return task;
  }
  return {
    backend,
    async activate(signal?: AbortSignal) {
      signal?.throwIfAborted();
      await runnerPath();
      signal?.throwIfAborted();
      activated = true;
    },
    get verified() {
      return Boolean(bin);
    },
    get(run: RunId, id: AgentSessionId) {
      const lease = leases.get(id);
      return lease?.owner.runId === run ? lease : undefined;
    },
    async ensure(
      owner: Omit<RecordData, 'key' | 'mode'> & { agentSessionId: AgentSessionId },
      source: string | undefined,
      signal?: AbortSignal,
    ) {
      const id = owner.agentSessionId;
      const task =
        pending.get(id) ??
        (leases.has(id) ? undefined : allocate(owner, source, signal).finally(() => pending.delete(id)));
      if (task) {
        pending.set(id, task);
        await task;
      }
      const current = leases.get(id)?.owner;
      if (
        !current ||
        current.runId !== owner.runId ||
        current.sessionId !== owner.sessionId ||
        current.readonly !== owner.readonly ||
        current.subpath !== owner.subpath ||
        current.memberId !== owner.memberId
      )
        invalid();
    },
    finish,
    async finishRun(run: RunId, status: string) {
      await Promise.allSettled(pending.values());
      // Bound simultaneous manifests and reads even for large teams.
      const ids = [...new Set([...leases.keys(), ...closing.keys()])];
      let failed = false;
      for (let i = 0; i < ids.length; i += 4) {
        const results = await Promise.allSettled(ids.slice(i, i + 4).map((id) => finish(run, id, status)));
        if (results.some((r) => r.status === 'rejected')) failed = true;
      }
      if (failed)
        throw new RuntimeError(
          'ARTIFACT_SAVE_FAILED',
          'Native output verification failed. The working copy was retained.',
        );
    },
    async dispose() {
      disposed = true;
      lifetime.abort();
      await Promise.allSettled([...pending.values(), ...closing.values()]);
      leases.clear();
    },
  };
}
