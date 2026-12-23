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
import { environmentProvider, parseProviderToml } from './provider-catalog.js';
import type { ProviderCatalog } from './provider-catalog.js';
import { loadModeConfiguration } from './mode-configuration.js';

export type ConfigSource = 'explicit' | 'workspace' | 'user' | 'none';

export interface McpServerMeta {
  readonly scope: Exclude<ConfigSource, 'none'> | 'project';
  readonly source: string;
  readonly trusted: boolean;
  readonly fromProjectMcpJson?: boolean;
}

export { parseHostArguments } from './host-arguments.js';

async function readOptionalUserCatalog(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  purpose?: 'list' | 'write' | { discover: string },
): Promise<ProviderCatalog | undefined> {
  try {
    const text = await readFile(userConfigPath(env), { encoding: 'utf8', ...(signal ? { signal } : {}) });
    return parseProviderToml(text, purpose ? { source: 'user', purpose } : undefined);
  } catch (error) {
    signal?.throwIfAborted();
    if (purpose && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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

export async function loadProviderConfiguration(
  root: string,
  explicitFile?: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  purpose?: 'list' | 'write' | { discover: string },
) {
  if (explicitFile && path.extname(explicitFile).toLowerCase() !== '.toml') throw invalid();
  const userFilename = userConfigPath(env);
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
      filename: userFilename,
      optional: true,
      source: 'user' as const,
    },
  ];

  let resolvedCatalog: ProviderCatalog | undefined;
  let configSource: ConfigSource = 'none';
  let configPath: string | undefined;

  for (const candidate of candidates) {
    const { optional, source } = candidate;
    const filename = path.resolve(candidate.filename);
    let text: string;
    try {
      text = await readFile(filename, { encoding: 'utf8', ...(signal ? { signal } : {}) });
    } catch (error) {
      signal?.throwIfAborted();
      if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw invalid();
    }
    configSource = source;
    configPath = filename;
    resolvedCatalog = parseProviderToml(text, purpose ? { source, purpose } : undefined);
    break;
  }

  const usesUserFile =
    configPath !== undefined &&
    normalizeWorkspaceTrustPath(configPath) === normalizeWorkspaceTrustPath(userFilename);
  const userCatalog = usesUserFile
    ? resolvedCatalog
    : await readOptionalUserCatalog(env, signal, configSource === 'workspace' ? purpose : undefined);
  const workspace = configSource === 'workspace' ? resolvedCatalog : undefined;
  let catalog = resolvedCatalog;
  const userProfileNames = new Set<string>();
  if (usesUserFile) {
    for (const { name } of userCatalog?.profiles ?? []) userProfileNames.add(name);
  } else if (workspace && userCatalog) {
    // Keep a Provider and its credential/routing settings in a single layer.
    const workspaceProviders = new Set(workspace.profiles.map(({ providerId }) => providerId));
    const workspaceNames = new Set(workspace.profiles.map(({ name }) => name));
    const userProfiles = userCatalog.profiles.filter(
      ({ providerId, name, modelId, pool }) =>
        !workspaceProviders.has(providerId) &&
        !workspaceNames.has(name) &&
        !pool?.members.some((m) => workspaceProviders.has(m.providerId)) &&
        !(
          providerId === 'pool' &&
          pool &&
          userCatalog.modelPools?.[modelId]?.members.some((m) => workspaceNames.has(m.profile))
        ),
    );
    for (const { name } of userProfiles) userProfileNames.add(name);
    const userDefault = userCatalog.defaultProfile;
    const defaultProfile =
      workspace.defaultProfile ??
      (userDefault && userProfileNames.has(userDefault) ? userDefault : undefined);
    const snapshotExclude = workspace.sandboxSnapshotExclude ?? userCatalog.sandboxSnapshotExclude;
    catalog = {
      ...workspace,
      profiles: [...workspace.profiles, ...userProfiles],
      providers: {
        ...Object.fromEntries(
          Object.entries(userCatalog.providers ?? {}).filter(([id]) => !workspaceProviders.has(id)),
        ),
        ...workspace.providers,
      },
      ...(defaultProfile ? { defaultProfile } : {}),
      ...(snapshotExclude !== undefined ? { sandboxSnapshotExclude: snapshotExclude } : {}),
    };
  }

  const environment = environmentProvider(catalog, env);
  if (environment) {
    catalog = {
      ...(catalog ?? { taskProfiles: {} }),
      defaultProfile: environment.name,
      profiles: [...(catalog?.profiles ?? []), environment],
    };
  }
  return {
    catalog,
    primaryCatalog: resolvedCatalog,
    userCatalog,
    userProfileNames,
    ...(environment ? { environmentProfile: environment.name } : {}),
    configSource: environment && configSource === 'none' ? ('environment' as const) : configSource,
    configPath,
  };
}

export function loadConfiguredModes(
  env: NodeJS.ProcessEnv,
  {
    primaryCatalog: resolvedCatalog,
    userCatalog,
    configSource,
    configPath,
  }: Pick<
    Awaited<ReturnType<typeof loadProviderConfiguration>>,
    'primaryCatalog' | 'userCatalog' | 'configSource' | 'configPath'
  >,
): ReturnType<typeof loadModeConfiguration> {
  const trusted = configSource === 'user' || configSource === 'explicit';
  return loadModeConfiguration(env, [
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
}

export async function loadHostConfiguration(
  root: string,
  explicitFile?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  catalog: ProviderCatalog | undefined;
  environmentProfile?: string;
  configSource: ConfigSource | 'environment';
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
  const {
    catalog,
    primaryCatalog: resolvedCatalog,
    userCatalog,
    environmentProfile,
    configSource,
    configPath,
  } = await loadProviderConfiguration(root, explicitFile, env);
  const trusted = configSource === 'user' || configSource === 'explicit';
  const { modes, modePluginSources, modePackageDirectories } = await loadConfiguredModes(env, {
    primaryCatalog: resolvedCatalog,
    userCatalog,
    configSource,
    configPath,
  });
  const trustedWorkspaces = new Set(
    (userCatalog?.trustedMcpWorkspaces ?? []).map((entry) => normalizeWorkspaceTrustPath(entry)),
  );
  const workspaceTrustedForMcp = trustedWorkspaces.has(normalizeWorkspaceTrustPath(root));
  const mcpJsonPath = projectMcpConfigPath(root);
  const projectMcp = await readOptionalProjectMcpJson(mcpJsonPath);

  const mergedMcpServers: Record<string, NonNullable<ProviderCatalog['mcpServers']>[string]> = {};
  const mcpServerMeta: Record<string, McpServerMeta> = {};

  const primaryMcpServers = resolvedCatalog?.mcpServers;
  if (primaryMcpServers && configSource !== 'none' && configSource !== 'environment') {
    for (const [id, server] of Object.entries(primaryMcpServers)) {
      mergedMcpServers[id] = server;
      mcpServerMeta[id] = {
        scope: configSource,
        source: configPath ?? configSource,
        trusted,
      };
    }
  }

  if (
    (configSource === 'workspace' || configSource === 'none' || configSource === 'environment') &&
    userCatalog?.mcpServers
  ) {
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
    catalog: modes ? { ...(catalog ?? { profiles: [], taskProfiles: {} }), modes } : catalog,
    ...(environmentProfile ? { environmentProfile } : {}),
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
