import { localAccess, type AccessProfile, type GrantInput } from '@saturn-universe/storage/local-access';
import { UsageError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';

const safe = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
export function permissionsText(root: string, args: string[]) {
  const [action = 'list', ...rest] = args;
  const store = localAccess(root);
  if (action === 'help' || action === '--help') return topicHelp('permissions');
  if (action === 'set' && rest.length === 1 && ['read-only', 'auto', 'full'].includes(rest[0]!)) {
    const p = store.set(rest[0] as AccessProfile);
    return '本地权限上限  ' + p + ' · 已撤销旧授权，Host 命令仍需单独确认。';
  }
  if (action === 'revoke' && rest.length === 1) {
    if (!store.revoke(rest[0]!)) throw new UsageError('授权不存在或已撤销。');
    return '已撤销，后续调用会重新检查。';
  }
  if (action === 'grant' && rest.length === 7) {
    const [scope, target, mode, tool, file, where, purpose] = rest;
    if (where !== 'host' && where !== 'sandbox') throw new UsageError(topicHelp('permissions'));
    const input = { scope, target, mode, tool, file, host: where === 'host', purpose } as GrantInput;
    try {
      return '已授权 main · ' + store.grant(input);
    } catch {
      throw new UsageError('请先启用 auto，选择工作区内的普通文件，指定作用域、Mode 和用途。');
    }
  }
  if ((action === 'list' || action === 'audit') && rest.length === 0) {
    const state = store.inspect(action === 'audit');
    if (!state) return '本地上限  沿用原审批策略 · /permissions set read-only|auto|full';
    const lines = [
      '本地上限  ' + state.profile + ' · Host 命令需单独审批',
      ...state.grants.map((g) =>
        safe(
          [
            g.id,
            g.revoked ? '已撤销 ' + new Date(Number(g.revoked)).toISOString() : '有效',
            'main',
            g.mode,
            g.scope,
            g.target,
            g.hostFlag ? 'Host' : 'sandbox',
            g.tool,
            g.file,
            g.purpose,
            new Date(Number(g.created)).toISOString(),
          ].join(' · '),
        ),
      ),
      ...(state.changes ?? []).map((c) => safe(new Date(Number(c.changed)).toISOString() + '  ' + c.profile)),
      '单次操作在审批提示中确认。撤销授权用 /permissions revoke <id>。',
    ];
    return lines.join('\n');
  }
  throw new UsageError(topicHelp('permissions'));
}
