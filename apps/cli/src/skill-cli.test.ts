import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addSkillCli, listDiscoveredSkillsCli, removeSkillCli, runSkillCommand } from './skill-cli.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('saturn skill CLI', () => {
  it('adds, lists, and removes local skills across user and project scopes', async () => {
    const root = await makeTempDir('saturn-skill-cli-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const srcSkill = path.join(root, 'source-skill');
    await mkdir(workdir, { recursive: true });
    await mkdir(path.join(srcSkill, 'references'), { recursive: true });
    await writeFile(
      path.join(srcSkill, 'SKILL.md'),
      '\uFEFF---\r\nname: code-audit\r\ndescription: Audit TypeScript packages\r\n... \r\n# Code Audit\r\n',
      'utf8',
    );
    await writeFile(path.join(srcSkill, 'references', 'checklist.md'), '- Check inputs\n', 'utf8');

    const env = { ...process.env, SATURN_HOME: saturnHome };

    await expect(addSkillCli(workdir, srcSkill, { name: 'saturn-guide', env })).rejects.toThrow(
      'saturn-guide is built in',
    );

    // Install into user scope
    const userAdd = await addSkillCli(workdir, srcSkill, { scope: 'user', env });
    expect(userAdd.name).toBe('code-audit');
    expect(userAdd.scope).toBe('user');
    expect(userAdd.path).toBe(path.join(saturnHome, 'skills', 'code-audit'));
    expect(await readFile(path.join(userAdd.path, 'references', 'checklist.md'), 'utf8')).toBe(
      '- Check inputs\n',
    );

    // Duplicate without --force fails
    await expect(addSkillCli(workdir, srcSkill, { scope: 'user', env })).rejects.toThrow('already exists');

    // Install with alias into project scope
    const projAdd = await addSkillCli(workdir, srcSkill, {
      scope: 'project',
      name: 'audit-alias',
      env,
    });
    expect(projAdd.name).toBe('audit-alias');
    expect(projAdd.scope).toBe('project');
    expect(projAdd.path).toBe(path.join(workdir, '.saturn', 'skills', 'audit-alias'));
    expect(await readFile(path.join(projAdd.path, 'SKILL.md'), 'utf8')).toBe(
      '---\r\nname: audit-alias\r\ndescription: Audit TypeScript packages\r\n...\r\n# Code Audit\r\n',
    );

    const listed = await listDiscoveredSkillsCli(workdir, env);
    expect(listed.map((s) => `${s.scope}:${s.name}`)).toEqual([
      'project:audit-alias',
      'user:code-audit',
      'builtin:saturn-guide',
    ]);

    // JSON output via runSkillCommand
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    await runSkillCommand(['list', '--json'], workdir, env);
    const parsed = JSON.parse(stdout) as { ok: boolean; skills: { name: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.skills.map((s) => s.name)).toEqual(['audit-alias', 'code-audit', 'saturn-guide']);

    // Remove project and user skills
    const rmProj = await removeSkillCli(workdir, 'audit-alias', { scope: 'project', env });
    expect(rmProj.scope).toBe('project');
    await expect(access(projAdd.path)).rejects.toThrow();

    const rmUser = await removeSkillCli(workdir, 'code-audit', { env });
    expect(rmUser.scope).toBe('user');
    await expect(access(userAdd.path)).rejects.toThrow();
  });

  it('uses local discovery order for unscoped removal and honors explicit scopes', async () => {
    const root = await makeTempDir('saturn-skill-cli-precedence-');
    const workdir = path.join(root, 'workspace');
    const env = {
      SATURN_HOME: path.join(root, 'custom-saturn'),
      SATURN_AGENTS_HOME: path.join(root, 'custom-agents'),
    };
    const name = 'shared';
    const projectSaturn = path.join(workdir, '.saturn', 'skills', name);
    const projectAgents = path.join(workdir, '.agents', 'skills', name);
    const userSaturn = path.join(env.SATURN_HOME, 'skills', name);
    const userAgents = path.join(env.SATURN_AGENTS_HOME, 'skills', name);

    for (const dir of [projectSaturn, projectAgents, userSaturn, userAgents]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Shared\n\nA reusable skill.');
    }

    expect((await listDiscoveredSkillsCli(workdir, env)).find((s) => s.name === name)?.source).toBe(
      'project:.saturn/skills',
    );
    expect(await removeSkillCli(workdir, name, { env })).toEqual({
      name,
      scope: 'project',
      path: projectSaturn,
    });
    expect((await listDiscoveredSkillsCli(workdir, env)).find((s) => s.name === name)?.source).toBe(
      'project:.agents/skills',
    );
    expect(await removeSkillCli(workdir, name, { env, scope: 'user' })).toEqual({
      name,
      scope: 'user',
      path: userSaturn,
    });
    expect(await removeSkillCli(workdir, name, { env, scope: 'project' })).toEqual({
      name,
      scope: 'project',
      path: projectAgents,
    });
    expect((await listDiscoveredSkillsCli(workdir, env)).find((s) => s.name === name)?.source).toBe(
      'user:.agents/skills',
    );
    await expect(removeSkillCli(workdir, name, { env, scope: 'project' })).rejects.toThrow(
      'in project scope',
    );
    expect(await removeSkillCli(workdir, name, { env })).toEqual({ name, scope: 'user', path: userAgents });
    await expect(listDiscoveredSkillsCli(workdir, env)).resolves.toMatchObject([
      { scope: 'builtin', name: 'saturn-guide' },
    ]);
    await expect(removeSkillCli(workdir, 'saturn-guide', { env })).rejects.toThrow('not found');
  });

  it('installs a skill from a local git repository URL', async () => {
    const root = await makeTempDir('saturn-skill-git-');
    const repoWork = path.join(root, 'repo-work');
    const repoBare = path.join(root, 'repo.git');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    await mkdir(repoWork, { recursive: true });
    await mkdir(workdir, { recursive: true });

    await writeFile(
      path.join(repoWork, 'SKILL.md'),
      '---\nname: git-skill\ndescription: Installed from git repo\n---\n# Git Skill\n',
      'utf8',
    );
    await execFileAsync('git', ['init'], { cwd: repoWork });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoWork });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoWork });
    await execFileAsync('git', ['add', '.'], { cwd: repoWork });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoWork });
    await execFileAsync('git', ['clone', '--bare', repoWork, repoBare]);

    const added = await addSkillCli(workdir, pathToFileURL(repoBare).href, {
      scope: 'project',
      env: { ...process.env, SATURN_HOME: saturnHome },
    });
    expect(added.name).toBe('git-skill');
    expect(await readFile(path.join(added.path, 'SKILL.md'), 'utf8')).toContain('# Git Skill');
  });

  it('routes shipped top-level saturn skill list without --workspace', async () => {
    const root = await makeTempDir('saturn-skill-routed-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    await mkdir(path.join(workdir, '.saturn', 'skills', 'demo'), { recursive: true });
    await writeFile(
      path.join(workdir, '.saturn', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Routed skill test\n---\nBody\n',
      'utf8',
    );
    const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    const { stdout } = await execFileAsync(process.execPath, [entry, 'skill', 'list', '--json'], {
      cwd: workdir,
      env: { ...process.env, SATURN_HOME: saturnHome },
    });
    const parsed = JSON.parse(stdout) as { ok: boolean; skills: { name: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.skills.map((s) => s.name)).toContain('demo');
  });

  it('supports skill show, skill check, atomic --force overwrite, git arg hardening, and unknown command hints', async () => {
    const root = await makeTempDir('saturn-skill-ergonomics-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const srcV1 = path.join(root, 'src-v1');
    const srcV2 = path.join(root, 'src-v2');
    const brokenSkill = path.join(root, 'broken');
    const env = { ...process.env, SATURN_HOME: saturnHome };

    await mkdir(workdir, { recursive: true });
    await mkdir(srcV1, { recursive: true });
    await mkdir(srcV2, { recursive: true });
    await mkdir(brokenSkill, { recursive: true });
    await writeFile(path.join(srcV1, 'SKILL.md'), '---\nname: checker\ndescription: Version 1\n---\n# V1\n');
    await writeFile(path.join(srcV2, 'SKILL.md'), '---\nname: checker\ndescription: Version 2\n---\n# V2\n');
    await writeFile(path.join(brokenSkill, 'README.md'), 'missing SKILL.md');

    await addSkillCli(workdir, srcV1, { scope: 'user', env });
    await addSkillCli(workdir, srcV2, { scope: 'user', force: true, env });

    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write);

    await runSkillCommand(['show', 'checker', '--json'], workdir, env);
    const shown = JSON.parse(out) as { ok: boolean; skill: { name: string; content: string } };
    expect(shown.ok).toBe(true);
    expect(shown.skill.name).toBe('checker');
    expect(shown.skill.content).toContain('# V2');

    out = '';
    await runSkillCommand(['check', srcV2, '--json'], workdir, env);
    const checked = JSON.parse(out) as { ok: boolean; skills: { ok: boolean; name: string }[] };
    expect(checked.ok).toBe(true);
    expect(checked.skills[0]).toMatchObject({ ok: true, name: 'checker' });

    await expect(runSkillCommand(['check', brokenSkill], workdir, env)).rejects.toMatchObject({
      code: 'SKILL_INVALID',
    });

    // Reject leading '-' git argument injection
    await expect(addSkillCli(workdir, 'github:-evil/repo', { env })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      addSkillCli(workdir, 'https://example.com/repo.git#--upload-pack=evil', { env }),
    ).rejects.toMatchObject({ code: 'USAGE' });

    // Unknown subcommand produces helpful suggestion
    await expect(runSkillCommand(['shwo'], workdir, env)).rejects.toThrow(/saturn skill show/);
  });

  it('falls through to user config [skills] when workspace config.toml has no [skills] section', async () => {
    const root = await makeTempDir('saturn-skill-legacy-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const extraSkillDir = path.join(workdir, 'custom-skill');
    await mkdir(path.join(workdir, '.saturn'), { recursive: true });
    await mkdir(saturnHome, { recursive: true });
    await mkdir(extraSkillDir, { recursive: true });
    await writeFile(
      path.join(extraSkillDir, 'SKILL.md'),
      '---\nname: legacy-user-skill\ndescription: From user config\n---\nBody\n',
    );
    await writeFile(path.join(workdir, '.saturn', 'config.toml'), 'version = 1\n');
    await writeFile(
      path.join(saturnHome, 'config.toml'),
      'version = 1\n[skills.legacy-user-skill]\npath = "custom-skill/SKILL.md"\n',
    );

    const listed = await listDiscoveredSkillsCli(workdir, { ...process.env, SATURN_HOME: saturnHome });
    expect(listed.some((s) => s.name === 'legacy-user-skill')).toBe(true);
  });
});
