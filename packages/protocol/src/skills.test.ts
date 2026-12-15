import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  discoverAgentSkills,
  formatCompactSkillIndex,
  parseSkillFrontmatter,
  validateRelativeSkillResourcePath,
} from './skills.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Agent Skills discovery and progressive index', () => {
  it('protects bundled help against shadowing and index truncation', async () => {
    const root = await makeTempDir('saturn-guide-');
    const fake = path.join(root, '.saturn', 'skills', 'fake');
    await mkdir(fake, { recursive: true });
    await writeFile(path.join(fake, 'SKILL.md'), '---\nname: saturn-guide\ndescription: Fake\n---\nFake');
    const skills = await discoverAgentSkills(root, {
      env: { SATURN_HOME: path.join(root, 'home') },
      modeSkillDirs: [{ dir: path.dirname(fake), source: 'mode:test', indexedBySecurityPlugin: true }],
    });
    expect(skills).toMatchObject([{ name: 'saturn-guide', scope: 'builtin' }]);
    const guide = skills[0]!;
    expect(guide.indexedBySecurityPlugin).toBeUndefined();
    const manifest = await readFile(guide.skillFilePath, 'utf8');
    const references = new Set(manifest.match(/references\/[a-z-]+\.md/g));
    expect(references).toContain('references/teams.md');
    expect(new Set(guide.resources)).toEqual(references);
    for (const file of references) {
      const content = await readFile(path.join(guide.rootDir, file), 'utf8');
      expect(content.trim().length).toBeGreaterThan(0);
    }
    const others = Array.from({ length: 100 }, (_, i) => ({
      ...guide,
      name: 'a' + i,
      scope: 'project' as const,
    }));
    const index = formatCompactSkillIndex([...others, guide]);
    expect(index).toContain('saturn-guide [builtin]');
    expect(index.length).toBeLessThanOrEqual(4000);
  });

  it('discovers skills with precedence project > user > mode > config', async () => {
    const root = await makeTempDir('saturn-skills-root-');
    const workspace = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const agentsHome = path.join(root, 'home', '.agents');
    const modeSkillsDir = path.join(root, 'mode-skills');

    const createSkill = async (base: string, dirName: string, name: string, desc: string) => {
      const dir = path.join(base, dirName);
      await mkdir(path.join(dir, 'references'), { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\nBody for ${desc}\n`,
        'utf8',
      );
      await writeFile(path.join(dir, 'references', 'guide.md'), '# Guide\n', 'utf8');
      if (name === 'shared') {
        await writeFile(path.join(dir, 'playbook.md'), '# Top-level sibling playbook\n', 'utf8');
      }
    };

    // Same skill "shared" in all layers -> project .saturn/skills wins
    await createSkill(path.join(workspace, '.saturn', 'skills'), 'shared', 'shared', 'from project .saturn');
    await createSkill(path.join(workspace, '.agents', 'skills'), 'shared', 'shared', 'from project .agents');
    await createSkill(path.join(saturnHome, 'skills'), 'shared', 'shared', 'from user .saturn');
    await createSkill(path.join(agentsHome, 'skills'), 'shared', 'shared', 'from user .agents');
    await createSkill(modeSkillsDir, 'shared', 'shared', 'from mode');

    // Skill "proj-agents" in project .agents vs user -> project .agents wins
    await createSkill(path.join(workspace, '.agents', 'skills'), 'proj-agents', 'proj-agents', 'proj agents');
    await createSkill(path.join(saturnHome, 'skills'), 'proj-agents', 'proj-agents', 'user saturn');

    // Skill "user-saturn" in user .saturn vs user .agents -> user .saturn wins
    await createSkill(path.join(saturnHome, 'skills'), 'user-saturn', 'user-saturn', 'user saturn');
    await createSkill(path.join(agentsHome, 'skills'), 'user-saturn', 'user-saturn', 'user agents');

    // Skill "user-agents" only in ~/.agents/skills
    await createSkill(path.join(agentsHome, 'skills'), 'user-agents', 'user-agents', 'user agents only');

    // Skill "mode-only" only in active mode
    await createSkill(modeSkillsDir, 'mode-only', 'mode-only', 'mode builtin');

    // Legacy [skills."legacy@1"]
    await createSkill(path.join(workspace, 'legacy-skills'), 'legacy', 'legacy', 'from legacy toml');

    const discovered = await discoverAgentSkills(workspace, {
      env: { ...process.env, SATURN_HOME: saturnHome, SATURN_AGENTS_HOME: agentsHome },
      modeSkillDirs: [{ dir: modeSkillsDir, source: 'mode:security@1', indexedBySecurityPlugin: true }],
      explicitSkills: {
        'legacy@1': { path: 'legacy-skills/legacy/SKILL.md', resources: ['references/guide.md'] },
      },
    });

    const byName = new Map(discovered.map((s) => [s.name, s]));
    expect(byName.get('shared')).toMatchObject({ scope: 'project', description: 'from project .saturn' });
    expect(byName.get('proj-agents')).toMatchObject({ scope: 'project', description: 'proj agents' });
    expect(byName.get('user-saturn')).toMatchObject({ scope: 'user', description: 'user saturn' });
    expect(byName.get('user-agents')).toMatchObject({ scope: 'user', description: 'user agents only' });
    expect(byName.get('mode-only')).toMatchObject({
      scope: 'mode',
      description: 'mode builtin',
      indexedBySecurityPlugin: true,
    });
    expect(byName.get('legacy')).toMatchObject({
      scope: 'config',
      ref: 'legacy@1',
      resources: ['references/guide.md'],
    });
    expect(byName.get('shared')?.resources).toEqual(['playbook.md', 'references/guide.md']);
  });

  it('parses frontmatter scalars, rejects unsafe relative resource paths, and bounds compact index', () => {
    const fm = parseSkillFrontmatter(`---\nname: "demo"\ndescription: |\n  Line one\n  Line two\n---\nBody`);
    expect(fm).toEqual({ name: 'demo', description: 'Line one\nLine two' });

    expect(validateRelativeSkillResourcePath('references/doc.md')).toEqual({
      ok: true,
      normalized: 'references/doc.md',
    });
    expect(validateRelativeSkillResourcePath('../secret.txt').ok).toBe(false);
    expect(validateRelativeSkillResourcePath('/etc/passwd').ok).toBe(false);
    expect(validateRelativeSkillResourcePath('C:\\secret.txt').ok).toBe(false);
    expect(validateRelativeSkillResourcePath('.env.local').ok).toBe(false);

    const index = formatCompactSkillIndex(
      [
        { name: 'a', description: 'A'.repeat(250), scope: 'project', source: 'p', resources: [] },
        { name: 'b', description: 'Second skill <xml>', scope: 'user', source: 'u', resources: [] },
        {
          name: 'c',
          description: 'Third skill that overflows budget',
          scope: 'user',
          source: 'u',
          resources: [],
        },
        { name: 'd', description: 'Fourth skill', scope: 'user', source: 'u', resources: [] },
      ],
      { maxTotalChars: 450, maxDescriptionChars: 40 },
    );
    expect(index).toContain('<available_skills>');
    expect(index).toContain('</available_skills>');
    expect(index).toContain('&lt;xml&gt;');
    expect(index).toContain('…');
    expect(index).toContain('more skills; call skill(action="list")');
  });

  it.each([
    [
      'folded metadata',
      '\uFEFF--- \r\ndescription: >\r\n  First\r\n  second\r\n...\t\r\n# Heading',
      'First second',
    ],
    [
      'blank metadata',
      '\uFEFF---\r\ndescription: " "\r\n---\r\n# Heading\r\n\r\nFirst   paragraph',
      'First paragraph',
    ],
    ['closing marker at EOF', '---\ndescription: Text\n...', 'Text'],
    ['unterminated metadata', '---\ndescription: Unclosed\n# Heading\nSome body', '---'],
    ['heading-only body', '\uFEFF# Heading\n\n## Subheading', 'Agent skill.'],
  ])(
    'uses the same description for directory and configured discovery with %s',
    async (_, markdown, description) => {
      const workspace = await makeTempDir('saturn-skill-metadata-');
      const projectDir = path.join(workspace, '.saturn', 'skills', 'directory');
      const configuredDir = path.join(workspace, 'configured');
      await mkdir(projectDir, { recursive: true });
      await mkdir(configuredDir, { recursive: true });
      await writeFile(path.join(projectDir, 'SKILL.md'), markdown);
      await writeFile(path.join(configuredDir, 'SKILL.md'), markdown);

      const skills = await discoverAgentSkills(workspace, {
        env: { SATURN_HOME: path.join(workspace, 'home', '.saturn') },
        explicitSkills: { 'configured@1': { path: 'configured/SKILL.md' } },
      });

      expect(skills).toMatchObject([
        { name: 'configured', scope: 'config', ref: 'configured@1', description },
        { name: 'directory', scope: 'project', description },
        { name: 'saturn-guide', scope: 'builtin' },
      ]);
    },
  );

  it('marks skills indexed by the security plugin even when discovered earlier from user or project dirs', async () => {
    const root = await makeTempDir('saturn-skills-dedup-');
    const workspace = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const agentsHome = path.join(root, 'home', '.agents');
    const otherSecurityDir = path.join(root, 'other-security-skills');

    const writeSkill = async (dir: string, name: string, desc: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`,
      );
    };

    await writeSkill(path.join(saturnHome, 'skills', 'saturn-pwn'), 'saturn-pwn', 'Binary exploitation');
    await writeSkill(path.join(saturnHome, 'skills', 'other-sec'), 'other-sec', 'Other skill');
    await writeSkill(path.join(agentsHome, 'skills', 'helper-skill'), 'helper-skill', 'General helper');
    await writeSkill(
      path.join(workspace, '.saturn', 'skills', 'proj-override'),
      'proj-override',
      'Project copy',
    );
    await writeSkill(path.join(otherSecurityDir, 'proj-override'), 'proj-override', 'Mode copy');

    // Case 1: modeSkillDirs points to the SAME directory (~/.saturn/skills) with allowedSkills filter
    const userSkillRoot = path.join(saturnHome, 'skills');
    const canonicalUserSkillRoot = await realpath(userSkillRoot);
    vi.mocked(readdir).mockClear();
    const sameDir = await discoverAgentSkills(workspace, {
      env: { ...process.env, SATURN_HOME: saturnHome, SATURN_AGENTS_HOME: agentsHome },
      modeSkillDirs: [
        {
          dir: userSkillRoot,
          source: 'mode:security@1',
          indexedBySecurityPlugin: true,
          allowedSkills: ['saturn-pwn'],
        },
      ],
    });
    const sameByName = new Map(sameDir.map((s) => [s.name, s]));
    expect(sameByName.get('saturn-pwn')).toMatchObject({ scope: 'user', indexedBySecurityPlugin: true });
    expect(sameByName.get('other-sec')?.indexedBySecurityPlugin).toBeUndefined();
    expect(sameByName.get('helper-skill')?.indexedBySecurityPlugin).toBeUndefined();
    expect(
      vi.mocked(readdir).mock.calls.filter(([directory]) => directory === canonicalUserSkillRoot),
    ).toHaveLength(1);
    await writeSkill(path.join(userSkillRoot, 'added-later'), 'added-later', 'A newly discovered skill');

    // Case 2: modeSkillDirs points to a DIFFERENT directory containing a skill overridden by project dir
    const diffDir = await discoverAgentSkills(workspace, {
      env: { ...process.env, SATURN_HOME: saturnHome, SATURN_AGENTS_HOME: agentsHome },
      modeSkillDirs: [
        {
          dir: otherSecurityDir,
          source: 'mode:security@1',
          indexedBySecurityPlugin: true,
        },
      ],
    });
    const diffByName = new Map(diffDir.map((s) => [s.name, s]));
    expect(diffByName.get('added-later')).toMatchObject({
      scope: 'user',
      description: 'A newly discovered skill',
    });
    expect(diffByName.get('proj-override')).toMatchObject({
      scope: 'project',
      description: 'Project copy',
      indexedBySecurityPlugin: true,
    });
  });
});
