import { realpath } from 'node:fs/promises';
import { saturnHomeDir } from '@saturn-universe/protocol';
import { normalizeGatewayHost, normalizePublicOrigin, tryGatewayLock } from '@saturn-universe/web-gateway';
import { OrgError, OrgStore } from '@saturn-universe/web-gateway/org';
import { CommandError, UsageError } from './cli-diagnostics.js';
import type { parseSubcommandArgs } from './subcommand-options.js';
import type { CliResult } from './results.js';
import { launchWebGateway } from './web-gateway.js';
export { shutdownWebGateway, webGatewayStatus } from './web-gateway.js';
export async function startWeb(
  root: string,
  args: {
    runId: string;
    values: Pick<
      ReturnType<typeof parseSubcommandArgs>['values'],
      'org' | 'admin' | 'host' | 'port' | 'public-origin' | 'workspace' | 'org-mode'
    >;
  },
  beforeLaunch?: () => Promise<void>,
): Promise<CliResult> {
  const { runId, values } = args;
  if (runId === 'org') {
    const home = saturnHomeDir();
    const unlock = tryGatewayLock(home);
    if (!unlock) throw new UsageError('请先运行 saturn shutdown web（独立安装时用 saturn-web shutdown）。');
    let store: OrgStore | undefined;
    try {
      store = await OrgStore.open(home, true);
      return { webOrgInit: await store.initialize(values.org!, values.admin!, await realpath(root)) };
    } catch (error) {
      if (error instanceof OrgError) throw new CommandError(error.code, '组织初始化失败。');
      throw error;
    } finally {
      store?.close();
      unlock();
    }
  }
  let host: string | undefined;
  if (values.host !== undefined) {
    try {
      host = normalizeGatewayHost(values.host);
    } catch {
      throw new UsageError('--host 只允许 127.0.0.1 或 ::1。');
    }
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port! > 65535))
    throw new UsageError('--port 需要 0 到 65535 之间的整数。');
  let publicOrigin: string | undefined;
  if (values['public-origin'] !== undefined) {
    try {
      publicOrigin = normalizePublicOrigin(values['public-origin']);
    } catch {
      throw new UsageError('--public-origin 需要不含路径和查询参数的 HTTPS Origin。');
    }
  }
  await beforeLaunch?.();
  return {
    webLogin: await launchWebGateway(root, host, port, publicOrigin, values.workspace, values['org-mode']),
  };
}
export { CommandError };
