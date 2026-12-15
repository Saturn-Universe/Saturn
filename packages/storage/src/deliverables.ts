import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, opendir, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { artifactObjectsDirectory } from './artifacts.js';
import { sandboxDirectoryExists } from './sandbox-paths.js';

export interface DeliveryOwner {
  readonly runId: string;
  readonly sessionId?: string;
  readonly agentSessionId: string;
  readonly memberId: string;
}
export interface Delivery extends DeliveryOwner {
  readonly id: string;
  readonly status: string;
  readonly files: readonly { name: string; sha256: string; size: number }[];
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digestPattern = /^[a-f0-9]{64}$/;
function invalid(reason: string): never {
  throw new RuntimeError('ARTIFACT_INVALID', reason);
}
function segment(s: string) {
  if (
    !s ||
    s === '.' ||
    s === '..' ||
    /[\\/:*?"<>|\u0000-\u001f]|[. ]$/.test(s) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s) ||
    /^\.(?:env|saturn$|git$)/i.test(s)
  )
    invalid('Unsupported or protected output path');
  return s;
}

async function directory(root: string, dir: string) {
  if (!(await sandboxDirectoryExists(root, dir))) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await sandboxDirectoryExists(root, dir))) invalid('Invalid delivery directory');
  }
}

async function syncDirectory(dir: string) {
  if (process.platform === 'win32') return;
  const file = await open(dir, 'r');
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

// Publish immutable objects only after flushing their bytes. A losing writer
// verifies the existing object rather than replacing it.
async function publish(dir: string, write: (file: import('node:fs/promises').FileHandle) => Promise<string>) {
  const tmp = path.join(dir, '.partial-' + randomUUID());
  const file = await open(tmp, 'wx', 0o600);
  try {
    let key: string;
    try {
      key = await write(file);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(tmp, path.join(dir, key));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    await syncDirectory(dir);
    return key;
  } finally {
    await unlink(tmp);
  }
}

async function transfer(source: string, dest?: import('node:fs/promises').FileHandle, shared = false) {
  const info = await lstat(source);
  if (!info.isFile() || (!shared && info.nlink !== 1))
    invalid('Output must be a regular file without other links');
  const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const sha = createHash('sha256');
  let size = 0;
  try {
    const start = await file.stat();
    if (start.ino !== info.ino || start.dev !== info.dev || !start.isFile())
      invalid('Output identity changed');
    for await (const bytes of file.createReadStream({ autoClose: false })) {
      size += bytes.length;
      sha.update(bytes);
      if (dest) await dest.writeFile(bytes);
    }
    const end = await file.stat();
    if (
      size !== start.size ||
      end.size !== size ||
      start.mtimeMs !== end.mtimeMs ||
      start.ctimeMs !== end.ctimeMs
    )
      invalid('Output changed while being saved');
  } finally {
    await file.close();
  }
  return { sha256: sha.digest('hex'), size };
}

const objects = (data: string) => path.join(data, 'artifacts', artifactObjectsDirectory);
const receipts = (data: string) => path.join(data, 'deliveries');

export async function saveDeliverables(
  data: string,
  root: string,
  owner: DeliveryOwner,
  status: string,
  outputs: readonly string[],
  baseline?: ReadonlyMap<string, string>,
) {
  const files: Delivery['files'][number][] = [];
  const declared = new Set(outputs.map(segment));
  if (!(await sandboxDirectoryExists(root, root))) invalid('Output workspace missing');
  const dir = objects(data);
  let ready = false;
  async function walk(parent: string, relative: string) {
    for await (const entry of await opendir(parent)) {
      if (!relative && !baseline && !declared.has(entry.name)) continue;
      if (
        !declared.has((relative || entry.name).split('/')[0]!) &&
        (/^(?:\.git|\.saturn)$/i.test(entry.name) || /^\.env/i.test(entry.name) || entry.isSymbolicLink())
      )
        continue;
      const name = relative ? relative + '/' + segment(entry.name) : segment(entry.name);
      const source = path.join(parent, entry.name);
      const info = await lstat(source);
      if (info.isDirectory()) {
        await walk(source, name);
        continue;
      }
      if (!info.isFile() || info.nlink !== 1) invalid('Unsafe output; retaining workspace');
      if (baseline?.get(name) === fingerprint(info) && !declared.has(name.split('/')[0]!)) continue;
      if (files.length >= 10000) invalid('Output inventory limit reached; retaining workspace');
      if (!ready) {
        await directory(data, dir);
        ready = true;
      }
      const key = await publish(dir, async (dest) => (await transfer(source, dest)).sha256);
      const stored = await transfer(path.join(dir, key), undefined, true);
      if (stored.sha256 !== key || stored.size !== info.size)
        invalid('Stored output did not pass verification');
      files.push({ name, ...stored });
    }
  }
  await walk(root, '');
  if (!files.length) return undefined;
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const body = JSON.stringify({
    runId: owner.runId,
    sessionId: owner.sessionId,
    agentSessionId: owner.agentSessionId,
    memberId: owner.memberId,
    status,
    files,
  });
  const id = hash(body);
  await directory(data, receipts(data));
  await publish(receipts(data), async (f) => {
    await f.writeFile(body);
    return id + '.json';
  });
  await readDelivery(data, id);
  return id;
}

export function fingerprint(info: import('node:fs').Stats) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

export async function readDelivery(data: string, id: string): Promise<Delivery> {
  if (!digestPattern.test(id) || !(await sandboxDirectoryExists(data, receipts(data))))
    invalid('Invalid delivery ID');
  const filename = path.join(receipts(data), id + '.json');
  if (!(await lstat(filename)).isFile()) invalid('Invalid receipt');
  const body = await readFile(filename, 'utf8');
  if (hash(body) !== id) invalid('Receipt digest mismatch');
  const record = JSON.parse(body) as Delivery;
  if (!Array.isArray(record.files)) invalid('Invalid receipt');
  for (const f of record.files) {
    if (!digestPattern.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0)
      invalid('Invalid file reference');
    f.name.split('/').forEach(segment);
  }
  return { ...record, id };
}

// Browsers can explicitly request partial results. Storage accounting and
// other callers must still fail if a receipt is unreadable.
export async function* listDeliveries(data: string, onInvalid?: () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!(await sandboxDirectoryExists(data, receipts(data)))) return;
  for await (const entry of await opendir(receipts(data))) {
    signal?.throwIfAborted();
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    let receipt: Delivery;
    try {
      receipt = await readDelivery(data, entry.name.slice(0, -5));
    } catch (error) {
      if (!onInvalid || !(error instanceof RuntimeError && error.code === 'ARTIFACT_INVALID')) throw error;
      onInvalid();
      continue;
    }
    yield receipt;
  }
}

// Rescue one explicitly selected file even when the input index or receipt is
// damaged. This never publishes a receipt, acknowledges a hold or edits the copy.
export async function recoverWorkingFile(work: string, relative: string, destination: string) {
  const parts = relative.split('/').map(segment);
  const source = path.join(work, ...parts);
  if (!(await sandboxDirectoryExists(work, path.dirname(source)))) invalid('Working directory unavailable');
  const target = path.resolve(destination);
  if (!(await sandboxDirectoryExists(path.parse(target).root, path.dirname(target))))
    invalid('Invalid destination');
  const sourceRoot = await realpath(work);
  const output = path.join(await realpath(path.dirname(target)), path.basename(target));
  const diff = path.relative(sourceRoot, output);
  if (!path.isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + path.sep))
    invalid('Choose a destination outside the copy');
  const stat = await lstat(source);
  if (!stat.isFile() || stat.nlink !== 1) invalid('Expected a single regular file');
  await mkdir(target, { mode: 0o700 });
  const final = path.join(target, ...parts);
  await directory(target, path.dirname(final));
  const tmp = path.join(target, '.recover-' + randomUUID());
  const handle = await open(tmp, 'wx', 0o600);
  try {
    let file;
    try {
      file = await transfer(source, handle);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const check = await transfer(tmp);
    if (
      file.sha256 !== check.sha256 ||
      file.size !== check.size ||
      fingerprint(stat) !== fingerprint(await lstat(source))
    )
      invalid('Recovery verification failed');
    await link(tmp, final);
    await syncDirectory(path.dirname(final));
    return { name: relative, ...file };
  } finally {
    await unlink(tmp);
  }
}

// Export only into a new directory. Never overwrite a user file or follow a link.
export async function verifyDelivery(data: string, id: string, destination?: string) {
  const receipt = await readDelivery(data, id);
  if (!(await sandboxDirectoryExists(data, objects(data)))) invalid('Missing output store');
  const check = async (f: Delivery['files'][number], out?: import('node:fs/promises').FileHandle) => {
    const actual = await transfer(path.join(objects(data), f.sha256), out, true);
    if (actual.sha256 !== f.sha256 || actual.size !== f.size) invalid('Missing or corrupt output');
  };
  for (const f of receipt.files) await check(f);
  if (destination) {
    const target = path.resolve(destination);
    if (!(await sandboxDirectoryExists(path.parse(target).root, path.dirname(target))))
      invalid('Export parent must be a real directory');
    await mkdir(target, { mode: 0o700 });
    for (const f of receipt.files) {
      const dest = path.join(target, ...f.name.split('/'));
      await directory(target, path.dirname(dest));
      const file = await open(dest, 'wx', 0o600);
      try {
        await check(f, file);
        await file.sync();
      } finally {
        await file.close();
      }
    }
  }
  return receipt;
}
