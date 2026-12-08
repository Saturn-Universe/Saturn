import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parse } from 'smol-toml';
import {
  PROJECT_MCP_CONFIG_FILENAME,
  mcpEnvVarNamePattern,
  mcpHeaderNamePattern,
  mcpServerNamePattern,
  normalizeMcpServerEntry,
  normalizeWorkspaceTrustPath,
  projectMcpConfigPath,
  redactMcpServerForDisplay,
  userConfigPath,
  workspaceConfigPath,
} from '@saturn-universe/protocol';
import type {
  HostMcpServerSummary,
  HostStatusSnapshot,
  NormalizedMcpServerConfig,
} from '@saturn-universe/protocol';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { topicHelp, unknownCommand } from './cli-help.js';
import { sendHostCommand } from './host-command.js';
import { restartHost } from './host-launcher.js';
import { terminalPrompt } from './menu.js';
import { updateUserConfigToml } from './user-config.js';
import {
  inspectProjectMcpConfig,
  removeProjectMcpServer,
  updateProjectMcpServer,
  writeProjectMcpServer,
} from './project-mcp-config.js';

const mcpHelp = topicHelp('mcp');

export type McpScope = 'user' | 'project';

export interface ConfiguredMcpServerRecord {
  readonly id: string;
  readonly scope: McpScope | 'workspace';
  readonly source: string;
  readonly config: NormalizedMcpServerConfig;
  readonly trusted: boolean;
  readonly status: string;
  readonly toolCount?: number;
  readonly error?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

async function readOptionalTomlMcp(filePath: string): Promise<{
  readonly servers: Record<string, NormalizedMcpServerConfig>;
  readonly trustedWorkspaces: readonly string[];
}> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { servers: {}, trustedWorkspaces: [] };
    }
    throw error;
  }
  let parsed;
  try {
    parsed = parse(text);
  } catch {
    throw new UsageError('无法读取 MCP 配置，请检查 config.toml 格式。');
  }
  const servers: Record<string, NormalizedMcpServerConfig> = {};
  if (isPlainObject(parsed.mcp_servers)) {
    for (const [id, entry] of Object.entries(parsed.mcp_servers)) {
      if (!mcpServerNamePattern.test(id)) continue;
      try {
        servers[id] = normalizeMcpServerEntry(entry);
      } catch {
        // Ignore invalid entries during inspection.
      }
    }
  }
  const trustedWorkspaces = Array.isArray(parsed.trusted_mcp_workspaces)
    ? parsed.trusted_mcp_workspaces.filter((item): item is string => typeof item === 'string')
    : [];
  return { servers, trustedWorkspaces };
}

function serializeMcpEntry(entry: NormalizedMcpServerConfig): Record<string, unknown> {
  return {
    transport: entry.transport,
    ...(entry.transport === 'stdio'
      ? {
          command: entry.command,
          ...(entry.args?.length ? { args: [...entry.args] } : {}),
          ...(entry.env && Object.keys(entry.env).length ? { env: { ...entry.env } } : {}),
        }
      : {
          url: entry.url,
          ...(entry.headers && Object.keys(entry.headers).length ? { headers: { ...entry.headers } } : {}),
        }),
    ...(entry.tools?.length ? { tools: [...entry.tools] } : {}),
    ...(entry.read_only_tools?.length ? { read_only_tools: [...entry.read_only_tools] } : {}),
    ...(entry.timeout_ms !== undefined ? { timeout_ms: entry.timeout_ms } : {}),
  };
}

export async function addMcpServerConfig(
  workdir: string,
  name: string,
  entry: NormalizedMcpServerConfig,
  scope: McpScope = 'user',
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly name: string; readonly scope: McpScope; readonly path: string }> {
  if (!mcpServerNamePattern.test(name)) {
    throw new UsageError('服务名称须为 1–64 个字母、数字、连字符或下划线。');
  }
  if (scope === 'project') {
    const filePath = await writeProjectMcpServer(workdir, name, serializeMcpEntry(entry));
    return { name, scope, path: filePath };
  }
  const result = await updateUserConfigToml(
    (config) => {
      const existing = isPlainObject(config.mcp_servers) ? { ...config.mcp_servers } : {};
      existing[name] = serializeMcpEntry(entry) as never;
      config.mcp_servers = existing as never;
    },
    { env, workdir },
  );
  return { name, scope: 'user', path: result.configPath };
}

export async function removeMcpServerConfig(
  workdir: string,
  name: string,
  scope?: McpScope,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly name: string; readonly scope: McpScope; readonly path: string }> {
  if (!mcpServerNamePattern.test(name)) {
    throw new UsageError('服务名称须为 1–64 个字母、数字、连字符或下划线。');
  }
  if (scope === 'project' || !scope) {
    const removedPath = await removeProjectMcpServer(workdir, name);
    if (removedPath) return { name, scope: 'project', path: removedPath };
    if (scope === 'project') {
      throw new CommandError(
        'NOT_FOUND',
        `MCP server "${name}" not found in ${projectMcpConfigPath(workdir)}.`,
      );
    }
  }
  let removedUser = false;
  const result = await updateUserConfigToml(
    (config) => {
      if (!isPlainObject(config.mcp_servers) || !Object.hasOwn(config.mcp_servers, name)) return;
      const next = { ...config.mcp_servers };
      delete next[name];
      removedUser = true;
      if (Object.keys(next).length > 0) {
        config.mcp_servers = next as never;
      } else {
        delete config.mcp_servers;
      }
    },
    { env, workdir },
  );
  if (!removedUser) {
    throw new CommandError('NOT_FOUND', `MCP server "${name}" not found.`);
  }
  return { name, scope: 'user', path: result.configPath };
}

export async function setWorkspaceMcpTrust(
  workdir: string,
  trusted: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly workspace: string; readonly trusted: boolean; readonly configPath: string }> {
  const normalized = normalizeWorkspaceTrustPath(workdir);
  const result = await updateUserConfigToml(
    (config) => {
      const existing = Array.isArray(config.trusted_mcp_workspaces)
        ? config.trusted_mcp_workspaces.filter((item): item is string => typeof item === 'string')
        : [];
      const filtered = existing.filter((item) => normalizeWorkspaceTrustPath(item) !== normalized);
      if (trusted) {
        filtered.push(normalized);
      }
      if (filtered.length > 0) {
        config.trusted_mcp_workspaces = filtered;
      } else {
        delete config.trusted_mcp_workspaces;
      }
    },
    { env, workdir },
  );
  return { workspace: normalized, trusted, configPath: result.configPath };
}

export async function listMcpServersInfo(
  workdir: string,
  liveStatus?: HostStatusSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  readonly servers: readonly ConfiguredMcpServerRecord[];
  readonly workspaceTrusted: boolean;
  readonly mcpJsonError?: string;
}> {
  const userPath = userConfigPath(env);
  const workspacePath = workspaceConfigPath(workdir);
  const [userToml, workspaceToml, projectMcp] = await Promise.all([
    readOptionalTomlMcp(userPath),
    readOptionalTomlMcp(workspacePath),
    inspectProjectMcpConfig(workdir),
  ]);
  const trustedSet = new Set(userToml.trustedWorkspaces.map((item) => normalizeWorkspaceTrustPath(item)));
  const workspaceTrusted = trustedSet.has(normalizeWorkspaceTrustPath(workdir));
  const liveById = new Map<string, HostMcpServerSummary>(
    (liveStatus?.mcpServers ?? []).map((item) => [item.id, item]),
  );

  const records: ConfiguredMcpServerRecord[] = [];
  const seen = new Set<string>();

  const pushRecord = (
    id: string,
    scope: McpScope | 'workspace',
    source: string,
    config: NormalizedMcpServerConfig,
    trusted: boolean,
    fallbackStatus: string,
  ) => {
    if (seen.has(id)) return;
    seen.add(id);
    const live = liveById.get(id);
    records.push({
      id,
      scope,
      source,
      config: redactMcpServerForDisplay(config),
      trusted,
      status: live?.discovery ?? fallbackStatus,
      ...(live?.discovery === 'ready' ? { toolCount: live.toolCount } : {}),
      ...(live?.error ? { error: live.error } : {}),
    });
  };

  for (const [id, cfg] of Object.entries(workspaceToml.servers)) {
    pushRecord(id, 'workspace', workspacePath, cfg, false, 'trust_required');
  }
  for (const [id, cfg] of Object.entries(userToml.servers)) {
    pushRecord(id, 'user', userPath, cfg, true, 'configured');
  }
  for (const [id, cfg] of Object.entries(projectMcp.servers)) {
    pushRecord(
      id,
      'project',
      projectMcp.path,
      cfg,
      workspaceTrusted,
      workspaceTrusted ? 'configured' : 'pending_trust',
    );
  }

  for (const live of liveById.values()) {
    if (live.id === PROJECT_MCP_CONFIG_FILENAME || seen.has(live.id)) continue;
    records.push({
      id: live.id,
      scope: live.scope === 'project' ? 'project' : live.scope === 'workspace' ? 'workspace' : 'user',
      source: live.scope ?? 'host',
      config:
        live.transport === 'http'
          ? { transport: 'http', url: '(host)' }
          : { transport: 'stdio', command: '(host)' },
      trusted: live.discovery !== 'pending_trust' && live.discovery !== 'trust_required',
      status: live.discovery,
      ...(live.discovery === 'ready' ? { toolCount: live.toolCount } : {}),
      ...(live.error ? { error: live.error } : {}),
    });
  }

  records.sort((a, b) => a.id.localeCompare(b.id));
  const liveJsonError = liveById.get(PROJECT_MCP_CONFIG_FILENAME)?.error;
  const mcpJsonError = projectMcp.parseError ?? liveJsonError;
  return {
    servers: records,
    workspaceTrusted,
    ...(mcpJsonError ? { mcpJsonError } : {}),
  };
}

export function formatMcpServerStatus(srv: ConfiguredMcpServerRecord): string {
  const tools = srv.status === 'ready' && srv.toolCount !== undefined ? ` · ${srv.toolCount} tools` : '';
  const error = srv.error ? ` · ${srv.error}` : '';
  return `[${srv.scope}] ${srv.id} (${srv.config.transport}) · ${srv.status}${tools}${error}`;
}

export async function promptMcpSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new UsageError('MCP 授权需要交互式终端。');
  const prompt = terminalPrompt(process.stdin, process.stderr);
  try {
    return await prompt.question(label, true);
  } finally {
    prompt.close();
  }
}

export async function authenticateMcpServer(
  workdir: string,
  args: readonly string[],
  options: {
    readonly prompt: (label: string) => Promise<string | null>;
    readonly before?: HostStatusSnapshot;
    readonly restart: () => Promise<HostStatusSnapshot>;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<{ readonly server: ConfiguredMcpServerRecord; readonly json: boolean } | null> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: { header: { type: 'string' }, json: { type: 'boolean' } },
    });
  } catch {
    throw new UsageError('用法：mcp auth <name> [--header NAME]');
  }
  const [name] = parsed.positionals;
  const header = parsed.values.header ?? 'Authorization';
  if (!name || !mcpServerNamePattern.test(name) || parsed.positionals.length !== 1)
    throw new UsageError('用法：mcp auth <name> [--header NAME]');
  if (
    header.length > 128 ||
    !mcpHeaderNamePattern.test(header) ||
    /^(?:mcp-|accept$|content-type$|content-length$|host$|connection$|transfer-encoding$|proxy-)/i.test(
      header,
    )
  )
    throw new UsageError('请指定有效的 MCP 认证 Header 名称。');

  const env = options.env ?? process.env;
  const [user, workspace, project] = await Promise.all([
    readOptionalTomlMcp(userConfigPath(env)),
    readOptionalTomlMcp(workspaceConfigPath(workdir)),
    inspectProjectMcpConfig(workdir),
  ]);
  const live = options.before?.mcpServers?.find((srv) => srv.id === name);
  if (live?.scope === 'explicit' || Object.hasOwn(workspace.servers, name))
    throw new UsageError('此 MCP 服务由其他配置覆盖。请使用用户 config.toml 或项目 .mcp.json 中的服务。');
  const fromUser = Object.hasOwn(user.servers, name);
  const current = fromUser
    ? user.servers[name]
    : Object.hasOwn(project.servers, name)
      ? project.servers[name]
      : undefined;
  if (!current || current.transport !== 'http')
    throw new UsageError('请指定已在用户 config.toml 或项目 .mcp.json 中配置的 HTTP MCP 服务。');

  const bearer = parsed.values.header === undefined;
  const label = bearer ? 'Bearer Token' : header;
  const input = await options.prompt(`${name} [${fromUser ? 'user' : 'project'}] ${label}: `);
  if (input === null) return null;
  const valid = bearer
    ? /^[A-Za-z0-9._~+/-]+=*$/.test(input)
    : /^[!-~](?:[ -~]*[!-~])?$/.test(input) && !input.includes('${');
  if (!valid || input.length > 4096) throw new UsageError('请输入有效的单行 MCP 凭据。');
  const value = bearer ? `Bearer ${input}` : input;
  const update = (raw: unknown): Record<string, unknown> => {
    if (!isPlainObject(raw)) throw new UsageError('MCP 配置在录入期间已变更，请重新执行授权。');
    const latest = mcpEntry(raw);
    if (latest.transport !== 'http' || latest.url !== current.url)
      throw new UsageError('MCP 服务地址在录入期间已变更，请重新执行授权。');
    const headers = Object.fromEntries(
      Object.entries(latest.headers ?? {}).filter(([key]) => key.toLowerCase() !== header.toLowerCase()),
    );
    return { ...raw, headers: { ...headers, [header]: value } };
  };
  if (fromUser) {
    await updateUserConfigToml(
      (config) => {
        const servers = config.mcp_servers;
        if (!isPlainObject(servers) || !Object.hasOwn(servers, name))
          throw new UsageError('MCP 配置在录入期间已变更，请重新执行授权。');
        config.mcp_servers = { ...servers, [name]: update(servers[name]) } as never;
      },
      { env, workdir },
    );
  } else {
    await updateProjectMcpServer(workdir, name, update);
  }

  const info = await listMcpServersInfo(workdir, await options.restart(), env);
  const server = info.servers.find((srv) => srv.id === name);
  if (!server) throw new Error('已保存凭据，刷新后未找到对应的 MCP 服务。');
  return { server, json: parsed.values.json === true };
}

async function queryRunningHostStatus(workdir: string): Promise<HostStatusSnapshot | undefined> {
  return sendHostCommand(
    workdir,
    { type: 'host.status' },
    { commandId: 'cli-mcp-status', timeoutMs: 1200 },
  ).catch(() => undefined);
}

function parseAddArgs(args: readonly string[]): {
  readonly name: string;
  readonly scope: McpScope;
  readonly transport?: 'stdio' | 'http';
  readonly envMap: Record<string, string>;
  readonly headerMap: Record<string, string>;
  readonly target: string;
  readonly targetArgs: string[];
  readonly json: boolean;
} {
  let scope: McpScope = 'user';
  let transport: 'stdio' | 'http' | undefined;
  const envMap: Record<string, string> = {};
  const headerMap: Record<string, string> = {};
  let json = false;
  let name: string | undefined;
  let target: string | undefined;
  const targetArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      const rest = args.slice(i + 1);
      if (!name) {
        if (rest.length < 2) throw new CliError('USAGE');
        name = rest[0];
        target = rest[1];
        targetArgs.push(...rest.slice(2));
      } else {
        if (!rest.length) throw new CliError('USAGE');
        target = rest[0];
        targetArgs.push(...rest.slice(1));
      }
      break;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--scope' || arg.startsWith('--scope=')) {
      const val = arg === '--scope' ? args[++i] : arg.slice('--scope='.length);
      if (val !== 'user' && val !== 'project') throw new CliError('USAGE');
      scope = val;
      continue;
    }
    if (arg === '--transport' || arg.startsWith('--transport=')) {
      const val = arg === '--transport' ? args[++i] : arg.slice('--transport='.length);
      const norm = val?.toLowerCase();
      if (norm === 'stdio') transport = 'stdio';
      else if (norm === 'http' || norm === 'streamable-http') transport = 'http';
      else throw new CliError('USAGE');
      continue;
    }
    if (arg === '--env' || arg === '-e' || arg.startsWith('--env=')) {
      const raw = arg === '--env' || arg === '-e' ? args[++i] : arg.slice('--env='.length);
      if (!raw) throw new CliError('USAGE');
      const eq = raw.indexOf('=');
      if (eq <= 0) throw new UsageError('Invalid --env. Expected KEY=VALUE.');
      const key = raw.slice(0, eq).trim();
      const val = raw.slice(eq + 1);
      if (!mcpEnvVarNamePattern.test(key))
        throw new UsageError('Invalid environment variable name in --env.');
      envMap[key] = val;
      continue;
    }
    if (arg === '--header' || arg === '-H' || arg.startsWith('--header=')) {
      const raw = arg === '--header' || arg === '-H' ? args[++i] : arg.slice('--header='.length);
      if (!raw) throw new CliError('USAGE');
      const colon = raw.indexOf(':');
      if (colon <= 0) throw new UsageError('Invalid --header. Expected "Key: Value".');
      const key = raw.slice(0, colon).trim();
      const val = raw.slice(colon + 1).trim();
      if (!mcpHeaderNamePattern.test(key)) throw new UsageError('Invalid HTTP header name in --header.');
      headerMap[key] = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliError('USAGE');
    }
    if (!name) {
      name = arg;
      continue;
    }
    target = arg;
    targetArgs.push(...args.slice(i + 1));
    break;
  }

  if (!name || !target) throw new CliError('USAGE');
  return {
    name,
    scope,
    ...(transport ? { transport } : {}),
    envMap,
    headerMap,
    target,
    targetArgs,
    json,
  };
}

function mcpEntry(raw: unknown): NormalizedMcpServerConfig {
  try {
    return normalizeMcpServerEntry(raw);
  } catch {
    throw new UsageError('MCP 服务配置无效。请检查 transport/type、HTTP(S) url 或 stdio command 及其选项。');
  }
}

function parseMcpImport(name: string, json: string): NormalizedMcpServerConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new UsageError('JSON 格式有误。请检查括号、逗号和引号。');
  }
  if (isPlainObject(raw) && Object.hasOwn(raw, 'mcpServers')) {
    if (!isPlainObject(raw.mcpServers)) throw new UsageError('mcpServers 必须是包含服务名称的 JSON 对象。');
    if (!Object.hasOwn(raw.mcpServers, name)) throw new UsageError('mcpServers 中没有与输入名称匹配的服务。');
    return mcpEntry(raw.mcpServers[name]);
  }
  return mcpEntry(raw);
}

export async function runMcpCommand(
  args: readonly string[],
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const sub = args[0]?.toLowerCase() ?? 'list';
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    process.stdout.write(mcpHelp + '\n');
    return;
  }

  if (sub === 'auth') {
    const before = await queryRunningHostStatus(workdir);
    if (before) {
      const sessions = await sendHostCommand(workdir, { type: 'session.list' });
      if (
        sessions.some(
          ({ latestRunStatus }) =>
            latestRunStatus && ['created', 'running', 'paused', 'cancelling'].includes(latestRunStatus),
        )
      )
        throw new UsageError('当前有正在执行的任务，请等待完成后再变更 MCP 设置。');
    }
    if (before?.configSource === 'explicit')
      throw new UsageError('请在使用自定义配置启动的 Saturn 工作台中运行 /mcp auth，以保留启动选项。');
    const result = await authenticateMcpServer(workdir, args.slice(1), {
      prompt: promptMcpSecret,
      ...(before ? { before } : {}),
      env,
      restart: async () =>
        (
          await restartHost(workdir, undefined, {
            detach: true,
            ...(before?.activeMode.ref ? { mode: before.activeMode.ref } : {}),
            ...(before?.selectedProfile ? { profile: before.selectedProfile } : {}),
          })
        ).status,
    });
    if (!result) return;
    const { server, json } = result;
    process.stdout.write(
      (json ? JSON.stringify({ ok: true, server }) : formatMcpServerStatus(server)) + '\n',
    );
    return;
  }

  if (sub === 'add') {
    const parsed = parseAddArgs(args.slice(1));
    const resolvedTransport = parsed.transport ?? (/^https?:\/\//i.test(parsed.target) ? 'http' : 'stdio');
    if (resolvedTransport === 'stdio' && Object.keys(parsed.headerMap).length > 0) {
      throw new UsageError('--header 仅适用于 HTTP MCP 服务。');
    }
    if (
      resolvedTransport === 'http' &&
      (Object.keys(parsed.envMap).length > 0 || parsed.targetArgs.length > 0)
    ) {
      throw new UsageError('--env 和命令参数仅适用于 stdio MCP 服务。');
    }
    const entry = mcpEntry(
      resolvedTransport === 'http'
        ? {
            transport: 'http',
            url: parsed.target,
            ...(Object.keys(parsed.headerMap).length ? { headers: parsed.headerMap } : {}),
          }
        : {
            transport: 'stdio',
            command: parsed.target,
            ...(parsed.targetArgs.length ? { args: parsed.targetArgs } : {}),
            ...(Object.keys(parsed.envMap).length ? { env: parsed.envMap } : {}),
          },
    );
    const saved = await addMcpServerConfig(workdir, parsed.name, entry, parsed.scope, env);
    if (parsed.json) {
      process.stdout.write(JSON.stringify({ ok: true, server: saved }) + '\n');
    } else {
      process.stdout.write(`Added MCP server "${saved.name}" (${saved.scope}) to ${saved.path}\n`);
    }
    return;
  }

  if (sub === 'add-json') {
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        strict: true,
        options: {
          scope: { type: 'string' },
          json: { type: 'boolean' },
        },
      });
    } catch {
      throw new CliError('USAGE');
    }
    const [name, rawJson] = parsed.positionals;
    if (!name || rawJson === undefined || parsed.positionals.length > 2) throw new CliError('USAGE');
    const scope = parsed.values.scope === undefined ? 'user' : parsed.values.scope;
    if (scope !== 'user' && scope !== 'project') throw new CliError('USAGE');
    const entry = parseMcpImport(name, rawJson);
    const saved = await addMcpServerConfig(workdir, name, entry, scope, env);
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, server: saved }) + '\n');
    } else {
      process.stdout.write(`Added MCP server "${saved.name}" (${saved.scope}) to ${saved.path}\n`);
    }
    return;
  }

  if (sub === 'list') {
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: false,
        strict: true,
        options: {
          json: { type: 'boolean' },
        },
      });
    } catch {
      throw new CliError('USAGE');
    }
    const liveStatus = await queryRunningHostStatus(workdir);
    const info = await listMcpServersInfo(workdir, liveStatus, env);
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, ...info }) + '\n');
      return;
    }
    if (!info.servers.length && !info.mcpJsonError) {
      process.stdout.write('当前还没有外部工具服务。运行 saturn mcp 可以添加。\n');
      return;
    }
    for (const srv of info.servers) {
      const target =
        srv.config.transport === 'http'
          ? srv.config.url
          : [srv.config.command, ...(srv.config.args ?? [])].join(' ');
      const toolsText = srv.toolCount !== undefined ? ` · ${srv.toolCount} tools` : '';
      const errText = srv.error ? ` · ${srv.error}` : '';
      process.stdout.write(
        `[${srv.scope}] ${srv.id} (${srv.config.transport}) · ${srv.status}${toolsText} · ${target}${errText}\n`,
      );
    }
    if (info.mcpJsonError) {
      process.stdout.write(`[project] .mcp.json · error: ${info.mcpJsonError}\n`);
    }
    return;
  }

  if (sub === 'get') {
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        strict: true,
        options: {
          json: { type: 'boolean' },
        },
      });
    } catch {
      throw new CliError('USAGE');
    }
    const name = parsed.positionals[0];
    if (!name || !mcpServerNamePattern.test(name) || parsed.positionals.length > 1)
      throw new CliError('USAGE');
    const liveStatus = await queryRunningHostStatus(workdir);
    const info = await listMcpServersInfo(workdir, liveStatus, env);
    const found = info.servers.find((item) => item.id === name);
    if (!found) {
      throw new CommandError('NOT_FOUND', `MCP server "${name}" not found.`);
    }
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, server: found }) + '\n');
      return;
    }
    process.stdout.write(
      [
        `${found.id} [${found.scope}] (${found.config.transport})`,
        `  status: ${found.status}${found.toolCount !== undefined ? ` (${found.toolCount} tools)` : ''}`,
        `  source: ${found.source}`,
        `  config: ${JSON.stringify(found.config)}`,
        ...(found.error ? [`  error:  ${found.error}`] : []),
      ].join('\n') + '\n',
    );
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        strict: true,
        options: {
          scope: { type: 'string' },
          json: { type: 'boolean' },
        },
      });
    } catch {
      throw new CliError('USAGE');
    }
    const name = parsed.positionals[0];
    if (!name || parsed.positionals.length > 1) throw new CliError('USAGE');
    const scope = parsed.values.scope;
    if (scope !== undefined && scope !== 'user' && scope !== 'project') throw new CliError('USAGE');
    const removed = await removeMcpServerConfig(workdir, name, scope, env);
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, removed }) + '\n');
    } else {
      process.stdout.write(`Removed MCP server "${removed.name}" (${removed.scope}) from ${removed.path}\n`);
    }
    return;
  }

  if (sub === 'trust' || sub === 'untrust') {
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: false,
        strict: true,
        options: {
          json: { type: 'boolean' },
        },
      });
    } catch {
      throw new CliError('USAGE');
    }
    const updated = await setWorkspaceMcpTrust(workdir, sub === 'trust', env);
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, ...updated }) + '\n');
    } else {
      process.stdout.write(
        `${updated.trusted ? 'Trusted' : 'Untrusted'} workspace ${updated.workspace} in ${updated.configPath}\n`,
      );
    }
    return;
  }

  throw unknownCommand(
    sub,
    ['list', 'add', 'add-json', 'get', 'remove', 'trust', 'untrust', 'auth'],
    'saturn mcp',
  );
}
