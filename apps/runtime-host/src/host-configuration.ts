import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { RuntimeError } from '@saturn-universe/core';
import {
  normalizeWorkspaceTrustPath,
  parseProjectMcpJson,
  projectMcpConfigPath,
  userConfigPath,
  workspaceConfigPath,
} from '@saturn-universe/protocol';
import { parseProviderToml } from './provider-catalog.js';
import type { ProviderCatalog } from './provider-catalog.js';
import { loadModeConfiguration } from './mode-configuration.js';

export type ConfigSource = 'explicit' | 'workspace' | 'user' | 'none';

export interface McpServerMeta {
  readonly scope: Exclude<ConfigSource, 'none'> | 'project';
  readonly source: string;
  readonly trusted: boolean;
  readonly fromProjectMcpJson?: boolean;
}

export function parseHostArguments(args: readonly string[]) {
  let root: string | undefined;
  let configFile: string | undefined;
  let profile: string | undefined;
  let taskProfile: string | undefined;
  let mode: string | undefined;
  let gatewayIdentity: string | undefined;
  let inspectModes = false;
  let allowUnsafeSandboxFallback = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--allow-unsafe-sandbox-fallback') {
      allowUnsafeSandboxFallback = true;
    } else if (arg === '--inspect-modes') {
      inspectModes = true;
    } else if (['--config', '--profile', '--task-profile', '--mode', '--gateway-identity'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw invalid();
      if (arg === '--gateway-identity') {
        if (gatewayIdentity) throw invalid();
        gatewayIdentity = value;
      }
      if (arg === '--config') {
        if (configFile) throw invalid();
        configFile = value;
      }
      if (arg === '--profile') {
        if (profile) throw invalid();
        profile = value;
      }
      if (arg === '--task-profile') {
        if (taskProfile) throw invalid();
        taskProfile = value;
      }
      if (arg === '--mode') {
        if (mode) throw invalid();
        mode = value;
      }
    } else if (arg.startsWith('--')) throw invalid();
    else if (!root) root = arg;
    else throw invalid();
  }
  if (!root) root = process.cwd();
  return {
    root,
    ...(configFile ? { configFile } : {}),
    ...(profile ? { profile } : {}),
    ...(taskProfile ? { taskProfile } : {}),
    ...(mode ? { mode } : {}),
    ...(gatewayIdentity ? { gatewayIdentity } : {}),
    ...(inspectModes ? { inspectModes: true } : {}),
    ...(allowUnsafeSandboxFallback ? { allowUnsafeSandboxFallback: true } : {}),
  };
}

async function readOptionalUserCatalog(env: NodeJS.ProcessEnv): Promise<ProviderCatalog | undefined> {
  try {
    const text = await readFile(userConfigPath(env), 'utf8');
    return parseProviderToml(text);
  } catch {
    return undefined;
  }
}

async function readOptionalProjectMcpJson(filename: string): Promise<{
  readonly servers?: ProviderCatalog['mcpServers'];
  readonly error?: string;
}> {
  let text: string;
  try {
    text = await readFile(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return { error: 'Could not read .mcp.json' };
  }
  try {
    return { servers: parseProjectMcpJson(text) as ProviderCatalog['mcpServers'] };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Invalid .mcp.json' };
  }
}

export async function loadHostConfiguration(
  root: string,
  explicitFile?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  catalog: ProviderCatalog | undefined;
  configSource: ConfigSource;
  configPath: string | undefined;
  trustedMcp: boolean;
  trustedPlugins: boolean;
  modePluginSources?: Awaited<ReturnType<typeof loadModeConfiguration>>['modePluginSources'];
  modePackageDirectories: ReadonlyMap<string, string>;
  webSearch?: ProviderCatalog['webSearch'];
  mcpServers?: ProviderCatalog['mcpServers'];
  mcpServerMeta?: Readonly<Record<string, McpServerMeta>>;
  mcpJsonError?: string;
}> {
  if (explicitFile && path.extname(explicitFile).toLowerCase() !== '.toml') throw invalid();
  const candidates: Array<{
    filename: string;
    optional: boolean;
    source: Exclude<ConfigSource, 'none'>;
  }> = [
    ...(explicitFile ? [{ filename: explicitFile, optional: false, source: 'explicit' as const }] : []),
    {
      filename: workspaceConfigPath(root),
      optional: true,
      source: 'workspace' as const,
    },
    {
      filename: userConfigPath(env),
      optional: true,
      source: 'user' as const,
    },
  ];

  let resolvedCatalog: ProviderCatalog | undefined;
  let configSource: ConfigSource = 'none';
  let configPath: string | undefined;
  let trusted = false;

  for (const candidate of candidates) {
    const { optional, source } = candidate;
    const filename = path.resolve(candidate.filename);
    let text: string;
    try {
      text = await readFile(filename, 'utf8');
    } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw invalid();
    }
    trusted = source === 'user' || source === 'explicit';
    configSource = source;
    configPath = filename;
    resolvedCatalog = parseProviderToml(text);
    break;
  }

  const userCatalog = configSource === 'user' ? resolvedCatalog : await readOptionalUserCatalog(env);
  const { modes, modePluginSources, modePackageDirectories } = await loadModeConfiguration(env, [
    ...(configSource !== 'user' && userCatalog?.modes
      ? [
          {
            modes: userCatalog.modes,
            pluginSource: { directory: path.dirname(userConfigPath(env)), bundled: false },
          },
        ]
      : []),
    {
      modes: resolvedCatalog?.modes,
      ...(trusted && configPath
        ? { pluginSource: { directory: path.dirname(configPath), bundled: false } }
        : {}),
    },
  ]);
  const trustedWorkspaces = new Set(
    (userCatalog?.trustedMcpWorkspaces ?? []).map((entry) => normalizeWorkspaceTrustPath(entry)),
  );
  const workspaceTrustedForMcp = trustedWorkspaces.has(normalizeWorkspaceTrustPath(root));
  const mcpJsonPath = projectMcpConfigPath(root);
  const projectMcp = await readOptionalProjectMcpJson(mcpJsonPath);

  const mergedMcpServers: Record<string, NonNullable<ProviderCatalog['mcpServers']>[string]> = {};
  const mcpServerMeta: Record<string, McpServerMeta> = {};

  const primaryMcpServers = resolvedCatalog?.mcpServers;
  if (primaryMcpServers && configSource !== 'none') {
    for (const [id, server] of Object.entries(primaryMcpServers)) {
      mergedMcpServers[id] = server;
      mcpServerMeta[id] = {
        scope: configSource,
        source: configPath ?? configSource,
        trusted,
      };
    }
  }

  if ((configSource === 'workspace' || configSource === 'none') && userCatalog?.mcpServers) {
    const userPath = userConfigPath(env);
    for (const [id, server] of Object.entries(userCatalog.mcpServers)) {
      if (Object.hasOwn(mergedMcpServers, id)) continue;
      mergedMcpServers[id] = server;
      mcpServerMeta[id] = {
        scope: 'user',
        source: userPath,
        trusted: true,
      };
    }
  }

  if (projectMcp.servers) {
    for (const [id, server] of Object.entries(projectMcp.servers)) {
      if (Object.hasOwn(mergedMcpServers, id)) continue;
      mergedMcpServers[id] = server;
      mcpServerMeta[id] = {
        scope: 'project',
        source: mcpJsonPath,
        trusted: workspaceTrustedForMcp,
        fromProjectMcpJson: true,
      };
    }
  }

  const hasMergedMcp = Object.keys(mergedMcpServers).length > 0;
  // A workspace-controlled TOML cannot select which Host secret to send to a remote endpoint.
  const webSearch = trusted ? resolvedCatalog?.webSearch : userCatalog?.webSearch;
  return {
    catalog: modes ? { ...(resolvedCatalog ?? { profiles: [], taskProfiles: {} }), modes } : resolvedCatalog,
    configSource,
    configPath,
    trustedMcp: trusted,
    trustedPlugins: trusted,
    modePluginSources,
    modePackageDirectories,
    ...(webSearch ? { webSearch } : {}),
    ...(hasMergedMcp ? { mcpServers: mergedMcpServers, mcpServerMeta } : {}),
    ...(projectMcp.error ? { mcpJsonError: projectMcp.error } : {}),
  };
}

function invalid() {
  return new RuntimeError('INVALID_CONFIG', 'Invalid Host configuration');
}
