import { formatDetails, formatFields, writeSuccess } from './cli-display.js';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { accessDirectory } from './access-paths.js';
import { AccessStore } from './access-store.js';
import { CliError, UsageError } from './cli-diagnostics.js';
import { atomicWriteText } from './config-file.js';
import { workspaceRoot } from './client.js';
import { gatewayHostTransport } from './gateway-host.js';
import { listenGateway } from './gateway.js';
import { startGatewayPresence } from './gateway-presence.js';
import { ensureHost } from './host-launcher.js';
import { saveDeviceKey, readDeviceKey, type SavedKey } from './device-key.js';
import { ensureHostWorkspace, sendHostCommand } from './host-command.js';
import { terminalPrompt } from './menu.js';
import { RemoteHostTransport, remoteRequest, type Member } from './remote-http.js';
import { isLoopback, remoteOrigin } from './remote-policy.js';

async function openStore(root: string) {
  const dir = await accessDirectory(root);
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex');
  return new AccessStore(path.join(dir, key + '.sqlite'));
}

async function readToken(stdin: boolean, label: string) {
  let value = '';
  if (stdin) {
    if (process.stdin.isTTY) throw new UsageError('--token-stdin 需要管道输入。');
    for await (const chunk of process.stdin) {
      value += chunk.toString();
      if (value.length > 256) throw new CliError('INVALID_CREDENTIAL');
    }
    value = value.trim();
  } else {
    if (!process.stdin.isTTY) throw new UsageError('非交互式登录请使用 --token-stdin。');
    const prompt = terminalPrompt(process.stdin, process.stderr);
    try {
      value = await prompt.question(label, true);
    } finally {
      prompt.close();
    }
  }
  if (!/^[\w-]{43}$/.test(value)) throw new CliError('INVALID_CREDENTIAL');
  return value;
}

function aliasFile(dir: string, alias: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(alias)) throw new CliError('INVALID_ALIAS');
  return path.join(dir, 'remote-' + alias + '.json');
}

export async function openRemote(remote: string, stdin: boolean) {
  type Profile = { origin: string } & SavedKey;
  const byUrl = /^https?:\/\//i.test(remote);
  const origin = byUrl ? remoteOrigin(remote) : undefined;
  if (origin && stdin) return new RemoteHostTransport(origin, await readToken(true, ''));
  const dir = await accessDirectory();
  const loadProfile = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as Profile;
  if (!origin) {
    const profile = await loadProfile(aliasFile(dir, remote));
    return new RemoteHostTransport(
      profile.origin,
      stdin ? await readToken(true, '') : await readDeviceKey(profile),
    );
  }
  const matches: Profile[] = [];
  for (const name of await readdir(dir)) {
    if (!/^remote-[\w-]+\.json$/.test(name)) continue;
    const profile = await loadProfile(path.join(dir, name));
    if (profile.origin === origin) matches.push(profile);
  }
  if (matches.length > 1) throw new UsageError('此 URL 有多台设备，请使用登录别名连接。');
  const token = matches[0] ? await readDeviceKey(matches[0]) : await readToken(false, '设备凭据：');
  return new RemoteHostTransport(origin, token);
}

export async function accessCli(args: string[], workspace: string) {
  const [action, ...rest] = args;
  if (action === 'login') {
    const { values } = parseArgs({
      args: rest,
      options: { remote: { type: 'string' }, as: { type: 'string' }, 'token-stdin': { type: 'boolean' } },
    });
    if (!values.remote || !values.as)
      throw new UsageError('用法：saturn access login --remote URL --as 别名 [--token-stdin]');
    const origin = remoteOrigin(values.remote);
    const filename = aliasFile(await accessDirectory(), values.as);
    const invite = await readToken(!!values['token-stdin'], '一次性邀请码：');
    const result = JSON.parse(await remoteRequest(origin, '/v1/access/exchange', invite, '{}')) as {
      deviceId: string;
      token: string;
    };
    if (!/^[\w-]{43}$/.test(result.token) || typeof result.deviceId !== 'string')
      throw new CliError('INVALID_REPLY');
    await atomicWriteText(
      filename,
      JSON.stringify({
        origin,
        deviceId: result.deviceId,
        ...(await saveDeviceKey(result.token, result.deviceId)),
      }),
      0o600,
    );
    writeSuccess('设备已连接 ' + result.deviceId, '设备已连接 ' + result.deviceId);
    return;
  }
  const root = await workspaceRoot(workspace);
  const store = await openStore(root);
  try {
    if (action === 'invite') {
      const { values } = parseArgs({
        args: rest,
        options: { name: { type: 'string' }, role: { type: 'string' }, ttl: { type: 'string' } },
      });
      const ttl = /^(\d+)(s|m|h|d)$/.exec(values.ttl ?? '1h');
      if (!values.name || !values.role || !['lead', 'collaborator', 'observer'].includes(values.role) || !ttl)
        throw new UsageError(
          '用法：saturn access invite --name 姓名 --role lead|collaborator|observer [--ttl 1h]',
        );
      const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[ttl[2]!]!;
      const invite = store.invite(values.name, values.role as Member['role'], Number(ttl[1]) * unit);
      process.stdout.write(invite + '\n');
    } else if (action === 'list' && rest.length === 0) {
      const members = store.list();
      process.stdout.write(
        (process.stdout.isTTY
          ? formatDetails(
              '成员与设备',
              members.map((row) => {
                const r: Record<string, unknown> = row;
                return {
                  name: String(r.name),
                  meta: [r.role, r.revoked ? '已撤销' : r.deviceId ? '已授权' : '待连接'].join(' · '),
                  detail: [
                    r.memberId,
                    r.deviceId,
                    scopeText(row.sessionIds ?? null, row.agentTargets ?? null),
                  ]
                    .filter(Boolean)
                    .join(' · '),
                };
              }),
              '暂无成员。',
            )
          : JSON.stringify(members, null, 2)) + '\n',
      );
    } else if (action === 'revoke') {
      const { values } = parseArgs({ args: rest, options: { device: { type: 'string' } } });
      if (!values.device) throw new UsageError('用法：saturn access revoke --device 设备 ID');
      store.revoke(values.device);
      writeSuccess('设备已撤销', '设备已撤销。');
    } else if (action === 'grant' || action === 'revoke-scope') {
      const { values } = parseArgs({
        args: rest,
        options: {
          member: { type: 'string' },
          session: { type: 'string', multiple: true },
          agent: { type: 'string', multiple: true },
          'all-sessions': { type: 'boolean' },
          'all-agents': { type: 'boolean' },
        },
      });
      const allSessions = values['all-sessions'];
      const allAgents = values['all-agents'];
      if (
        !values.member ||
        !(values.session || values.agent || allSessions || allAgents) ||
        (allSessions && values.session) ||
        (allAgents && values.agent) ||
        (action === 'revoke-scope' && (allSessions || allAgents))
      )
        throw new UsageError(
          `用法：saturn access ${action} --member 成员 --session 会话 ID 或 --agent 代理 ID`,
        );
      const scope = store.changeScope(values.member, action, {
        ...(allSessions || values.session ? { sessionIds: allSessions ? null : values.session! } : {}),
        ...(allAgents || values.agent ? { agentTargets: allAgents ? null : values.agent! } : {}),
      });
      process.stdout.write(
        (process.stdout.isTTY
          ? formatFields('授权范围', [
              ['成员', values.member],
              ['权限', scopeText(scope.sessionIds, scope.agentTargets)],
            ])
          : JSON.stringify(scope, null, 2)) + '\n',
      );
    } else if (action === 'audit') {
      const { values } = parseArgs({
        args: rest,
        options: { limit: { type: 'string' }, member: { type: 'string' } },
      });
      const limit = Number(values.limit ?? '100');
      if (!/^\d+$/.test(values.limit ?? '100') || !Number.isSafeInteger(limit) || limit < 1)
        throw new UsageError('--limit 必须是正整数。');
      const rows = store.audit(limit, values.member);
      process.stdout.write(
        (process.stdout.isTTY
          ? formatDetails(
              '访问审计',
              rows.map((r) => ({
                name: String(r.action),
                meta: [r.member, r.result, r.occurredAt].filter(Boolean).join(' · '),
                detail: [r.target, r.commandId, r.deviceId].filter(Boolean).join(' · '),
              })),
              '暂无记录。',
            )
          : JSON.stringify(rows, null, 2)) + '\n',
      );
    } else throw new UsageError('用法：saturn access invite|login|list|revoke|grant|revoke-scope|audit');
  } finally {
    store.close();
  }
}

export async function serveCli(args: string[], workspace: string) {
  const { values } = parseArgs({
    args,
    options: {
      bind: { type: 'string' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'unsafe-http': { type: 'boolean' },
      'host-identity': { type: 'string' },
    },
  });
  const { hostname, port, authority } = parseGatewayBind(values.bind);
  if (!!values['tls-cert'] !== !!values['tls-key'])
    throw new UsageError('--tls-cert 与 --tls-key 必须一起提供。');
  const root = await workspaceRoot(workspace);
  const tls =
    values['tls-cert'] && values['tls-key']
      ? { cert: await readFile(values['tls-cert']), key: await readFile(values['tls-key']) }
      : undefined;
  if (!tls && !values['unsafe-http'] && !isLoopback(hostname))
    throw new UsageError('非回环监听需要 TLS 证书或显式 --unsafe-http。');
  let listening = false;
  const host = gatewayHostTransport(root, values['host-identity'], (error) => {
    if (listening) process.stderr.write(`Saturn gateway · ${error.detail}\n`);
  });
  const status = values['host-identity']
    ? await sendHostCommand(host, { type: 'host.status' })
    : (await ensureHost(root, { detach: true })).status;
  if (!values['host-identity']) await ensureHostWorkspace(root);
  if (
    !values['host-identity'] &&
    (!status.sandbox ||
      status.sandbox.backend === 'host' ||
      status.sandbox.fallbackActive ||
      status.sandbox.state !== 'ready')
  )
    process.stderr.write(
      '提示：同账户开发模式下，允许宿主 shell 的 Agent 可以访问该账户的网关凭据。生产环境请分离 OS 用户。\n',
    );
  const store = await openStore(root);
  let presence: ReturnType<typeof startGatewayPresence> | undefined;
  try {
    const server = await listenGateway({
      credentials: store,
      host,
      workspaceName: path.basename(root),
      hostname,
      port,
      ...(tls ? { tls } : {}),
      unsafeHttp: !!values['unsafe-http'],
      onMemberActivity: (member) => presence?.touch(member),
    });
    listening = true;
    const address = (tls ? 'https' : 'http') + '://' + authority;
    presence = startGatewayPresence(root, address);
    process.stderr.write('Saturn gateway ' + address + '\n');
    const close = () => {
      server.close();
      server.closeAllConnections();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    await new Promise<void>((resolve) => server.once('close', resolve));
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
  } finally {
    store.close();
    await presence?.close();
  }
}

export function parseGatewayBind(bind = '127.0.0.1') {
  const match = /^(?:\[([\da-f:]+)\]|([A-Za-z\d.-]+))(?::(\d+))?$/i.exec(bind);
  const port = Number(match?.[3] ?? 4096);
  if (!match || !(port >= 1 && port <= 65535)) throw new UsageError('--bind 需要主机名和有效端口。');
  const hostname = (match[1] ?? match[2])!;
  return { hostname, port, authority: `${match[1] ? `[${hostname}]` : hostname}:${port}` };
}
function scopeText(sessions: readonly string[] | null, agents: readonly string[] | null) {
  const scope = (values: readonly string[] | null) => (values === null ? '全部' : values.join(', ') || '无');
  return '会话 ' + scope(sessions) + ' · 代理 ' + scope(agents);
}
