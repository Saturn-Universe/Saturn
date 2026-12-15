import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saturnHomeDir } from './provider-credentials.js';

export const builtinGuideName = 'saturn-guide';
export type SkillScope = 'builtin' | 'project' | 'user' | 'mode' | 'config';

export interface DiscoveredSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly scope: SkillScope;
  readonly source: string;
  readonly resources: readonly string[];
  readonly ref?: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly allowedTools?: string;
  readonly indexedBySecurityPlugin?: boolean;
}

export interface DiscoveredSkill extends DiscoveredSkillSummary {
  readonly rootDir: string;
  readonly skillFilePath: string;
}

export interface ModeSkillDirectory {
  readonly dir: string;
  readonly source: string;
  readonly packageRoot?: string;
  readonly indexedBySecurityPlugin?: boolean;
  readonly allowedSkills?: readonly string[];
}

export interface ExplicitSkillEntry {
  readonly path: string;
  readonly resources?: readonly string[] | undefined;
}

export const skillNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function userSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), 'skills');
}

export function agentsSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  const customAgents = env.SATURN_AGENTS_HOME?.trim();
  if (customAgents) return path.join(path.resolve(customAgents), 'skills');
  const customSaturnHome = env.SATURN_HOME?.trim();
  if (customSaturnHome) return path.join(path.dirname(path.resolve(customSaturnHome)), '.agents', 'skills');
  return path.join(os.homedir(), '.agents', 'skills');
}

interface SkillDirectory {
  readonly dir: string;
  readonly source: string;
}

export function projectSkillsDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.saturn', 'skills');
}

export function projectSkillsDirs(workspaceRoot: string): readonly SkillDirectory[] {
  return [
    { dir: projectSkillsDir(workspaceRoot), source: 'project:.saturn/skills' },
    { dir: path.join(workspaceRoot, '.agents', 'skills'), source: 'project:.agents/skills' },
  ];
}

export function localSkillSearchDirectories(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly (SkillDirectory & { readonly scope: 'project' | 'user' })[] {
  return [
    ...projectSkillsDirs(workspaceRoot).map((directory) => ({ ...directory, scope: 'project' as const })),
    { dir: userSkillsDir(env), scope: 'user', source: 'user:.saturn/skills' },
    { dir: agentsSkillsDir(env), scope: 'user', source: 'user:.agents/skills' },
  ];
}

export function isInsideSkillDir(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../');
}

export async function userModeDirectories(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  try {
    const home = await realpath(saturnHomeDir(env));
    const modes = path.join(home, 'modes');
    if (path.relative(modes, await realpath(modes)) !== '') return [];
    const entries = await readdir(modes, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .map((name) => path.join(modes, name));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

export function validateRelativeSkillResourcePath(
  rawPath: unknown,
):
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'INVALID_PATH', message: 'Resource path must be a non-empty relative path.' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', message: 'Resource path must not contain null bytes.' };
  }
  const trimmed = rawPath.trim();
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return { ok: false, code: 'PATH_TRAVERSAL_DENIED', message: 'Absolute resource paths are not allowed.' };
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) {
    return { ok: false, code: 'INVALID_PATH', message: 'Resource path must point to a file.' };
  }
  if (
    segments.some((segment) => segment === '..' || /^\.env(?:\..*)?$/i.test(segment) || segment === '.git')
  ) {
    return { ok: false, code: 'PATH_TRAVERSAL_DENIED', message: 'Invalid or restricted path segment.' };
  }
  return { ok: true, normalized: segments.join('/') };
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\ntr])/g, (_, ch: string) => {
      if (ch === 'n') return '\n';
      if (ch === 't') return '\t';
      if (ch === 'r') return '\r';
      return ch;
    });
  }
  return value;
}

function splitSkillMarkdown(markdown: string): {
  readonly body: string;
  readonly frontmatter?: {
    readonly lines: readonly string[];
    readonly closingDelimiter: string;
    readonly closingLineBreak: string;
  };
} {
  const text = markdown.replace(/^\uFEFF/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(---|\.\.\.)[ \t]*(\r?\n|$)/.exec(text);
  if (!match) return { body: text };
  return {
    body: text.slice(match[0].length),
    frontmatter: {
      lines: match[1]!.split(/\r?\n/),
      closingDelimiter: match[2]!,
      closingLineBreak: match[3]!,
    },
  };
}

function parseSkillFrontmatterLines(lines: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const keyMatch = /^([a-zA-Z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!keyMatch) continue;
    const key = keyMatch[1]!;
    const rest = keyMatch[2]!.trim();

    if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest.startsWith('>');
      const blockLines: string[] = [];
      let indent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]!;
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const leading = /^([ \t]+)/.exec(nextLine)?.[1]?.length ?? 0;
        if (leading === 0) break;
        if (indent === null) indent = leading;
        blockLines.push(nextLine.slice(Math.min(indent, leading)));
        i += 1;
      }
      result[key] = (folded ? blockLines.join(' ') : blockLines.join('\n')).trim();
    } else {
      result[key] = unquoteYamlScalar(rest);
    }
  }
  return result;
}

export function parseSkillFrontmatter(markdown: string): Record<string, string> {
  return parseSkillFrontmatterLines(splitSkillMarkdown(markdown).frontmatter?.lines ?? []);
}

export function rewriteSkillFrontmatterName(markdown: string, alias: string): string {
  const { body, frontmatter } = splitSkillMarkdown(markdown);
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const nameLine = `name: ${alias}`;
  if (!frontmatter) return `---${eol}${nameLine}${eol}---${eol}${body}`;

  let replaced = false;
  const lines = frontmatter.lines.map((line) => {
    if (!/^name[ \t]*:/.test(line)) return line;
    replaced = true;
    return nameLine;
  });
  if (!replaced) lines.unshift(nameLine);
  return `---${eol}${lines.join(eol)}${eol}${frontmatter.closingDelimiter}${frontmatter.closingLineBreak}${body}`;
}

function firstFallbackDescription(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    return line;
  }
  return 'Agent skill.';
}

function parseSkillMetadata(markdown: string) {
  const { body, frontmatter: block } = splitSkillMarkdown(markdown);
  const frontmatter = parseSkillFrontmatterLines(block?.lines ?? []);
  const description = (frontmatter.description?.trim() || firstFallbackDescription(body))
    .replace(/\s+/g, ' ')
    .trim();
  return { frontmatter, description, body };
}

async function listSubtreeFiles(skillRootReal: string, subdirName: string): Promise<string[]> {
  const subdirPath = path.join(skillRootReal, subdirName);
  let subdirReal: string;
  try {
    subdirReal = await realpath(subdirPath);
  } catch {
    return [];
  }
  if (!isInsideSkillDir(skillRootReal, subdirReal)) return [];
  try {
    if (!(await stat(subdirReal)).isDirectory()) return [];
  } catch {
    return [];
  }

  const collected: string[] = [];
  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const candidate = path.join(currentDir, entry.name);
      let candidateReal: string;
      try {
        candidateReal = await realpath(candidate);
      } catch {
        continue;
      }
      if (!isInsideSkillDir(skillRootReal, candidateReal)) continue;
      let info;
      try {
        info = await stat(candidateReal);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        await walk(candidateReal);
      } else if (info.isFile()) {
        const rel = path.relative(skillRootReal, candidate).split(path.sep).join('/');
        collected.push(rel);
      }
    }
  }
  await walk(subdirReal);
  return collected;
}

async function listTopLevelSiblingFiles(skillRootReal: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(skillRootReal, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const siblings: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'SKILL.md') {
      continue;
    }
    const candidate = path.join(skillRootReal, entry.name);
    let candidateReal: string;
    try {
      candidateReal = await realpath(candidate);
      if (!isInsideSkillDir(skillRootReal, candidateReal)) continue;
      if (!(await stat(candidateReal)).isFile()) continue;
    } catch {
      continue;
    }
    siblings.push(entry.name);
  }
  return siblings;
}

export async function inspectSkillDirectory(
  skillDir: string,
  { requireManifest = false } = {},
): Promise<{
  readonly name: string;
  readonly description: string;
  readonly rootDir: string;
  readonly skillFilePath: string;
  readonly resources: readonly string[];
  readonly frontmatter: Readonly<Record<string, string>>;
}> {
  const rootRealDir = await realpath(skillDir);
  const dirInfo = await stat(rootRealDir);
  if (!dirInfo.isDirectory()) {
    throw new Error(`Skill path is not a directory: ${skillDir}`);
  }
  const skillMdPath = path.join(rootRealDir, 'SKILL.md');
  const skillMdReal = await realpath(skillMdPath);
  if (!isInsideSkillDir(rootRealDir, skillMdReal)) {
    throw new Error('SKILL.md resolves outside the skill directory.');
  }
  const mdInfo = await stat(skillMdReal);
  if (!mdInfo.isFile()) {
    throw new Error(`Missing SKILL.md in ${skillDir}`);
  }
  const markdown = requireManifest
    ? new TextDecoder('utf-8', { fatal: true }).decode(await readFile(skillMdReal))
    : await readFile(skillMdReal, 'utf8');
  if (markdown.includes('\0')) {
    throw new Error(`SKILL.md contains invalid null bytes in ${skillDir}`);
  }
  const { frontmatter, description, body } = parseSkillMetadata(markdown);
  if (requireManifest && (!frontmatter.name?.trim() || !frontmatter.description?.trim() || !body.trim())) {
    throw new Error('SKILL.md requires name and description frontmatter and a Markdown body.');
  }
  const name = frontmatter.name?.trim() || path.basename(skillDir);
  if (!skillNamePattern.test(name)) {
    throw new Error(`Invalid skill name "${name}" in ${skillMdPath}`);
  }
  const siblings = await listTopLevelSiblingFiles(rootRealDir);
  const refs = await listSubtreeFiles(rootRealDir, 'references');
  const scripts = await listSubtreeFiles(rootRealDir, 'scripts');
  return {
    name,
    description,
    rootDir: rootRealDir,
    skillFilePath: skillMdReal,
    resources: [...siblings, ...refs, ...scripts],
    frontmatter,
  };
}

type ScannedSkill = Omit<DiscoveredSkill, 'scope' | 'source' | 'indexedBySecurityPlugin'>;

async function scanSkillsDirectory(directory: string): Promise<readonly ScannedSkill[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const found: ScannedSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const candidate = path.join(directory, entry.name);
    try {
      const inspected = await inspectSkillDirectory(candidate);
      const allowedTools =
        inspected.frontmatter['allowed-tools']?.trim() || inspected.frontmatter.allowed_tools?.trim();
      found.push({
        name: inspected.name,
        description: inspected.description,
        resources: inspected.resources,
        rootDir: inspected.rootDir,
        skillFilePath: inspected.skillFilePath,
        ...(inspected.frontmatter.license?.trim() ? { license: inspected.frontmatter.license.trim() } : {}),
        ...(inspected.frontmatter.compatibility?.trim()
          ? { compatibility: inspected.frontmatter.compatibility.trim() }
          : {}),
        ...(allowedTools ? { allowedTools } : {}),
      });
    } catch {
      // Ignore entries without a valid SKILL.md manifest.
    }
  }
  return found;
}

export async function discoverAgentSkills(
  workspaceRoot: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly modeSkillDirs?: readonly ModeSkillDirectory[];
    readonly scopeModePackages?: boolean;
    readonly explicitSkills?: Readonly<Record<string, ExplicitSkillEntry>>;
  } = {},
): Promise<DiscoveredSkill[]> {
  const env = options.env ?? process.env;
  const byName = new Map<string, DiscoveredSkill>();
  const scannedDirs = new Map<string, readonly ScannedSkill[]>();

  const registerFromDir = async (
    dir: string,
    scope: SkillScope,
    source: string,
    indexedBySecurityPlugin?: boolean,
    allowedSkills?: readonly string[],
    packageRoot?: string,
  ) => {
    let resolvedDir: string;
    try {
      resolvedDir = await realpath(dir);
    } catch {
      return;
    }
    if (packageRoot && !isInsideSkillDir(packageRoot, resolvedDir)) return;
    const dirKey = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
    const previous = scannedDirs.get(dirKey);
    if (previous && !indexedBySecurityPlugin) return;
    const candidates = previous ?? (await scanSkillsDirectory(resolvedDir));
    if (!previous) scannedDirs.set(dirKey, candidates);

    const allowSet = allowedSkills ? new Set(allowedSkills) : undefined;
    for (const skill of candidates) {
      if (packageRoot && !isInsideSkillDir(resolvedDir, skill.rootDir)) continue;
      if (allowSet && !allowSet.has(skill.name) && !allowSet.has(path.basename(skill.rootDir))) {
        continue;
      }
      // Reserve the official name even when an installation is incomplete.
      if (skill.name === builtinGuideName && scope !== 'builtin') continue;
      const existing = byName.get(skill.name);
      if (!existing) {
        if (!previous) {
          byName.set(skill.name, {
            ...skill,
            scope,
            source,
            ...(indexedBySecurityPlugin ? { indexedBySecurityPlugin: true } : {}),
          });
        }
      } else if (indexedBySecurityPlugin && !existing.indexedBySecurityPlugin) {
        byName.set(skill.name, { ...existing, indexedBySecurityPlugin: true });
      }
    }
  };

  // Precedence: 1. Project (.saturn/skills, .agents/skills) > 2. User (~/.saturn/skills, ~/.agents/skills) > 3. Active Mode > 4. Legacy config [skills]
  await registerFromDir(path.join(import.meta.dirname, 'builtin-skills'), 'builtin', 'builtin:saturn');
  for (const { dir, scope, source } of localSkillSearchDirectories(workspaceRoot, env)) {
    await registerFromDir(dir, scope, source);
  }
  for (const dir of await userModeDirectories(env)) {
    if (options.scopeModePackages) {
      const unbundled = await lstat(path.join(dir, 'mode.toml')).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
      );
      if (!unbundled) continue;
    }
    await registerFromDir(
      path.join(dir, 'skills'),
      'user',
      `user:.saturn/modes/${path.basename(dir)}/skills`,
      undefined,
      undefined,
      dir,
    );
  }
  for (const modeDir of options.modeSkillDirs ?? []) {
    await registerFromDir(
      modeDir.dir,
      'mode',
      modeDir.source,
      modeDir.indexedBySecurityPlugin,
      modeDir.allowedSkills,
      modeDir.packageRoot,
    );
  }

  for (const [ref, entry] of Object.entries(options.explicitSkills ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const skillName = ref.split('@')[0]!;
    if (skillName === builtinGuideName || byName.has(skillName)) continue;
    try {
      const workspaceReal = await realpath(workspaceRoot);
      const manifestPath = path.resolve(workspaceRoot, entry.path);
      const manifestReal = await realpath(manifestPath);
      if (!isInsideSkillDir(workspaceReal, manifestReal)) continue;
      if (path.basename(manifestReal) !== 'SKILL.md') continue;
      const rootDir = path.dirname(manifestReal);
      const markdown = await readFile(manifestReal, 'utf8');
      const { description } = parseSkillMetadata(markdown);
      byName.set(skillName, {
        name: skillName,
        description,
        scope: 'config',
        source: `config:${ref}`,
        ref,
        resources: [...(entry.resources ?? [])],
        rootDir,
        skillFilePath: manifestReal,
      });
    } catch {
      // Skip invalid or missing legacy skill manifest during discovery.
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function escapeXmlText(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatCompactSkillIndex(
  skills: readonly DiscoveredSkillSummary[],
  options: { readonly maxTotalChars?: number; readonly maxDescriptionChars?: number } = {},
): string {
  if (!skills.length) return '';
  const maxTotalChars = options.maxTotalChars ?? 4000;
  const maxDescriptionChars = options.maxDescriptionChars ?? 200;
  const header = [
    '<available_skills>',
    'Available agent skills (progressive disclosure: call `skill` with `action="load"` and `skill="<name>"` to load full instructions, or `action="list"` / `action="read_resource"` for sibling references/scripts):',
  ];
  const footer = '</available_skills>';
  const lines = [...header];
  let totalChars = header.join('\n').length + footer.length + 2;
  let included = 0;

  // Keep the official help entry visible even in a crowded index.
  const ordered = [...skills].sort((a, b) => Number(b.scope === 'builtin') - Number(a.scope === 'builtin'));
  for (const item of ordered) {
    const rawDesc = escapeXmlText(item.description);
    const desc =
      rawDesc.length > maxDescriptionChars
        ? `${rawDesc.slice(0, Math.max(1, maxDescriptionChars - 1)).trimEnd()}…`
        : rawDesc;
    const line = `- ${escapeXmlText(item.name)} [${item.scope}]: ${desc}`;
    const reserveNotice = included < skills.length - 1 ? 80 : 0;
    if (totalChars + line.length + 1 + reserveNotice > maxTotalChars && included > 0) {
      const remaining = skills.length - included;
      lines.push(`- ... (+${remaining} more skills; call skill(action="list") to inspect all)`);
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
    included += 1;
  }

  lines.push(footer);
  return lines.join('\n');
}
