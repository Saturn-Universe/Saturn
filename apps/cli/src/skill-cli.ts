import { formatDetails, formatFields, writeSuccess } from './cli-display.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { parse } from 'smol-toml';
import {
  discoverAgentSkills,
  inspectSkillDirectory,
  isInsideSkillDir,
  localSkillSearchDirectories,
  projectSkillsDir,
  rewriteSkillFrontmatterName,
  builtinGuideName,
  skillNamePattern,
  userConfigPath,
  userSkillsDir,
  workspaceConfigPath,
} from '@saturn-universe/protocol';
import type { DiscoveredSkill, ExplicitSkillEntry } from '@saturn-universe/protocol';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { topicHelp, unknownCommand } from './cli-help.js';

const execFileAsync = promisify(execFile);

const skillHelp = topicHelp('skill');

interface ParsedGitRef {
  readonly repoUrl: string;
  readonly subpath?: string;
  readonly ref?: string;
}

function assertSafeGitArg(value: string, label: string): void {
  if (value.startsWith('-') || /[\x00-\x1f\x7f]/.test(value)) {
    throw new UsageError(`Invalid ${label}.`);
  }
}

function parseRemoteSkillSource(source: string): ParsedGitRef | undefined {
  if (source.startsWith('github:')) {
    const raw = source.slice('github:'.length).trim();
    const hashIdx = raw.indexOf('#');
    const withoutRef = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
    const ref = hashIdx >= 0 ? raw.slice(hashIdx + 1).trim() || undefined : undefined;
    const parts = withoutRef.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new UsageError('Invalid github: skill reference. Expected github:owner/repo[/subpath].');
    }
    const [owner, repo, ...subParts] = parts;
    assertSafeGitArg(owner!, 'GitHub owner');
    assertSafeGitArg(repo!, 'GitHub repository');
    if (ref) assertSafeGitArg(ref, 'Git branch or tag');
    const repoName = repo!.endsWith('.git') ? repo! : `${repo!}.git`;
    const subpath = subParts.length ? subParts.join('/') : undefined;
    return {
      repoUrl: `https://github.com/${owner}/${repoName}`,
      ...(subpath ? { subpath } : {}),
      ...(ref ? { ref } : {}),
    };
  }
  if (/^(?:https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(source) || source.endsWith('.git')) {
    const hashIdx = source.indexOf('#');
    const repoUrl = hashIdx >= 0 ? source.slice(0, hashIdx) : source;
    const ref = hashIdx >= 0 ? source.slice(hashIdx + 1).trim() || undefined : undefined;
    assertSafeGitArg(repoUrl, 'Git repository URL');
    if (ref) assertSafeGitArg(ref, 'Git branch or tag');
    return {
      repoUrl,
      ...(ref ? { ref } : {}),
    };
  }
  return undefined;
}

async function runGit(args: readonly string[], cwd?: string): Promise<void> {
  try {
    await execFileAsync('git', [...args], {
      ...(cwd ? { cwd } : {}),
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const detail =
      err.code === 'ENOENT'
        ? '`git` executable is required to install remote skills.'
        : err.killed || err.signal === 'SIGTERM'
          ? 'Git clone timed out after 60s. Check network connectivity and repository credentials.'
          : 'Could not clone the Skill. Check the Git URL, access, and branch or tag.';
    throw new CommandError('SKILL_INSTALL_FAILED', detail);
  }
}

async function cloneSkillSource(remote: ParsedGitRef, cloneDir: string): Promise<string> {
  const branchArgs = remote.ref ? ['--branch', remote.ref] : [];
  if (remote.subpath) {
    try {
      await runGit([
        'clone',
        '--depth',
        '1',
        '--filter=blob:none',
        '--sparse',
        ...branchArgs,
        '--',
        remote.repoUrl,
        cloneDir,
      ]);
      await runGit(['-C', cloneDir, 'sparse-checkout', 'set', '--no-cone', '--', remote.subpath]);
    } catch {
      await rm(cloneDir, { recursive: true, force: true });
      await runGit(['clone', '--depth', '1', ...branchArgs, '--', remote.repoUrl, cloneDir]);
    }
    const candidate = path.resolve(cloneDir, remote.subpath);
    if (!isInsideSkillDir(cloneDir, candidate)) {
      throw new UsageError('Invalid Skill subpath. Use a path inside the repository.');
    }
    return candidate;
  }
  await runGit(['clone', '--depth', '1', ...branchArgs, '--', remote.repoUrl, cloneDir]);
  return cloneDir;
}

async function readLegacyExplicitSkills(
  workdir: string,
  env: NodeJS.ProcessEnv,
): Promise<Readonly<Record<string, ExplicitSkillEntry>> | undefined> {
  for (const candidate of [workspaceConfigPath(workdir), userConfigPath(env)]) {
    try {
      const text = await readFile(candidate, 'utf8');
      const parsed = parse(text);
      if (parsed.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) {
        return parsed.skills as unknown as Readonly<Record<string, ExplicitSkillEntry>>;
      }
    } catch {
      // Try next config candidate.
    }
  }
  return undefined;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function copySkillTreeSafely(sourceRealDir: string, destinationDir: string): Promise<void> {
  await mkdir(path.dirname(destinationDir), { recursive: true });
  await cp(sourceRealDir, destinationDir, {
    recursive: true,
    dereference: false,
    filter: async (src) => {
      const rel = path.relative(sourceRealDir, src);
      if (!rel) return true;
      const segments = rel.split(path.sep);
      if (segments.some((seg) => seg === '.git' || seg === 'node_modules' || /^\.env(?:\..*)?$/i.test(seg))) {
        return false;
      }
      try {
        const linkStat = await lstat(src);
        if (linkStat.isSymbolicLink()) {
          const targetReal = await realpath(src);
          return isInsideSkillDir(sourceRealDir, targetReal);
        }
      } catch {
        return false;
      }
      return true;
    },
  });
}

export interface SkillAddResult {
  readonly name: string;
  readonly description: string;
  readonly scope: 'user' | 'project';
  readonly path: string;
  readonly resources: readonly string[];
}

export interface SkillRemoveResult {
  readonly name: string;
  readonly scope: 'user' | 'project';
  readonly path: string;
}

export async function listDiscoveredSkillsCli(
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly DiscoveredSkill[]> {
  const explicitSkills = await readLegacyExplicitSkills(workdir, env);
  return discoverAgentSkills(workdir, {
    env,
    ...(explicitSkills ? { explicitSkills } : {}),
  });
}

export async function addSkillCli(
  workdir: string,
  source: string,
  options: {
    readonly scope?: 'user' | 'project';
    readonly name?: string;
    readonly force?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<SkillAddResult> {
  const env = options.env ?? process.env;
  const scope = options.scope ?? 'user';
  const targetRoot = scope === 'project' ? projectSkillsDir(workdir) : userSkillsDir(env);

  let tempCloneRoot: string | undefined;
  let sourceDir: string;
  const remote = parseRemoteSkillSource(source);

  try {
    if (remote) {
      tempCloneRoot = await mkdtemp(path.join(os.tmpdir(), 'saturn-skill-clone-'));
      sourceDir = await cloneSkillSource(remote, path.join(tempCloneRoot, 'repo'));
    } else {
      const resolvedLocal = path.resolve(workdir, source);
      const localStat = await stat(resolvedLocal).catch(() => undefined);
      if (!localStat) {
        throw new CommandError('NOT_FOUND', `Skill source not found: ${source}`);
      }
      sourceDir =
        localStat.isFile() && path.basename(resolvedLocal) === 'SKILL.md'
          ? path.dirname(resolvedLocal)
          : resolvedLocal;
    }

    const inspected = await inspectSkillDirectory(sourceDir).catch(() => {
      throw new CommandError('SKILL_INVALID', 'Could not read a valid SKILL.md at the selected source.');
    });
    const finalName = options.name?.trim() || inspected.name;
    if (finalName === builtinGuideName) {
      throw new UsageError('saturn-guide is built in. Choose a different name with --name.');
    }
    if (!skillNamePattern.test(finalName)) {
      throw new UsageError('Invalid Skill name. Use 1–64 letters, digits, dots, underscores or hyphens.');
    }

    const targetDir = path.join(targetRoot, finalName);
    if (await pathExists(targetDir)) {
      if (!options.force) {
        throw new CommandError(
          'ALREADY_EXISTS',
          `Skill "${finalName}" already exists at ${targetDir} (pass --force to overwrite).`,
        );
      }
    }

    await mkdir(targetRoot, { recursive: true });
    const stagingDir = path.join(targetRoot, `.staging-${finalName}-${randomUUID()}`);
    const backupDir = path.join(targetRoot, `.backup-${finalName}-${randomUUID()}`);
    let movedToBackup = false;
    try {
      await copySkillTreeSafely(inspected.rootDir, stagingDir);
      if (options.name?.trim()) {
        const stagedMd = path.join(stagingDir, 'SKILL.md');
        const originalMd = await readFile(stagedMd, 'utf8');
        await writeFile(stagedMd, rewriteSkillFrontmatterName(originalMd, finalName), 'utf8');
      }
      if (options.force && (await pathExists(targetDir))) {
        await rename(targetDir, backupDir);
        movedToBackup = true;
      }
      await rename(stagingDir, targetDir);
      if (movedToBackup) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      if (movedToBackup && !(await pathExists(targetDir))) {
        await rename(backupDir, targetDir).catch(() => {});
      }
      throw error;
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }

    return {
      name: finalName,
      description: inspected.description,
      scope,
      path: targetDir,
      resources: inspected.resources,
    };
  } finally {
    if (tempCloneRoot) {
      await rm(tempCloneRoot, { recursive: true, force: true });
    }
  }
}

export async function removeSkillCli(
  workdir: string,
  name: string,
  options: {
    readonly scope?: 'user' | 'project';
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<SkillRemoveResult> {
  const trimmed = name.trim();
  if (!skillNamePattern.test(trimmed)) {
    throw new UsageError('Invalid Skill name. Use 1–64 letters, digits, dots, underscores or hyphens.');
  }
  const env = options.env ?? process.env;
  for (const { dir, scope } of localSkillSearchDirectories(workdir, env)) {
    if (options.scope && scope !== options.scope) continue;
    const candidate = path.join(dir, trimmed);
    if (await pathExists(candidate)) {
      await rm(candidate, { recursive: true, force: true });
      return { name: trimmed, scope, path: candidate };
    }
  }
  throw new CommandError(
    'NOT_FOUND',
    `Skill "${trimmed}" not found${options.scope ? ` in ${options.scope} scope` : ' in project or user skill directories'}.`,
  );
}

function parseScopeFlag(raw: string | undefined): 'user' | 'project' | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'user' || raw === 'project') return raw;
  throw new UsageError('--scope 仅支持 user 或 project。');
}

export interface SkillCheckEntry {
  readonly path: string;
  readonly scope?: 'user' | 'project';
  readonly ok: boolean;
  readonly name?: string;
  readonly description?: string;
  readonly resources?: readonly string[];
  readonly error?: string;
}

export async function checkSkillsCli(
  workdir: string,
  targetPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly SkillCheckEntry[]> {
  if (targetPath) {
    const resolved = path.resolve(workdir, targetPath);
    const info = await stat(resolved).catch(() => undefined);
    if (!info) {
      return [{ path: resolved, ok: false, error: `路径不存在: ${targetPath}` }];
    }
    const dir = info.isFile() && path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
    try {
      const inspected = await inspectSkillDirectory(dir);
      return [
        {
          path: inspected.rootDir,
          ok: true,
          name: inspected.name,
          description: inspected.description,
          resources: inspected.resources,
        },
      ];
    } catch (error) {
      return [
        {
          path: dir,
          ok: false,
          error: error instanceof Error ? error.message : '无效的 SKILL.md',
        },
      ];
    }
  }

  const results: SkillCheckEntry[] = [];
  for (const { dir, scope } of localSkillSearchDirectories(workdir, env)) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(dir, entry.name);
      try {
        const inspected = await inspectSkillDirectory(skillDir);
        results.push({
          path: inspected.rootDir,
          scope,
          ok: true,
          name: inspected.name,
          description: inspected.description,
          resources: inspected.resources,
        });
      } catch (error) {
        results.push({
          path: skillDir,
          scope,
          ok: false,
          error: error instanceof Error ? error.message : '无效的 SKILL.md',
        });
      }
    }
  }
  return results;
}

export async function runSkillCommand(
  args: readonly string[],
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const sub = args[0]?.toLowerCase() ?? 'list';
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    process.stdout.write(skillHelp + '\n');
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
    const skills = await listDiscoveredSkillsCli(workdir, env);
    if (parsed.values.json) {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          skills: skills.map(({ name, description, scope, source, resources, rootDir }) => ({
            name,
            description,
            scope,
            source,
            resources,
            path: rootDir,
          })),
        }) + '\n',
      );
      return;
    }
    if (process.stdout.isTTY) {
      process.stdout.write(
        formatDetails(
          '技能',
          skills.map((s) => ({
            name: s.name,
            meta: s.scope + (s.resources.length ? '  ·  ' + s.resources.length + ' 个资源' : ''),
          })),
          '尚未发现已安装的 Skill。',
        ) + '\n',
      );
      return;
    }
    if (!skills.length) {
      process.stdout.write('尚未发现已安装的技能。\n');
      return;
    }
    for (const skill of skills) {
      const extra = skill.resources.length ? ` (${skill.resources.length} resources)` : '';
      process.stdout.write(
        `[${skill.scope}] ${skill.name} — ${skill.description}${extra} (${skill.rootDir})\n`,
      );
    }
    return;
  }

  if (sub === 'show' || sub === 'info') {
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
      throw new UsageError('用法：saturn skill show <name> [--json]');
    }
    const name = parsed.positionals[0];
    if (!name || parsed.positionals.length > 1) {
      throw new UsageError('用法：saturn skill show <name> [--json]');
    }
    const skills = await listDiscoveredSkillsCli(workdir, env);
    const found = skills.find((item) => item.name === name);
    if (!found) {
      throw new CommandError('NOT_FOUND', `Skill "${name}" not found.`);
    }
    const content = await readFile(path.join(found.rootDir, 'SKILL.md'), 'utf8').catch(() => '');
    if (parsed.values.json) {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          skill: {
            name: found.name,
            description: found.description,
            scope: found.scope,
            source: found.source,
            path: found.rootDir,
            ...(found.license ? { license: found.license } : {}),
            ...(found.compatibility ? { compatibility: found.compatibility } : {}),
            resources: found.resources,
            content,
          },
        }) + '\n',
      );
      return;
    }
    if (process.stdout.isTTY) {
      process.stdout.write(
        formatFields(
          '技能',
          [
            ['范围', found.scope],
            ['来源', found.source],
            ['路径', found.rootDir],
            ['说明', found.description],
            ['许可', found.license ?? '—'],
            ['兼容性', found.compatibility ?? '—'],
            ['资源', found.resources.join(', ') || '—'],
          ],
          found.name,
        ) +
          '\n' +
          (content ? '\n' + content.trimEnd() + '\n' : ''),
      );
      return;
    }
    const lines = [
      `Skill: ${found.name} [${found.scope}]`,
      `  source:      ${found.source}`,
      `  path:        ${found.rootDir}`,
      `  description: ${found.description}`,
      ...(found.license ? [`  license:     ${found.license}`] : []),
      ...(found.compatibility ? [`  compat:      ${found.compatibility}`] : []),
      `  resources:   ${found.resources.length ? found.resources.join(', ') : '(none)'}`,
      ...(content ? ['', content.trimEnd()] : []),
    ];
    process.stdout.write(lines.join('\n') + '\n');
    return;
  }

  if (sub === 'check') {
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
      throw new UsageError('用法：saturn skill check [path] [--json]');
    }
    if (parsed.positionals.length > 1) {
      throw new UsageError('用法：saturn skill check [path] [--json]');
    }
    const entries = await checkSkillsCli(workdir, parsed.positionals[0], env);
    const failed = entries.filter((entry) => !entry.ok);
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: failed.length === 0, skills: entries }) + '\n');
      if (failed.length > 0) {
        throw new CommandError('SKILL_INVALID', `${failed.length} 个 Skill 检查未通过。`);
      }
      return;
    }
    if (!entries.length) {
      process.stdout.write('未发现可检查的本地技能目录。\n');
      return;
    }
    if (process.stdout.isTTY) {
      process.stdout.write(
        formatDetails(
          '技能检查',
          entries.map((entry) =>
            entry.ok
              ? { status: 'ok', name: entry.name ?? entry.path, meta: entry.scope ?? '', path: entry.path }
              : { status: 'error', name: entry.path, detail: entry.error ?? '检查失败' },
          ),
        ) + '\n',
      );
    } else
      for (const entry of entries) {
        const scopeTag = entry.scope ? `[${entry.scope}] ` : '';
        if (entry.ok) {
          process.stdout.write(`✓ ${scopeTag}${entry.name} (${entry.path})\n`);
        } else {
          process.stdout.write(`✗ ${scopeTag}${entry.path} — ${entry.error}\n`);
        }
      }
    if (failed.length > 0) {
      throw new CommandError('SKILL_INVALID', `${failed.length} 个 Skill 检查未通过。`);
    }
    return;
  }

  if (sub === 'add') {
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        strict: true,
        options: {
          scope: { type: 'string' },
          name: { type: 'string' },
          force: { type: 'boolean' },
          json: { type: 'boolean' },
        },
      });
    } catch {
      throw new CliError('USAGE');
    }
    const source = parsed.positionals[0];
    if (!source || parsed.positionals.length > 1) {
      throw new CliError('USAGE');
    }
    const scope = parseScopeFlag(parsed.values.scope as string | undefined) ?? 'user';
    const result = await addSkillCli(workdir, source, {
      scope,
      ...(typeof parsed.values.name === 'string' ? { name: parsed.values.name } : {}),
      force: Boolean(parsed.values.force),
      env,
    });
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, skill: result }) + '\n');
    } else {
      writeSuccess(
        '已安装技能 ' + result.name + ' · ' + result.scope,
        `Installed skill "${result.name}" (${result.scope}) at ${result.path}`,
      );
    }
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
    if (!name || parsed.positionals.length > 1) {
      throw new CliError('USAGE');
    }
    const scope = parseScopeFlag(parsed.values.scope as string | undefined);
    const result = await removeSkillCli(workdir, name, {
      ...(scope ? { scope } : {}),
      env,
    });
    if (parsed.values.json) {
      process.stdout.write(JSON.stringify({ ok: true, removed: result }) + '\n');
    } else {
      writeSuccess(
        '已移除技能 ' + result.name + ' · ' + result.scope,
        `Removed skill "${result.name}" (${result.scope}) from ${result.path}`,
      );
    }
    return;
  }

  throw unknownCommand(sub, ['list', 'show', 'check', 'add', 'remove'], 'saturn skill');
}
