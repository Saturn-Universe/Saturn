import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gte, valid } from 'semver';
import { saturnHomeDir } from '@saturn-universe/protocol';
import { withSqliteWriteLock } from './config-lock.js';
import type { ChoicePrompt } from './composer.js';
import { checkForUpdate } from './update-notifier.js';

const packageName = '@saturn-universe/cli';
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const registry = 'https://registry.npmjs.org/';
const exec = promisify(execFile);

interface Command {
  readonly file: string;
  readonly args: readonly string[];
}

interface NpmInstallation {
  readonly npm: Command;
  readonly root: string;
  readonly prefix: string;
}

export interface SelfUpdatePlan {
  readonly current: string;
  readonly target: string;
  readonly installation: NpmInstallation;
}

export function updateChoice(plan: SelfUpdatePlan, running: boolean): ChoicePrompt {
  return {
    title: 'Saturn 更新',
    subtitle: `${plan.current} → ${plan.target}`,
    options: [
      { id: 'install', label: running ? '结束后更新' : '立即更新' },
      { id: 'close', label: '关闭' },
    ],
  };
}

function pathDirectories(): string[] {
  return (process.env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir));
}

async function firstAccessible(files: readonly string[], mode = constants.F_OK): Promise<string | undefined> {
  for (const file of files) {
    try {
      await access(file, mode);
      return file;
    } catch {
      // Try the next absolute path.
    }
  }
}

async function findNpm(): Promise<Command | undefined> {
  const directories = [path.dirname(process.execPath), ...pathDirectories()];
  if (process.platform === 'win32') {
    const script = await firstAccessible(
      directories.map((dir) => path.join(dir, 'node_modules/npm/bin/npm-cli.js')),
    );
    if (script) return { file: process.execPath, args: [script] };
  } else {
    const file = await firstAccessible(
      directories.map((dir) => path.join(dir, 'npm')),
      constants.X_OK,
    );
    if (file) return { file, args: [] };
  }
}

async function withUpdateDirectory<T>(work: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'saturn-update-'));
  try {
    return await work(cwd);
  } finally {
    await rmdir(cwd).catch(() => undefined);
  }
}

async function npmPath(npm: Command, command: 'root' | 'prefix', cwd: string): Promise<string> {
  const { stdout } = await exec(npm.file, [...npm.args, command, '--global'], { cwd, timeout: 10_000 });
  const result = stdout.trim();
  if (!path.isAbsolute(result) || /[\r\n]/.test(result)) throw new Error('无法确认 npm 全局安装目录。');
  return result;
}

async function resolveNpmInstallation(): Promise<NpmInstallation> {
  const npm = await findNpm();
  if (!npm) throw new Error('找不到 npm，请用原安装方式更新 Saturn。');
  return withUpdateDirectory(async (cwd) => {
    const [modules, prefix] = await Promise.all([npmPath(npm, 'root', cwd), npmPath(npm, 'prefix', cwd)]);
    const expected = path.join(modules, packageName);
    const info = await lstat(expected).catch(() => undefined);
    if (!info?.isDirectory() || path.relative(await realpath(expected), await realpath(packageDir)) !== '') {
      throw new Error(
        '当前 Saturn 不是这套 npm 的全局安装。源码版请更新源码后重新构建，其他安装请用原安装方式更新。',
      );
    }
    return { npm, root: await realpath(expected), prefix };
  });
}

export async function prepareSelfUpdate(): Promise<
  SelfUpdatePlan | { readonly current: string; readonly target?: never }
> {
  const { current, target } = await checkForUpdate();
  if (!target) return { current };
  return { current, target, installation: await resolveNpmInstallation() };
}

function installVersion(installation: NpmInstallation, version: string, cwd: string): Promise<void> {
  const { npm, prefix } = installation;
  const args = [
    ...npm.args,
    'install',
    '--global',
    '--prefix',
    prefix,
    `${packageName}@${version}`,
    '--registry',
    registry,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(npm.file, args, { cwd, stdio: 'inherit' });
    child.once('error', (error) => reject(new Error(`无法启动 npm，请重试。${error.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`npm 安装失败（${code ?? signal ?? '未知状态'}），请重试。`));
    });
  });
}

async function verifyLauncher(launcher: string, cwd: string): Promise<string> {
  const options = { cwd, timeout: 15_000, windowsHide: true };
  if (process.platform !== 'win32') return (await exec(launcher, ['--version'], options)).stdout.trim();
  const command = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  // The command text is fixed. cmd expands the verified launcher path once, inside quotes.
  const { stdout } = await exec(command, ['/d', '/v:off', '/s', '/c', '""%SATURN_UPDATE_SHIM%" --version"'], {
    ...options,
    env: { ...process.env, SATURN_UPDATE_SHIM: launcher },
    windowsVerbatimArguments: true,
  });
  return stdout.trim();
}

export async function installSelfUpdate(
  plan: SelfUpdatePlan,
  writeLine: (message: string) => void,
): Promise<void> {
  const { installation, target } = plan;
  const locks = path.join(saturnHomeDir({}), 'update');
  await mkdir(locks, { recursive: true, mode: 0o700 });
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? installation.root.toLowerCase() : installation.root)
    .digest('hex');
  await withSqliteWriteLock(
    path.join(locks, `${key}.lock`),
    () => new Error('另一个 Saturn 更新正在执行，请稍后重试。'),
    () =>
      withUpdateDirectory(async (cwd) => {
        const manifest = JSON.parse(await readFile(path.join(installation.root, 'package.json'), 'utf8')) as {
          version: string;
        };
        const installed =
          valid(manifest.version) && gte(manifest.version, target) ? manifest.version : undefined;
        if (!installed) {
          writeLine(`正在通过 npm 更新 Saturn ${manifest.version} → ${target}…`);
          await installVersion(installation, target, cwd);
        }
        const bin =
          process.platform === 'win32' ? installation.prefix : path.join(installation.prefix, 'bin');
        const launcherName = process.platform === 'win32' ? 'saturn.cmd' : 'saturn';
        const launcher = path.join(bin, launcherName);
        const expected = installed ?? target;
        const actual = await verifyLauncher(launcher, cwd).catch(() => undefined);
        if (actual !== expected)
          throw new Error(`无法确认 ${launcher} 已安装 Saturn ${expected}，请检查安装后重试。`);
        writeLine(
          installed ? `Saturn ${actual} 已是最新版本。` : `已安装 Saturn ${actual}。请重新打开 Saturn。`,
        );
        const fromPath = await firstAccessible(pathDirectories().map((dir) => path.join(dir, launcherName)));
        if (fromPath && path.relative(await realpath(launcher), await realpath(fromPath)) !== '') {
          writeLine(`PATH 当前优先使用 ${fromPath}。本次更新的是 ${launcher}。`);
        }
      }),
  );
}
