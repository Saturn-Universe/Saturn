import { cliDisplay, formatDetails } from './cli-display.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, mkdir, realpath, rm, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { resolveHostEndpoint } from '@saturn-universe/protocol/host-bootstrap';
import { inventory } from '@saturn-universe/storage/copy-inventory';
import {
  checkSavedDeliveries,
  saveDeliverables,
  upgradeDeliveryNames,
  listDeliveries,
  recoverWorkingFile,
  verifyDelivery,
} from '@saturn-universe/storage/deliverables';
import { sandboxDirectoryExists, workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { UsageError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';

const safe = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
const size = (n: number) =>
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';

async function offline<T>(root: string, run: (check: () => void) => Promise<T>) {
  const canonical = await realpath(root);
  const lockDir = path.join(canonical, '.saturn');
  if (!(await sandboxDirectoryExists(canonical, lockDir))) await mkdir(lockDir, { mode: 0o700 });
  const { acquireOwnership } = await import('@saturn-universe/runtime-host');
  const lock = await acquireOwnership(resolveHostEndpoint(canonical).key, lockDir).catch(() => {
    throw new UsageError('工作区正在使用或无法获取独占锁，请先关闭 Host。');
  });
  try {
    return await run(() => {
      if (!lock.isHeld()) throw new UsageError('工作区锁已失效。');
    });
  } finally {
    await lock.release();
  }
}

async function maintain(
  root: string,
  data: string,
  id: string,
  discard: boolean,
  confirm?: string,
  selected?: string,
) {
  return offline(root, async (check) => {
    const matches = (await inventory(root, data, true)).filter((r) => r.copyId === id);
    const row = matches[0];
    if (matches.length !== 1 || !row?.slot || !row.retryable)
      throw new UsageError('仅支持已停止且有明确归属的工作副本。');
    const meta = path.join(row.slot, row.native ? (row.held ? 'held.json' : 'lease.json') : 'meta.json');
    const state = JSON.parse(await readFile(meta, 'utf8'));
    const owner = row.native ? state.record : state;
    if (
      !owner.runId ||
      !owner.agentSessionId ||
      !owner.memberId ||
      owner.runId !== row.runId ||
      owner.memberId !== row.memberId ||
      owner.sessionId !== row.sessionId
    )
      throw new UsageError('无法确认归属。');
    check();
    if (selected !== undefined) {
      const receipt = await saveDeliverables(
        data,
        row.location,
        owner,
        'selected',
        [],
        undefined,
        row.native ? state.limit : state.outputLimit,
        selected,
      );
      if (!receipt) throw new UsageError('未找到指定文件。');
      await verifyDelivery(data, receipt, undefined, row.sessionId);
      return { receipt };
    }
    if (discard) {
      if (confirm !== id) return { preview: true, bytes: row.bytes, location: row.location };
      if (!(await sandboxDirectoryExists(row.native || !state.workLocation ? data : root, row.location)))
        throw new UsageError('副本目录不可用。');
      check();
      await rm(row.location, { recursive: true, force: false });
      return { discarded: true, bytes: row.bytes };
    }
    if (state.outputId) {
      const saved = await verifyDelivery(data, state.outputId, undefined, row.sessionId);
      if (
        saved.runId !== owner.runId ||
        saved.memberId !== owner.memberId ||
        saved.agentSessionId !== owner.agentSessionId ||
        saved.sessionId !== owner.sessionId
      )
        throw new UsageError('无法确认归属。');
      return { receipt: String(state.outputId) };
    }
    let baseline: Map<string, string> | undefined;
    if (state.baselineHash) {
      const f = path.join(row.slot, 'inputs.json');
      if (!(await lstat(f)).isFile()) throw new UsageError('输入索引不可用。');
      const bytes = await readFile(f, 'utf8');
      if (createHash('sha256').update(bytes).digest('hex') !== state.baselineHash)
        throw new UsageError('输入索引损坏。请用 artifacts recover 单独取回文件。');
      baseline = new Map(JSON.parse(bytes));
    } else if (row.native) throw new UsageError('缺少输入索引。');
    const outputs = row.native ? state.outputs : state.outputDirectories;
    if (!Array.isArray(outputs)) throw new UsageError('缺少输出声明。');
    const receipt = await saveDeliverables(
      data,
      row.location,
      owner,
      state.status ?? 'interrupted',
      outputs,
      baseline,
      row.native ? state.limit : state.outputLimit,
    );
    if (!receipt) throw new UsageError('未找到可保存的成果，原件已保留。');
    await verifyDelivery(data, receipt, undefined, row.sessionId);
    check();
    const temp = meta + '.' + randomUUID();
    await writeFile(
      temp,
      JSON.stringify({
        ...state,
        outputState: 'verified',
        outputId: receipt,
        outputFailure: undefined,
        failure: undefined,
      }),
      { flag: 'wx', mode: 0o600, flush: true },
    );
    await rename(temp, meta);
    return { receipt };
  });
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
          confirm: { type: 'string' },
          legacy: { type: 'boolean' },
          details: { type: 'boolean' },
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
      v.json
        ? JSON.stringify({ ok: true, result }) + '\n'
        : (process.stdout.isTTY ? cliDisplay().title('成果', safe(action)) + '\n\n' : '') +
            lines.map(safe).join('\n') +
            '\n',
    );
  if (
    extra.length ||
    (v.confirm !== undefined && action !== 'discard') ||
    (v.legacy && action !== 'upgrade') ||
    (v.details && action !== 'inventory') ||
    (v.to !== undefined && action !== 'export' && action !== 'recover') ||
    (v.file !== undefined && action !== 'recover' && action !== 'save') ||
    [v.run, v.member].some(
      (value) => value !== undefined && (!value || !['inventory', 'recover'].includes(action)),
    ) ||
    (v.session !== undefined && (!v.session || !['list', 'inventory', 'recover'].includes(action))) ||
    (action !== 'list' && (v.offset !== undefined || v.limit !== undefined))
  )
    throw usage();
  const data = workspaceDataDir(root);
  if (action === 'upgrade') {
    if (id) throw usage();
    const info = await offline(root, async (check) => {
      check();
      return upgradeDeliveryNames(data, v.legacy, check);
    });
    output(info, [
      (v.legacy ? '  已恢复旧格式 ' : '  已升级 ') + info.upgraded + ' 份记录，原有 ID 保持不变。',
    ]);
    return;
  }
  if (action === 'retry' || action === 'discard' || action === 'save') {
    if (action === 'save' && !v.file) throw usage();
    if (!id || !/^[a-f0-9]{24}$/.test(id)) throw usage();
    const info = await maintain(root, data, id, action === 'discard', v.confirm, v.file);
    output(info, [
      info.preview
        ? '  预览  ' + info.location + ' · ' + size(info.bytes ?? 0) + '  永久移除此副本请加 --confirm ' + id
        : info.discarded
          ? '  已移除指定副本。'
          : '  已保存并校验 ' + info.receipt,
    ]);
    return;
  }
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
    const rows = (await inventory(root, data, v.details)).filter(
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
    if (v.details) {
      const copies = rows.length;
      for await (const saved of checkSavedDeliveries(data, v.session, v.run, v.member)) {
        let covered = false;
        for (let i = 0; i < copies; i++)
          if ('receipt' in saved && rows[i]?.receipt === saved.receipt) {
            covered = true;
            break;
          }
        if (!covered) rows.push(saved);
      }
    }
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.state, (counts.get(row.state) ?? 0) + 1);
    output(rows, [
      '  ' +
        (v.details ? '工作副本和归档' : '工作副本') +
        ' · ' +
        rows.length +
        '   目录存在不代表原件已保存',
      ...(!counts.size ? [] : ['  ' + Array.from(counts, ([key, n]) => key + ' ' + n).join(' · ')]),
      ...rows.flatMap((r) => [
        '    ' +
          r.state.padEnd(12) +
          [r.copyId, r.sessionId, r.memberId, r.runId].filter(Boolean).join(' · '),
        ...(r.location ? ['    ' + r.location] : []),
        ...(r.receipt ? ['    ' + r.receipt] : []),
        ...(v.details
          ? [
              '    ' +
                [
                  r.bytes !== undefined ? size(r.bytes) : '',
                  r.reason,
                  r.retryable
                    ? '可重试或预览丢弃'
                    : r.state === 'missing'
                      ? '仅剩引用'
                      : r.state === 'unverified'
                        ? '请核对原目录'
                        : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
            ]
          : []),
      ]),
      ...(rows.some((r) => r.receipt && r.state === 'verified')
        ? ['  导出成果  saturn artifacts export <成果 ID> --to <新目录>']
        : []),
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
  if (process.stdout.isTTY && !v.json) {
    const ui = cliDisplay();
    const rows = page.items.map((r) => ({
      name: r.id,
      meta: [r.status, r.files + ' 个文件', size(r.bytes)].join(' · '),
      detail: safe(r.memberId + ' · ' + r.runId),
    }));
    const lines = [formatDetails('已保存的成果', rows, '暂无已保存的成果。', ui)];
    if (page.nextOffset) lines.push(ui.hint('下一页', 'saturn artifacts list --offset ' + page.nextOffset));
    if (page.partial) lines.push(ui.paint('accent', '! 部分记录校验失败，列表可能不完整。'));
    if (page.partial || !rows.length) lines.push(ui.hint('检查副本', 'saturn artifacts inventory'));
    process.stdout.write(lines.join('\n') + '\n');
    return;
  }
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
    session,
  )) {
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
