import { lstat, opendir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { listDeliveries, verifyDelivery } from '@saturn-universe/storage/deliverables';
import {
  projectSandboxesDir,
  resolveSandboxWorkDir,
  sandboxDirectoryExists,
  workspaceDataDir,
} from '@saturn-universe/storage/workspace-paths';
import { UsageError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';

const safe = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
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
  const rows: { location: string; state: string }[] = [];
  async function inspect(member: string) {
    try {
      const meta = path.join(member, 'meta.json');
      if (!(await lstat(meta)).isFile()) throw new Error();
      const record = JSON.parse(await readFile(meta, 'utf8'));
      const location = resolveSandboxWorkDir(root, data, member, record);
      known.add(location);
      const exists = await sandboxDirectoryExists(record.workLocation === 'project' ? root : data, location);
      rows.push({
        location,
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
    rows.push({ location, state: (await sandboxDirectoryExists(data, location)) ? 'pending' : 'missing' });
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
          limit: { type: 'string' },
          offset: { type: 'string' },
          to: { type: 'string' },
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
    (v.to !== undefined && action !== 'export') ||
    (action !== 'list' && (v.session !== undefined || v.offset !== undefined || v.limit !== undefined))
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
  if (id) throw usage();
  if (action === 'inventory') {
    const rows = await inventory(root, data);
    output(rows, [
      '  工作副本 · ' + rows.length + '   目录存在不代表原件已保存',
      ...rows.map((r) => '    ' + r.state.padEnd(12) + r.location),
    ]);
    return;
  }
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
  const rows = [];
  let scanned = 0;
  for await (const r of listDeliveries(data)) {
    if (v.session && r.sessionId !== v.session) continue;
    if (scanned++ < offset) continue;
    if (rows.length === limit) break;
    const { files, ...owner } = r;
    rows.push({ ...owner, files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
  }
  const next = scanned > offset + limit ? offset + limit : undefined;
  output(
    { items: rows, nextOffset: next },
    rows.length
      ? [
          '  已保存的成果',
          ...rows.flatMap((r) => [
            '  ' + r.memberId + ' · ' + r.status + ' · ' + r.files + ' 个文件 · ' + size(r.bytes),
            '    ' + r.id,
          ]),
          ...(next ? ['  下一页  --offset ' + next] : []),
        ]
      : ['  暂无已保存的成果。用 saturn artifacts inventory 检查工作副本。'],
  );
}
