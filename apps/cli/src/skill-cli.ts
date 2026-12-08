import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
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
  skillNamePattern,
  userConfigPath,
  userSkillsDir,
  workspaceConfigPath,
} from '@saturn-universe/protocol';
import type { DiscoveredSkill, ExplicitSkillEntry } from '@saturn-universe/protocol';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';

const execFileAsync = promisify(execFile);

const skillHelp = topicHelp('skill');

interface ParsedGitRef {
  readonly repoUrl: string;
  readonly subpath?: string;
  readonly ref?: string;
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
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    const detail =
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? '`git` executable is required to install remote skills.'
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
        remote.repoUrl,
        cloneDir,
      ]);
      await runGit(['-C', cloneDir, 'sparse-checkout', 'set', '--no-cone', remote.subpath]);
    } catch {
      await rm(cloneDir, { recursive: true, force: true });
      await runGit(['clone', '--depth', '1', ...branchArgs, remote.repoUrl, cloneDir]);
    }
    const candidate = path.resolve(cloneDir, remote.subpath);
    if (!isInsideSkillDir(cloneDir, candidate)) {
      throw new UsageError('Invalid Skill subpath. Use a path inside the repository.');
    }
    return candidate;
  }
  await runGit(['clone', '--depth', '1', ...branchArgs, remote.repoUrl, cloneDir]);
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
      return undefined;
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
    try {
      await copySkillTreeSafely(inspected.rootDir, stagingDir);
      if (options.name?.trim()) {
        const stagedMd = path.join(stagingDir, 'SKILL.md');
        const originalMd = await readFile(stagedMd, 'utf8');
        await writeFile(stagedMd, rewriteSkillFrontmatterName(originalMd, finalName), 'utf8');
      }
      if (options.force && (await pathExists(targetDir))) {
        await rm(targetDir, { recursive: true, force: true });
      }
      await rename(stagingDir, targetDir);
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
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
  throw new CliError('USAGE');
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
    if (!skills.length) {
      process.stdout.write('尚未发现已安装的技能。\n');
      return;
    }
    for (const skill of skills) {
      const extra = skill.resources.length ? ` (${skill.resources.length} resources)` : '';
      process.stdout.write(`[${skill.scope}] ${skill.name} — ${skill.description}${extra}\n`);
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
      process.stdout.write(`Installed skill "${result.name}" (${result.scope}) at ${result.path}\n`);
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
      process.stdout.write(`Removed skill "${result.name}" (${result.scope}) from ${result.path}\n`);
    }
    return;
  }

  throw new CliError('USAGE');
}
