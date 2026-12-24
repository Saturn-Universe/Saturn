import { formatDetails } from './cli-display.js';
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs, promisify } from 'node:util';
import {
  NO_PROVIDER_CREDENTIAL,
  resolveCredentialMap,
  saturnHomeDir,
  userConfigPath,
  workspaceConfigPath,
} from '@saturn-universe/protocol';
import { loadProviderConfiguration } from '@saturn-universe/runtime-host';
import path from 'node:path';
import { CliError } from './cli-diagnostics.js';
import { checkModePackages } from './mode-cli.js';

type CheckStatus = 'ok' | 'warning' | 'error';
interface DoctorCheck {
  readonly id: 'node' | 'sqlite' | 'docker' | 'config' | 'modes';
  readonly label: string;
  readonly status: CheckStatus;
  readonly message: string;
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const minimumNodeVersion = '26.0.0';

function checkNode(): DoctorCheck {
  const version = process.versions.node;
  const supported =
    Number(version.split('.')[0]) >= Number(minimumNodeVersion.split('.')[0]) && !version.includes('-');
  return {
    id: 'node',
    label: 'Node.js',
    status: supported ? 'ok' : 'error',
    message: `${version} (requires >= ${minimumNodeVersion})`,
    details: { version, minimumVersion: minimumNodeVersion },
  };
}

function checkSqlite(): DoctorCheck {
  const check = { id: 'sqlite', label: 'SQLite' } as const;
  try {
    const Database = require('better-sqlite3') as new (filename: string) => { close(): void };
    // The driver loads its native binding when the database is opened.
    new Database(':memory:').close();
    return { ...check, status: 'ok', message: 'better-sqlite3 loaded successfully.' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return {
      ...check,
      status: 'error',
      message: `Could not open an in-memory database with better-sqlite3${code && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ''}. Verify the binding for this Node.js installation.`,
    };
  }
}

async function dockerAvailable(args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync('docker', args, {
      env,
      timeout: args[0] === 'info' ? 5_000 : 2_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

async function checkDocker(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const cliAvailable = await dockerAvailable(['--version'], env);
  const daemonAvailable = cliAvailable && (await dockerAvailable(['info'], env));
  return {
    id: 'docker',
    label: 'Docker',
    status: daemonAvailable ? 'ok' : 'warning',
    message: daemonAvailable
      ? 'Docker CLI and daemon are available.'
      : `${cliAvailable ? 'Docker daemon' : 'Docker CLI'} is unavailable. Host-backed Modes can still run.`,
    details: { cliAvailable, daemonAvailable },
  };
}

async function checkUserConfig(workdir: string, env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const check = { id: 'config', label: 'User config and default Provider' } as const;
  let loaded: Awaited<ReturnType<typeof loadProviderConfiguration>>;
  try {
    loaded = await loadProviderConfiguration(workdir, undefined, env);
  } catch {
    const workspace = workspaceConfigPath(workdir);
    const filename = await access(workspace).then(
      () => workspace,
      () => userConfigPath(env),
    );
    return {
      ...check,
      status: 'error',
      message: `Could not load ${filename}. Run saturn config check to validate the configuration.`,
      details: { config: 'invalid' },
    };
  }
  const { catalog, configPath } = loaded;
  if (!catalog) {
    return {
      ...check,
      status: 'warning',
      message: `${userConfigPath(env)} is missing.`,
      details: { config: 'missing' },
    };
  }
  const profile = catalog.profiles.find(({ name }) => name === catalog.defaultProfile);
  if (profile === undefined) {
    return {
      ...check,
      status: 'warning',
      message: 'Configuration parsed. No default Provider profile is configured.',
      details: { config: 'parsed', profile: null, model: null },
    };
  }

  try {
    const { values, secrets } = await resolveCredentialMap(workdir, env);
    const key = profile.credentialRef.slice('env:'.length);
    const noAuth = profile.credentialRef === NO_PROVIDER_CREDENTIAL;
    const credentialConfigured = noAuth || Boolean(values.get(key)?.trim());
    const credentialSource = noAuth
      ? 'none'
      : credentialConfigured
        ? Object.hasOwn(env, key)
          ? 'environment'
          : 'file'
        : null;
    const sensitiveValues = [
      ...secrets,
      ...catalog.profiles.map(({ credentialRef }) => values.get(credentialRef.slice('env:'.length))),
    ];
    const clean = (value: string) =>
      sensitiveValues.some((secret) => secret?.trim() && value.includes(secret))
        ? '[redacted]'
        : value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    const profileName = clean(profile.name);
    const model = clean(profile.modelId);
    const credential = noAuth
      ? 'not required'
      : credentialSource
        ? `available from ${credentialSource}`
        : `missing (${clean(key)})`;
    return {
      ...check,
      status: credentialConfigured ? 'ok' : 'warning',
      message: `Default profile ${profileName}, model ${model}. Credential ${credential}.`,
      details: {
        config: 'parsed',
        ...(configPath ? { path: configPath } : {}),
        profile: profileName,
        model,
        credentialConfigured,
        credentialSource,
      },
    };
  } catch {
    return {
      ...check,
      status: 'error',
      message: 'Configuration parsed. Could not load Provider credentials.',
      details: { config: 'parsed', credentialConfigured: null },
    };
  }
}

async function checkModes(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const check = { id: 'modes', label: 'Installed Mode packages' } as const;
  let healthy = 0;
  let warnings = 0;
  let errors = 0;
  try {
    for await (const result of checkModePackages(env)) {
      if (!result.ok) errors++;
      else if (result.check.warnings.length) warnings++;
      else healthy++;
    }
  } catch {
    return {
      ...check,
      status: 'error',
      message: `Could not read ${path.join(saturnHomeDir(env), 'modes')}.`,
    };
  }
  const total = healthy + warnings + errors;
  return {
    ...check,
    status: errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'ok',
    message:
      `${total} installed, ${healthy} healthy, ${warnings} with warnings, ${errors} invalid.` +
      (warnings || errors ? ' Run saturn mode check for details.' : ''),
    details: { total, healthy, warnings, errors },
  };
}

export async function runDoctorCommand(
  args: readonly string[],
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let json: boolean | undefined;
  try {
    json = parseArgs({ args, options: { json: { type: 'boolean' } } }).values.json;
  } catch {
    throw new CliError('USAGE');
  }

  const [docker, config, modes] = await Promise.all([
    checkDocker(env),
    checkUserConfig(workdir, env),
    checkModes(env),
  ]);
  const checks = [checkNode(), checkSqlite(), docker, config, modes];
  const ok = checks.every(({ status }) => status !== 'error');
  const output = json
    ? JSON.stringify({ ok, checks })
    : process.stdout.isTTY
      ? formatDetails(
          '环境检查',
          checks.map(({ id, status, label, message, details }) => {
            const name =
              {
                config: '默认模型',
                modes: '已安装模式',
                sqlite: 'SQLite',
                docker: 'Docker',
                node: 'Node.js',
              }[id] ?? label;
            const meta = {
              node: process.versions.node,
              sqlite: '可用',
              docker: '可用',
              config: String(details?.profile ?? '未设置'),
              modes: details?.total + ' 个',
            }[id];
            if (status === 'ok') return { name, status, meta };
            if (id === 'config')
              return {
                name,
                status,
                meta:
                  details?.config === 'missing' ? '未找到配置' : details?.profile ? '缺少密钥' : '需要检查',
                detail: 'saturn config check',
              };
            if (id === 'docker')
              return {
                name,
                status,
                meta: details?.cliAvailable ? '服务未启动' : '未安装',
                detail: '不依赖 Docker 的模式仍可使用。',
              };
            return { name, status, detail: id === 'modes' ? 'saturn mode check' : message };
          }),
        )
      : checks
          .map(({ status, label, message }) => `[${status.toUpperCase()}] ${label} · ${message}`)
          .join('\n');
  process.stdout.write(output + '\n');
  return ok ? 0 : 1;
}
