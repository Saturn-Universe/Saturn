import { access, chmod, readFile, writeFile } from 'node:fs/promises';
import { parse, stringify, type TomlTable } from 'smol-toml';
import {
  saturnHomeDir,
  userAuthCredentialsPath,
  userConfigPath,
  userCredentialsPath,
  userEnvPath,
  workspaceConfigPath,
  workspaceEnvPath,
} from '@saturn-universe/protocol';
import type { PermissionMode } from '@saturn-universe/protocol';
import { atomicWriteText } from './config-file.js';
import { CommandError } from './cli-diagnostics.js';
import { withUserConfigLock } from './config-lock.js';

export interface ConfigFileStatus {
  readonly path: string;
  readonly exists: boolean;
}

export interface UserConfigInspection {
  readonly saturnHome: string;
  readonly workdir: string;
  readonly files: {
    readonly workspaceConfig: ConfigFileStatus;
    readonly userConfig: ConfigFileStatus;
    readonly userCredentials: ConfigFileStatus;
    readonly userEnv: ConfigFileStatus;
    readonly authCredentials: ConfigFileStatus;
    readonly workspaceEnv: ConfigFileStatus;
  };
}

export interface InitUserConfigResult {
  readonly saturnHome: string;
  readonly configPath: string;
  readonly credentialsPath: string;
  readonly configCreated: boolean;
  readonly credentialsCreated: boolean;
}

export interface UserConfigDefaultsPatch {
  readonly defaultProfile?: string | null;
  readonly permissionMode?: PermissionMode | null;
  readonly reasoningEffort?: string | null;
  readonly workerReasoningEffort?: string | null;
  readonly modeRef?: string | null;
}

export interface SaveUserConfigResult {
  readonly configPath: string;
  readonly created: boolean;
  readonly workspaceConfigOverrides: boolean;
  readonly workspaceConfigPath?: string;
}

const STARTER_CONFIG_TOML = `version = 1
default_profile = "openai/gpt-4.1"
workspace_tools = true

[run_defaults]
permission_mode = "default"
# mode_ref = "default@1"
# max_total_tokens = 0  # Default 0 means no hard total-token cap; set a positive integer to enforce a Run token budget
model_timeout_ms = 120000
# subagent_wall_time_ms = 900000  # Subagents/workers are time-limited; main agent has no wall-clock limit by default
# reasoning_effort = "high"  # Applied automatically when the selected profile enables reasoningModel = true
# worker_reasoning_effort = "medium"

# Run \`saturn provider add\` to discover models and save credentials.
[providers.openai]
base_url = "https://api.openai.com/v1"
protocol = "openai-responses"
credential_ref = "env:SATURN_PROVIDER_OPENAI_API_KEY"
models = ["gpt-4.1"]

# Example team preset (use with \`/team --preset review <task>\` or \`--team-preset review\`):
# [team_presets.review]
# concurrency = 2
#
# [[team_presets.review.members]]
# id = "reviewer"
# parent = "main"
# task = "Review the workspace for: {{prompt}}"
`;

const STARTER_CREDENTIALS_TOML = `version = 1

[credentials]
SATURN_PROVIDER_OPENAI_API_KEY = ""
# SATURN_CUSTOM_API_KEY = ""
`;

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function inspectUserConfig(
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UserConfigInspection> {
  const saturnHome = saturnHomeDir(env);
  const paths = {
    workspaceConfig: workspaceConfigPath(workdir),
    userConfig: userConfigPath(env),
    userCredentials: userCredentialsPath(env),
    authCredentials: userAuthCredentialsPath(env),
    userEnv: userEnvPath(env),
    workspaceEnv: workspaceEnvPath(workdir),
  };
  const [workspaceConfig, userConfig, userCredentials, userEnv, workspaceEnv, authCredentials] =
    await Promise.all([
      fileExists(paths.workspaceConfig),
      fileExists(paths.userConfig),
      fileExists(paths.userCredentials),
      fileExists(paths.userEnv),
      fileExists(paths.workspaceEnv),
      fileExists(paths.authCredentials),
    ]);
  return {
    saturnHome,
    workdir,
    files: {
      workspaceConfig: { path: paths.workspaceConfig, exists: workspaceConfig },
      userConfig: { path: paths.userConfig, exists: userConfig },
      userCredentials: { path: paths.userCredentials, exists: userCredentials },
      userEnv: { path: paths.userEnv, exists: userEnv },
      workspaceEnv: { path: paths.workspaceEnv, exists: workspaceEnv },
      authCredentials: { path: paths.authCredentials, exists: authCredentials },
    },
  };
}

async function writeStarterFile(
  target: string,
  content: string,
  force: boolean,
  mode?: number,
): Promise<boolean> {
  try {
    await writeFile(target, content, { encoding: 'utf8', flag: force ? 'w' : 'wx' });
    if (process.platform !== 'win32' && mode !== undefined) await chmod(target, mode);
    return true;
  } catch (error) {
    if (!force && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

export async function initUserConfig(
  force = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InitUserConfigResult> {
  return withUserConfigLock({ env }, async () => {
    const saturnHome = saturnHomeDir(env);
    if (process.platform !== 'win32') await chmod(saturnHome, 0o700);
    const configPath = userConfigPath(env);
    const credentialsPath = userCredentialsPath(env);
    const configCreated = await writeStarterFile(configPath, STARTER_CONFIG_TOML, force);
    const credentialsCreated = await writeStarterFile(
      credentialsPath,
      STARTER_CREDENTIALS_TOML,
      force,
      0o600,
    );
    return {
      saturnHome,
      configPath,
      credentialsPath,
      configCreated,
      credentialsCreated,
    };
  });
}

function asTomlTable(value: unknown, label: string): TomlTable {
  if (value === undefined) return {};
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value))
  ) {
    return value as TomlTable;
  }
  throw new Error(`Invalid TOML table for ${label}`);
}

export async function updateUserConfigToml(
  mutate: (config: TomlTable) => void,
  options: { readonly env?: NodeJS.ProcessEnv; readonly workdir?: string } = {},
): Promise<SaveUserConfigResult> {
  const env = options.env ?? process.env;
  const configPath = userConfigPath(env);
  const workspacePath = options.workdir ? workspaceConfigPath(options.workdir) : undefined;
  const workspaceConfigOverrides = workspacePath ? await fileExists(workspacePath) : false;

  return withUserConfigLock({ env }, async () => {
    let created = false;
    let existingText: string | undefined;
    try {
      existingText = await readFile(configPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      created = true;
    }

    let parsed: TomlTable;
    try {
      parsed = parse(existingText ?? STARTER_CONFIG_TOML);
    } catch {
      throw new CommandError('INVALID_CONFIG', `TOML 语法无效 · ${configPath}`);
    }
    if (parsed.version !== undefined && parsed.version !== 1) {
      throw new CommandError('INVALID_CONFIG', 'Unsupported config.toml version.');
    }
    const config: TomlTable = { version: 1, ...parsed };
    mutate(config);

    const nextToml = stringify(config);
    parse(nextToml);
    await atomicWriteText(configPath, nextToml, 0o600);
    return {
      configPath,
      created,
      workspaceConfigOverrides,
      ...(workspaceConfigOverrides && workspacePath ? { workspaceConfigPath: workspacePath } : {}),
    };
  });
}

function patchOptionalString(target: TomlTable, key: string, value: string | null | undefined): void {
  if (value === undefined) return;
  if (value === null) {
    delete target[key];
  } else {
    target[key] = value;
  }
}

export async function syncUserConfigDefaults(
  patch: UserConfigDefaultsPatch,
  options: { readonly env?: NodeJS.ProcessEnv; readonly workdir?: string } = {},
): Promise<SaveUserConfigResult> {
  return updateUserConfigToml((config) => {
    patchOptionalString(config, 'default_profile', patch.defaultProfile);

    const hasRunDefaultPatch =
      patch.permissionMode !== undefined ||
      patch.reasoningEffort !== undefined ||
      patch.workerReasoningEffort !== undefined ||
      patch.modeRef !== undefined;
    if (!hasRunDefaultPatch) return;

    const hadRunDefaults = Object.hasOwn(config, 'run_defaults') && config.run_defaults !== undefined;
    const runDefaults = { ...asTomlTable(config.run_defaults, 'run_defaults') };
    patchOptionalString(runDefaults, 'permission_mode', patch.permissionMode);
    patchOptionalString(runDefaults, 'reasoning_effort', patch.reasoningEffort);
    patchOptionalString(runDefaults, 'worker_reasoning_effort', patch.workerReasoningEffort);
    patchOptionalString(runDefaults, 'mode_ref', patch.modeRef);

    if (Object.keys(runDefaults).length > 0 || hadRunDefaults) {
      config.run_defaults = runDefaults;
    } else {
      delete config.run_defaults;
    }
  }, options);
}
