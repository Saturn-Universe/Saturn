import { createHash } from 'node:crypto';
import { lstat, opendir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { listDeliveries, recoverWorkingFile, verifyDelivery } from '@saturn-universe/storage/deliverables';
import {
  projectSandboxesDir,
  resolveSandboxWorkDir,
  sandboxDirectoryExists,
  workspaceDataDir,
} from '@saturn-universe/storage/workspace-paths';
import { UsageError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';

const safe = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
const size = (n: number) =>
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';

async function* directories(anchor: string, name: string) {
  if (!(await sandboxDirectoryExists(anchor, name))) return;
  for await (const entry of await opendir(name)) if (entry.isDirectory()) yield path.join(name, entry.name);
}

// Inventory is explicitly requested. Inspect metadata and root identities only,
// never infer ownership from a filename or start a Host to enumerate old data.
async function inventory(root: string, data: string) {
  const known = new Set<string>();
  interface Copy {
    location: string;
    state: string;
    sessionId?: string;
    runId?: string;
    memberId?: string;
    copyId?: string;
  }
  const rows: Copy[] = [];
  function owner(record: Record<string, unknown>) {
    return Object.fromEntries(
      ['sessionId', 'runId', 'memberId']
        .filter((k) => typeof record[k] === 'string')
        .map((k) => [k, record[k] as string]),
    );
  }
  async function identity(location: string) {
    const info = await lstat(location, { bigint: true });
    if (!info.isDirectory()) throw new Error();
    return createHash('sha256')
      .update(JSON.stringify([location, String(info.dev), String(info.ino), String(info.birthtimeNs)]))
      .digest('hex')
      .slice(0, 24);
  }
  async function inspect(member: string) {
    try {
      const meta = path.join(member, 'meta.json');
      const st = await lstat(meta);
      if (!st.isFile() || st.size > 1024 * 1024) throw new Error();
      const record = JSON.parse(await readFile(meta, 'utf8'));
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error();
      const location = resolveSandboxWorkDir(root, data, member, record);
      known.add(location);
      const exists = await sandboxDirectoryExists(record.workLocation === 'project' ? root : data, location);
      rows.push({
        location,
        ...owner(record),
        ...(exists ? { copyId: await identity(location) } : {}),
        state: !exists ? 'missing' : record.outputState === 'pending' ? 'pending' : 'present',
      });
    } catch {
      rows.push({ location: member, state: 'unverified' });
    }
  }
  async function containers(dir: string) {
    for await (const run of directories(data, dir)) {
      const main = path.join(run, 'main');
      if (await sandboxDirectoryExists(data, main)) await inspect(main);
      for await (const worker of directories(data, path.join(run, 'workers'))) await inspect(worker);
    }
  }
  await containers(path.join(data, 'sandboxes'));
  for await (const session of directories(data, path.join(data, 'sessions')))
    await containers(path.join(session, 'sandboxes'));
  for await (const slot of directories(data, path.join(data, 'native'))) {
    const location = path.join(slot, 'work');
    try {
      const meta = path.join(slot, 'lease.json');
      const st = await lstat(meta);
      if (!st.isFile() || st.size > 1024 * 1024) throw new Error();
      const { record } = JSON.parse(await readFile(meta, 'utf8'));
      if (
        !record ||
        typeof record.runId !== 'string' ||
        typeof record.agentSessionId !== 'string' ||
        createHash('sha256')
          .update(JSON.stringify([record.runId, record.agentSessionId]))
          .digest('hex') !== path.basename(slot)
      )
        throw new Error();
      const exists = await sandboxDirectoryExists(data, location);
      rows.push({
        location,
        ...owner(record),
        ...(exists ? { copyId: await identity(location) } : {}),
        state: exists ? 'pending' : 'missing',
      });
    } catch {
      rows.push({ location, state: 'unverified' });
    }
  }
  for await (const slot of directories(root, projectSandboxesDir(root))) {
    const location = path.join(slot, 'work');
    if (!known.has(location)) rows.push({ location, state: 'unassigned' });
  }
  return rows;
}

export async function runArtifacts(args: string[], root: string) {
  const usage = () => new UsageError(topicHelp('artifacts'));
  const parsed = (() => {
    try {
      return parseArgs({
        args,
        allowPositionals: true,
        options: {
          json: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
          session: { type: 'string' },
          member: { type: 'string' },
          run: { type: 'string' },
          limit: { type: 'string' },
          offset: { type: 'string' },
          to: { type: 'string' },
          file: { type: 'string' },
        },
      });
    } catch {
      throw usage();
    }
  })();
  const {
    values: v,
    positionals: [action = 'list', id, ...extra],
  } = parsed;
  if (v.help || action === 'help') {
    process.stdout.write(topicHelp('artifacts') + '\n');
    return;
  }
  const output = (result: unknown, lines: string[]) =>
    process.stdout.write(
      v.json ? JSON.stringify({ ok: true, result }) + '\n' : lines.map(safe).join('\n') + '\n',
    );
  if (
    extra.length ||
    (v.to !== undefined && action !== 'export' && action !== 'recover') ||
    (v.file !== undefined && action !== 'recover') ||
    [v.run, v.member].some(
      (value) => value !== undefined && (!value || !['inventory', 'recover'].includes(action)),
    ) ||
    (v.session !== undefined && (!v.session || !['list', 'inventory', 'recover'].includes(action))) ||
    (action !== 'list' && (v.offset !== undefined || v.limit !== undefined))
  )
    throw usage();
  const data = workspaceDataDir(root);
  if (action === 'export' || action === 'verify') {
    if (!id || !/^[a-f0-9]{64}$/.test(id) || (action === 'export' && !v.to)) throw usage();
    try {
      const receipt = await verifyDelivery(data, id, v.to ? path.resolve(root, v.to) : undefined);
      output(receipt, [
        '  ✓ ' + receipt.files.length + ' 个文件已校验' + (v.to ? ' · ' + v.to : ''),
        ...receipt.files.map((f) => '    ' + f.name + '   ' + size(f.size)),
      ]);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST')
        throw new UsageError('导出目录已存在，请指定一个新目录。');
      throw new UsageError('无法完成校验或导出。请检查成果 ID、文件完整性与目标目录。');
    }
    return;
  }
  if (action === 'recover' || action === 'inventory') {
    if (action === 'inventory' && id) throw usage();
    const rows = (await inventory(root, data)).filter(
      (row) =>
        (!v.session || row.sessionId === v.session) &&
        (!v.run || row.runId === v.run) &&
        (!v.member || row.memberId === v.member),
    );
    if (action === 'recover') {
      if (!id || !/^[a-f0-9]{24}$/.test(id) || !v.file || !v.to) throw usage();
      const candidates = rows.filter((row) => row.copyId === id);
      if (candidates.length !== 1)
        throw new UsageError('无法确认工作副本，请重新运行 saturn artifacts inventory。');
      try {
        const result = await recoverWorkingFile(candidates[0]!.location, v.file, path.resolve(root, v.to));
        output(result, [
          '  ✓ 已复制并校验 ' + result.name + ' · ' + size(result.size),
          '    ' + result.sha256,
          '    原副本与清理保护保持不变。',
        ]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new UsageError('恢复目录已存在，请指定一个新目录。');
        throw new UsageError('未能取回文件。请检查相对路径和目标目录，确认文件已停止写入。原副本已保留。');
      }
      return;
    }
    output(rows, [
      '  工作副本 · ' + rows.length + '   目录存在不代表原件已保存',
      ...rows.flatMap((r) => [
        '    ' +
          r.state.padEnd(12) +
          [r.copyId, r.sessionId, r.memberId, r.runId].filter(Boolean).join(' · '),
        '    ' + r.location,
      ]),
      ...(rows.some((r) => r.copyId)
        ? ['  取回文件  saturn artifacts recover <副本 ID> --file <相对路径> --to <新目录>']
        : []),
    ]);
    return;
  }
  if (id) throw usage();
  if (action === 'usage') {
    let logical = 0,
      stored = 0,
      count = 0;
    const seen = new Set<string>();
    for await (const r of listDeliveries(data))
      for (const f of r.files) {
        count++;
        logical += f.size;
        if (!seen.has(f.sha256)) {
          seen.add(f.sha256);
          stored += f.size;
        }
      }
    output({ files: count, objects: seen.size, logicalBytes: logical, uniqueBytes: stored }, [
      '  ' + count + ' 个文件 · ' + size(logical) + '   去重后 ' + size(stored),
    ]);
    return;
  }
  if (action !== 'list') throw usage();
  const limit = Number(v.limit ?? 20),
    offset = Number(v.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw usage();
  const page = await deliveryPage(data, v.session, offset, limit);
  output(page, deliveryLines(page));
}

async function deliveryPage(
  data: string,
  session: string | undefined,
  offset: number,
  limit: number,
  signal?: AbortSignal,
) {
  const rows = [];
  let scanned = 0;
  let partial = false;
  for await (const r of listDeliveries(
    data,
    () => {
      partial = true;
    },
    signal,
  )) {
    if (session && r.sessionId !== session) continue;
    if (scanned++ < offset) continue;
    if (rows.length === limit) break;
    const { files, ...owner } = r;
    rows.push({ ...owner, files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
  }
  const next = scanned > offset + limit ? offset + limit : undefined;
  return { items: rows, nextOffset: next, ...(partial ? { partial } : {}) };
}

function deliveryLines({ items: rows, nextOffset: next, partial }: Awaited<ReturnType<typeof deliveryPage>>) {
  const lines = rows.length
    ? [
        '  已保存的成果',
        ...rows.flatMap((r) => [
          '  ' + r.memberId + ' · ' + r.status + ' · ' + r.files + ' 个文件 · ' + size(r.bytes),
          '    Run ' + r.runId,
          '    ' + r.id,
        ]),
        ...(next ? ['  下一页  --offset ' + next] : []),
      ]
    : partial
      ? []
      : ['  暂无已保存的成果。用 saturn artifacts inventory 检查工作副本。'];
  if (partial)
    lines.push('  部分成果记录校验失败，列表可能不完整。请用 saturn artifacts inventory 检查工作副本。');
  return lines;
}
export async function sessionDeliverySummary(
  root: string,
  session: string,
  offset: number,
  signal?: AbortSignal,
) {
  const page = await deliveryPage(workspaceDataDir(root), session, offset, 5, signal);
  const lines = deliveryLines({ ...page, nextOffset: undefined });
  if (page.nextOffset !== undefined) lines.push('  下一页  /artifacts ' + page.nextOffset);
  if (page.items.length) lines.push('', '  导出到新目录  saturn artifacts export <id> --to recovered');
  return lines.map(safe).join('\n');
}
