import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SESSION_EXPORT_LIMIT, redactExportValue } from '@saturn-universe/protocol';
import type { HostCommandInput, SessionExportPage } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';

type ExportRequest = Extract<HostCommandInput, { type: 'session.export' }>;

export function defaultExportFilename(sessionId: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const shortId = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || 'session';
  return `saturn-export-${shortId}-${stamp}.jsonl`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function exportSessionToJsonl(options: {
  readonly workdir: string;
  readonly sessionId: string;
  readonly outputPath?: string | undefined;
  readonly sendCommand: (command: ExportRequest) => Promise<SessionExportPage>;
  readonly now?: Date;
}): Promise<{
  readonly path: string;
  readonly count: number;
  readonly bytes: number;
  readonly sessionId: string;
}> {
  const request: ExportRequest = {
    type: 'session.export',
    sessionId: options.sessionId,
    limit: DEFAULT_SESSION_EXPORT_LIMIT,
  };
  const first = await options.sendCommand(request);
  const { sessionId: resolvedSessionId, through } = first;
  const records = [...first.records];
  let after = first.nextAfter;

  while (after !== undefined) {
    const page = await options.sendCommand({ ...request, after, through });
    if (page.sessionId !== resolvedSessionId || page.through !== through) throw new CliError('INVALID_REPLY');
    records.push(...page.records);
    after = page.nextAfter;
  }

  records.sort((a, b) => {
    const tsCmp = a.ts.localeCompare(b.ts);
    if (tsCmp !== 0) return tsCmp;
    const pa = BigInt(a.position);
    const pb = BigInt(b.position);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });

  const lines = records.map((record) =>
    JSON.stringify({
      ts: record.ts,
      sessionId: record.sessionId,
      runId: record.runId,
      agentId: record.agentId,
      agentRole: record.agentRole,
      ...(record.memberId ? { memberId: record.memberId } : {}),
      kind: record.kind,
      payload: redactExportValue(record.payload),
    }),
  );
  const content = lines.length ? `${lines.join('\n')}\n` : '';
  const targetPath = options.outputPath?.trim()
    ? path.resolve(options.workdir, options.outputPath.trim())
    : path.resolve(options.workdir, defaultExportFilename(resolvedSessionId, options.now));
  await mkdir(path.dirname(targetPath), { recursive: true });
  try {
    await writeFile(targetPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`导出目标已存在，请选择新的文件名：${targetPath}`);
    throw error;
  }
  return {
    path: targetPath,
    count: records.length,
    bytes: Buffer.byteLength(content, 'utf8'),
    sessionId: resolvedSessionId,
  };
}
