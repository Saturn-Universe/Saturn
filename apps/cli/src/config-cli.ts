import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { resolveCredentialMap } from '@saturn-universe/protocol';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { unknownCommand } from './cli-help.js';
import { workspaceRoot } from './client.js';
import { sendHostCommand } from './host-command.js';
import { inspectHostModes } from './host-launcher.js';
import { renderConfigCheck, renderConfigInit, renderConfigSummary } from './renderer.js';
import { initUserConfig, inspectUserConfig, type UserConfigInspection } from './user-config.js';

export const configActions = ['show', 'check', 'init'] as const;

async function validateConfig(workdir: string, { files }: UserConfigInspection, signal?: AbortSignal) {
  const { parseProviderToml } = await import('@saturn-universe/runtime-host');
  for (const { path, exists } of [files.userConfig, files.workspaceConfig]) {
    if (!exists) continue;
    try {
      parseProviderToml(await readFile(path, { encoding: 'utf8', signal }));
    } catch (error) {
      signal?.throwIfAborted();
      const reason = (error as NodeJS.ErrnoException).code?.startsWith('E')
        ? '读取配置失败'
        : 'TOML 语法或配置字段无效';
      throw new CommandError('INVALID_CONFIG', `${reason} · ${path}`);
    }
  }
  try {
    await resolveCredentialMap(workdir);
  } catch {
    signal?.throwIfAborted();
    throw new CommandError(
      'INVALID_CONFIG',
      '无法加载凭据配置，请检查 credentials.toml、credentials.env 和 .env 文件。',
    );
  }
  try {
    return await inspectHostModes(workdir, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof CliError)) throw error;
    const detail =
      error.code === 'HOST_UNAVAILABLE'
        ? '无法启动配置校验程序。'
        : `无法加载生效配置或 Mode（${error.code}）。运行 saturn mode check 查看已安装 Mode 的校验结果。`;
    throw new CommandError(error.code, detail, error.diagnosticId);
  }
}

export async function inspectCliConfig(workdir: string, check: boolean, signal?: AbortSignal) {
  const inspection = await inspectUserConfig(workdir);
  const [status, availableModes] = await Promise.all([
    sendHostCommand(
      workdir,
      { type: 'host.status' },
      { timeoutMs: 2000, ...(signal ? { signal } : {}) },
    ).catch(() => undefined),
    check ? validateConfig(workdir, inspection, signal) : undefined,
  ]);
  signal?.throwIfAborted();
  return { inspection, status, availableModes };
}

export async function runConfigCommand(configArgs: string[]): Promise<void> {
  const json = configArgs.includes('--json');
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: configArgs,
      allowPositionals: true,
      strict: true,
      options: {
        force: { type: 'boolean' },
        workspace: { type: 'string', short: 'C' },
        json: { type: 'boolean' },
      },
    });
  } catch {
    throw new CliError('USAGE');
  }
  const [sub = 'show', ...extra] = parsed.positionals;
  if (!configActions.some((action) => action === sub))
    throw unknownCommand(sub, configActions, 'saturn config');
  if (extra.length || (parsed.values.force && sub !== 'init'))
    throw new UsageError('用法：saturn config show|check|init，--force 仅用于 init。');
  if (sub === 'init') {
    const result = await initUserConfig(Boolean(parsed.values.force));
    if (json) process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
    else process.stdout.write(renderConfigInit(result) + '\n');
    return;
  }
  const workdir = await workspaceRoot(
    typeof parsed.values.workspace === 'string' ? parsed.values.workspace : process.cwd(),
  );
  const { inspection, status, availableModes } = await inspectCliConfig(workdir, sub === 'check');
  if (json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        result: {
          ...inspection,
          ...(status ? { host: status } : {}),
          ...(availableModes ? { availableModes } : {}),
        },
      }) + '\n',
    );
    return;
  }
  process.stdout.write(
    (sub === 'check'
      ? renderConfigCheck(inspection, status, availableModes)
      : renderConfigSummary(inspection, status)) + '\n',
  );
}
