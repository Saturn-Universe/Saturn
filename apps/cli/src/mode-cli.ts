import { cliDisplay, formatDetails, formatFields } from './cli-display.js';
import { execFile } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  inspectSkillDirectory,
  isInsideSkillDir,
  saturnHomeDir,
  userModeDirectories,
} from '@saturn-universe/protocol';
import {
  BUILTIN_MODES,
  checkPluginPackageDependencies,
  checkPluginCordisPath,
  modeBundleNamePattern,
  readModeBundle,
  resolvePluginEntry,
  type ModeBundle,
} from '@saturn-universe/runtime-host';
import { CliError, UsageError } from './cli-diagnostics.js';
import { unknownCommand } from './cli-help.js';
import { withSqliteWriteLock } from './config-lock.js';
import { checkModeTheme, themeError } from './theme-library.js';

interface ModeBundleSummary {
  readonly directory: string;
  readonly version: string | null;
  readonly modeRefs: readonly string[];
  readonly skills: readonly string[];
}

const excludedNames = new Set(['.git', 'node_modules', '.saturn', '.tmp']);
const portableDirectoryName = new RegExp(modeBundleNamePattern.source, 'i');
const gitUrl = /^(?:https?|ssh|file):\/\//i;
const gitScpUrl = /^git@(?:\[[^\]]+\]|[^:/\s]+):(.+)$/;
const execFileAsync = promisify(execFile);
const legacyWriteLockGraceMs = 10 * 60_000;
const modeTargetMarker = '.saturn-mode-target-';

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function terminalLine(line: string) {
  return line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

async function lstatIfPresent(filename: string) {
  return lstat(filename).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
}

async function bundleSkills(root: string, strict: boolean) {
  const directory = path.join(root, 'skills');
  const info = await lstatIfPresent(directory);
  if (!info) return [];
  if (!info.isDirectory() || path.relative(directory, await realpath(directory)) !== '') {
    if (strict) throw new Error('skills must be a directory inside the bundle.');
    return [];
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const skills = new Set<string>();
  for (const entry of entries) {
    if (entry.name.startsWith('.') || excludedNames.has(entry.name.toLowerCase())) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      const candidate = path.join(directory, entry.name);
      if (path.relative(candidate, await realpath(candidate)) !== '') {
        throw new Error('Skill directory must not be a symbolic link.');
      }
      const inspected = await inspectSkillDirectory(candidate, { requireManifest: strict });
      if (strict && skills.has(inspected.name)) throw new Error(`Duplicate Skill name ${inspected.name}.`);
      skills.add(inspected.name);
    } catch (error) {
      if (strict) throw new Error(`skills/${entry.name}/SKILL.md: ${message(error)}`);
    }
  }
  return [...skills].sort();
}

async function summarize(bundle: ModeBundle, strict: boolean): Promise<ModeBundleSummary> {
  return {
    directory: path.basename(bundle.directory),
    version: bundle.metadata?.version ?? null,
    modeRefs: Object.keys(bundle.modes).sort(),
    skills: await bundleSkills(bundle.directory, strict),
  };
}

async function checkModeBundle(directory: string, legacy = false, checkLocation = false) {
  const bundle = await readModeBundle(directory);
  if (!bundle) throw new Error('Missing mode.toml.');
  const summary = await summarize(bundle, true);
  if (!summary.modeRefs.length) throw new Error('mode.toml must declare at least one Mode.');
  const warnings: string[] = [];
  const capabilities: string[] = [];
  for (const ref of summary.modeRefs) {
    const mode = bundle.modes[ref]!;
    if (mode.tui?.theme) {
      try {
        checkModeTheme(bundle.directory, mode.tui.theme);
      } catch (error) {
        warnings.push(ref + '.tui.theme · ' + themeError(error));
      }
    }
    const entries: string[] = [];
    if (mode.plugins && !Array.isArray(mode.plugins)) {
      for (const [id, plugin] of Object.entries(mode.plugins)) {
        if (plugin.entry === undefined) continue;
        let resolvedEntry;
        try {
          resolvedEntry = await resolvePluginEntry(
            id,
            bundle.directory,
            plugin.entry,
            legacy ? 'legacy' : 'local',
          );
        } catch (error) {
          throw new Error(`${ref}.plugins.${id}.entry (${plugin.entry}): ${message(error)}`);
        }
        try {
          // A staging or source directory can have different ancestors from the installed bundle.
          if (checkLocation) await checkPluginCordisPath(id, resolvedEntry.filename);
          const manifestRoot =
            path.relative(bundle.directory, resolvedEntry.filename) === '' ||
            isInsideSkillDir(bundle.directory, resolvedEntry.filename)
              ? bundle.directory
              : legacy
                ? path.dirname(bundle.directory)
                : undefined;
          await checkPluginPackageDependencies(
            id,
            resolvedEntry.filename,
            resolvedEntry.directoryManifest,
            manifestRoot,
          );
        } catch (error) {
          throw new Error(`${ref}.plugins.${id}: ${message(error)}`);
        }
        entries.push(`${id}=${plugin.entry}`);
      }
    }
    capabilities.push(
      `${ref} · plugins: ${entries.join(', ') || '(none declared)'} · sandbox.backend: ${mode.sandbox?.backend ?? '(default)'}`,
    );

    if (mode.sandbox?.network === 'strict_proxy' && mode.sandbox?.backend === 'host') {
      warnings.push(
        `${ref}.sandbox declares network = "strict_proxy" with backend = "host"; host execution ignores strict_proxy isolation.`,
      );
    }

    if (mode.tools?.process_manager !== true) continue;
    const denied = mode.tools.denied_tools ?? mode.denied_tools ?? [];
    const allowed = mode.tools.allowed_tools ?? mode.allowed_tools;
    for (const [role, tools] of Object.entries(mode.tools.roles ?? {})) {
      if (!tools) continue;
      const roleDenied = tools.denied_tools ?? [];
      if (
        roleDenied.includes('start_process') &&
        !denied.includes('run_process') &&
        !roleDenied.includes('run_process') &&
        (!allowed || allowed.includes('run_process')) &&
        (!tools.allowed_tools || tools.allowed_tools.includes('run_process'))
      ) {
        warnings.push(
          `${ref}.tools.roles.${role}.denied_tools blocks start_process while run_process is still available. Add run_process to deny short command execution too.`,
        );
      }
    }
  }
  return { bundle, summary, warnings, capabilities };
}

type ModeCheck = Awaited<ReturnType<typeof checkModeBundle>>;

export async function* checkModePackages(env: NodeJS.ProcessEnv, explicitDirectory?: string) {
  const directories = await userModeDirectories(env);
  for (const directory of explicitDirectory ? [explicitDirectory] : directories) {
    try {
      const canonical = await realpath(directory);
      if (!explicitDirectory && !(await lstatIfPresent(path.join(canonical, 'mode.toml')))) continue;
      const installed =
        !explicitDirectory || directories.some((entry) => path.relative(entry, canonical) === '');
      yield { ok: true as const, directory, check: await checkModeBundle(canonical, installed, true) };
    } catch (error) {
      yield { ok: false as const, directory, error };
    }
  }
}

function directoryName(name: string) {
  if (
    !portableDirectoryName.test(name) ||
    name.endsWith('.') ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
    throw new Error(
      `Invalid Mode directory name "${name}". Use a portable name made of letters, digits, dots, underscores or hyphens.`,
    );
  return name;
}

async function modesRoot(env: NodeJS.ProcessEnv, create = false) {
  const home = await realpath(saturnHomeDir(env));
  const root = path.join(home, 'modes');
  if (create) await mkdir(root, { recursive: true });
  const info = await lstat(root);
  if (!info.isDirectory() || path.relative(root, await realpath(root)) !== '') {
    throw new Error('SATURN_HOME/modes must be a real directory.');
  }
  return root;
}

async function recoverModeWrite(root: string, name: string, transaction: string, busy: () => Error) {
  const info = await lstatIfPresent(transaction);
  if (!info) return;
  if (!info.isDirectory() || path.relative(transaction, await realpath(transaction)) !== '') throw busy();

  const entries = await readdir(transaction, { withFileTypes: true });
  if (!entries.length) {
    // Legacy writers only created a directory. Leave fresh markers to those processes.
    if (Date.now() - info.mtimeMs < legacyWriteLockGraceMs) throw busy();
    await rmdir(transaction);
    return;
  }

  const markers = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(modeTargetMarker));
  const marker = markers[0]?.name;
  if (
    markers.length !== 1 ||
    !marker ||
    entries.some(
      (entry) => !entry.isDirectory() || ![marker, 'package', 'previous', 'removed'].includes(entry.name),
    )
  )
    throw busy();
  const destinationName = directoryName(marker.slice(modeTargetMarker.length));
  if (destinationName.toLowerCase() !== name.toLowerCase()) throw busy();
  const destination = path.join(root, destinationName);
  const backup = path.join(transaction, 'previous');
  if ((await existingModeDirectory(backup)) && !(await existingModeDirectory(destination))) {
    try {
      await rename(backup, destination);
    } catch {
      throw new Error(`Could not roll back Mode "${destinationName}". The previous package is at ${backup}.`);
    }
  }
  for (const entry of entries) {
    if (entry.name !== marker)
      await rm(path.join(transaction, entry.name), { recursive: true, force: true, maxRetries: 3 });
  }
  await rmdir(path.join(transaction, marker));
  await rmdir(transaction);
}

async function withModeWrite<T>(
  root: string,
  name: string,
  action: (destination: string, transaction: string) => Promise<T>,
) {
  const normalizedName = name.toLowerCase();
  const lockRoot = path.join(path.dirname(root), '.mode-locks');
  await mkdir(lockRoot, { recursive: true, mode: 0o700 });
  if (path.relative(lockRoot, await realpath(lockRoot)) !== '')
    throw new Error('SATURN_HOME/.mode-locks must be a real directory.');

  const transaction = path.join(root, `.mode-write-${normalizedName}`);
  const busy = () => new Error(`Another update is in progress or needs recovery for Mode "${name}".`);
  const filename = path.join(lockRoot, `${normalizedName}.sqlite`);
  const existingLock = await lstatIfPresent(filename);
  if (existingLock && !existingLock.isFile()) throw busy();
  return withSqliteWriteLock(filename, busy, async () => {
    await recoverModeWrite(root, name, transaction, busy);
    try {
      await mkdir(transaction);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw busy();
      throw error;
    }
    let marked = false;
    try {
      await mkdir(path.join(transaction, modeTargetMarker + name));
      marked = true;
      return await action(path.join(root, name), transaction);
    } finally {
      if (marked) await recoverModeWrite(root, name, transaction, busy);
      else await rmdir(transaction).catch(() => undefined);
    }
  });
}

async function existingModeDirectory(destination: string) {
  const info = await lstatIfPresent(destination);
  if (info && (!info.isDirectory() || path.relative(destination, await realpath(destination)) !== '')) {
    throw new Error(`Refusing to replace or remove a linked or non-directory Mode: ${destination}`);
  }
  return info !== undefined;
}

async function copyModeTree(source: string, destination: string) {
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    filter: async (filename) => {
      if (filename === source) return true;
      const name = path.basename(filename).toLowerCase();
      if (excludedNames.has(name) || /^\.env(?:\.|$)/.test(name)) return false;
      const info = await lstat(filename);
      if (info.isSymbolicLink()) {
        const link = await readlink(filename);
        if (
          path.posix.isAbsolute(link) ||
          path.win32.isAbsolute(link) ||
          link.includes(':') ||
          !isInsideSkillDir(source, path.resolve(path.dirname(filename), link)) ||
          !isInsideSkillDir(source, await realpath(filename))
        )
          throw new Error(
            `Symbolic link must be relative and stay within the Mode bundle: ${path.relative(source, filename)}`,
          );
      } else if (!info.isFile() && !info.isDirectory()) {
        throw new Error(`Unsupported file in Mode bundle: ${path.relative(source, filename)}`);
      }
      return true;
    },
  });
}

async function installModeBundle(
  source: string,
  options: {
    name?: string | undefined;
    force?: boolean | undefined;
    sourceName?: string;
    env: NodeJS.ProcessEnv;
  },
  report: (check: ModeCheck) => void,
) {
  const home = saturnHomeDir(options.env);
  const sourceDir = await realpath(source);
  const canonicalHome = await realpath(home).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return home;
  });
  const root = path.join(canonicalHome, 'modes');
  const checked = await checkModeBundle(sourceDir, path.relative(root, path.dirname(sourceDir)) === '');
  const name = directoryName(
    options.name ?? checked.bundle.metadata?.name ?? options.sourceName ?? checked.summary.directory,
  );
  const destination = path.join(root, name);
  if (path.relative(sourceDir, destination) === '') {
    await modesRoot(options.env);
    report(checked);
    return { destination, inPlace: true };
  }
  if (
    path.relative(sourceDir, canonicalHome) === '' ||
    isInsideSkillDir(sourceDir, canonicalHome) ||
    isInsideSkillDir(sourceDir, destination) ||
    isInsideSkillDir(destination, sourceDir)
  ) {
    throw new Error('Source and installation paths overlap.');
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  await withModeWrite(await modesRoot(options.env, true), name, async (target, transaction) => {
    const exists = await existingModeDirectory(target);
    if (exists && !options.force)
      throw new Error(`Mode "${name}" already exists. Pass --force to replace it.`);
    if (await lstatIfPresent(path.join(sourceDir, 'node_modules'))) {
      checked.warnings.push(
        'node_modules was excluded during installation. Bundle runtime dependencies or ensure they are provided by the Host.',
      );
    }
    report(checked);
    const next = path.join(transaction, 'package');
    await copyModeTree(sourceDir, next);
    await checkModeBundle(next);
    if (exists) await rename(target, path.join(transaction, 'previous'));
    await rename(next, target);
  });
  return { destination, inPlace: false };
}

async function cloneModeSource(
  source: string,
  destination: string,
  ref: string | undefined,
  env: NodeJS.ProcessEnv,
) {
  try {
    await execFileAsync(
      'git',
      ['clone', '--depth', '1', ...(ref === undefined ? [] : ['--branch', ref]), '--', source, destination],
      {
        windowsHide: true,
        timeout: 60_000,
        env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      },
    );
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    // Git's command line and stderr can include credentials embedded in a URL.
    if (failure.code === 'ENOENT') throw new Error('Git is required to install a Mode from a Git URL.');
    if (failure.killed) throw new Error('Cloning the Mode repository timed out.');
    throw new Error('Could not clone the Mode repository. Check the Git URL, access, and branch or tag.');
  }
}

async function removeModeBundle(rawName: string, env: NodeJS.ProcessEnv) {
  const name = directoryName(rawName);
  const root = await modesRoot(env).catch((error: unknown) => {
    if (missing(error)) throw new Error(`Mode "${name}" is not installed.`);
    throw error;
  });
  await withModeWrite(root, name, async (destination, transaction) => {
    if (!(await existingModeDirectory(destination))) throw new Error(`Mode "${name}" is not installed.`);
    await rename(destination, path.join(transaction, 'removed'));
  });
}

function assertSafeGitValue(value: string, label: string): void {
  if (!value || value.startsWith('-') || /[\x00-\x1f\x7f]/.test(value)) {
    throw new UsageError(`Invalid ${label}.`);
  }
}

function parseGitHubModeSource(source: string):
  | {
      readonly repoUrl: string;
      readonly repoName: string;
      readonly subpath?: string;
      readonly ref?: string;
    }
  | undefined {
  if (!source.startsWith('github:')) return undefined;
  const raw = source.slice('github:'.length).trim();
  const hashIdx = raw.indexOf('#');
  const withoutRef = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const ref = hashIdx >= 0 ? raw.slice(hashIdx + 1).trim() || undefined : undefined;
  const parts = withoutRef.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new UsageError('Invalid github: Mode reference. Expected github:owner/repo[/subpath].');
  }
  const [owner, repo, ...subParts] = parts;
  assertSafeGitValue(owner!, 'GitHub owner');
  assertSafeGitValue(repo!, 'GitHub repository');
  if (ref !== undefined) assertSafeGitValue(ref, 'Git branch or tag');
  const cleanRepo = repo!.replace(/\.git$/i, '');
  const subpath = subParts.length ? subParts.join('/') : undefined;
  return {
    repoUrl: `https://github.com/${owner}/${cleanRepo}.git`,
    repoName: cleanRepo,
    ...(subpath ? { subpath } : {}),
    ...(ref ? { ref } : {}),
  };
}

async function createModeScaffold(
  workdir: string,
  rawName: string,
  options: { readonly dir?: string; readonly modeId?: string },
) {
  const bundleName = directoryName(rawName);
  const modeId = directoryName(options.modeId ?? bundleName);
  const modeRef = `${modeId}@1`;
  const pluginId = `${bundleName.replace(/[^a-z0-9_]+/gi, '_').replace(/^_+|_+$/g, '') || 'plugin'}_helper`;
  const toolName = `${pluginId}_status`;
  const skillName = `${bundleName}-guide`;
  const targetDir = path.resolve(workdir, options.dir ?? bundleName);
  if (await lstatIfPresent(targetDir)) {
    throw new Error(`Target directory already exists: ${targetDir}`);
  }
  await mkdir(path.join(targetDir, 'prompts'), { recursive: true });
  await mkdir(path.join(targetDir, 'plugin'), { recursive: true });
  await mkdir(path.join(targetDir, 'skills', skillName), { recursive: true });

  const modeToml = [
    '[bundle]',
    'schema_version = 1',
    `name = ${JSON.stringify(bundleName)}`,
    'version = "0.1.0"',
    `description = ${JSON.stringify(`Custom Saturn Mode bundle: ${bundleName}`)}`,
    '',
    `[modes.${JSON.stringify(modeRef)}]`,
    `display_name = ${JSON.stringify(bundleName)}`,
    `description = ${JSON.stringify(`Mode ${modeRef} from ${bundleName}`)}`,
    '',
    `[modes.${JSON.stringify(modeRef)}.prompts]`,
    'instructions_file = "prompts/instructions.md"',
    '',
    `[modes.${JSON.stringify(modeRef)}.sandbox]`,
    'backend = "host"',
    '',
    `[modes.${JSON.stringify(modeRef)}.plugins.${JSON.stringify(pluginId)}]`,
    'entry = "./plugin/index.mjs"',
    `allowed_tools = [${JSON.stringify(toolName)}]`,
    '',
  ].join('\n');

  const pluginJs = [
    `export default {`,
    `  id: ${JSON.stringify(pluginId)},`,
    `  version: '0.1.0',`,
    `  kind: 'saturn-registrar',`,
    `  apiVersion: 1,`,
    `  setup(api) {`,
    `    api.registerTool(`,
    `      {`,
    `        name: ${JSON.stringify(toolName)},`,
    `        description: 'Report readiness of the custom Mode helper plugin.',`,
    `        inputSchema: { type: 'object', properties: {}, additionalProperties: false },`,
    `        effects: 'read',`,
    `        concurrency: 'parallel',`,
    `        timeoutMs: 5000,`,
    `      },`,
    `      {`,
    `        async invoke() {`,
    `          return {`,
    `            effect: 'none',`,
    `            outcome: { status: 'success', content: [{ type: 'text', text: ${JSON.stringify(`${bundleName} ready.`)} }] },`,
    `          };`,
    `        },`,
    `      },`,
    `    );`,
    `  },`,
    `};`,
    '',
  ].join('\n');

  const skillMd = [
    '---',
    `name: ${skillName}`,
    `description: Workflow guide and checklist for ${bundleName}`,
    '---',
    '',
    `# ${bundleName} Guide`,
    '',
    `Use this Skill when working in \`${modeRef}\`.`,
    '',
  ].join('\n');

  const packageJson = JSON.stringify(
    {
      name: bundleName,
      version: '0.1.0',
      private: true,
      type: 'module',
      devDependencies: {
        '@saturn-universe/plugin-sdk': '^0.1.0',
      },
    },
    null,
    2,
  );

  await writeFile(path.join(targetDir, 'mode.toml'), modeToml, 'utf8');
  await writeFile(
    path.join(targetDir, 'prompts', 'instructions.md'),
    `# ${bundleName}\n\nFollow workspace conventions and verify every change.\n`,
    'utf8',
  );
  await writeFile(path.join(targetDir, 'plugin', 'index.mjs'), pluginJs, 'utf8');
  await writeFile(path.join(targetDir, 'skills', skillName, 'SKILL.md'), skillMd, 'utf8');
  await writeFile(path.join(targetDir, 'package.json'), packageJson + '\n', 'utf8');
  await writeFile(
    path.join(targetDir, 'README.md'),
    `# ${bundleName}\n\nValidate and install:\n\n\`\`\`bash\nsaturn mode check .\nsaturn mode install .\nsaturn --mode ${modeRef}\n\`\`\`\n`,
    'utf8',
  );

  const check = await checkModeBundle(targetDir);
  return {
    directory: targetDir,
    name: bundleName,
    modeRef,
    pluginId,
    toolName,
    skills: check.summary.skills,
  };
}

export async function runModeCommand(
  args: readonly string[],
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [rawAction = 'list', ...tail] = args;
  const action = rawAction === 'rm' ? 'remove' : rawAction;
  const actions = ['list', 'show', 'create', 'check', 'install', 'remove'];
  if (!actions.includes(rawAction === 'rm' ? 'remove' : action)) {
    throw unknownCommand(rawAction, actions, 'saturn mode');
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: tail,
      allowPositionals: action !== 'list',
      strict: true,
      options: {
        json: { type: 'boolean' },
        ...(action === 'install'
          ? { name: { type: 'string' }, force: { type: 'boolean' }, ref: { type: 'string' } }
          : {}),
        ...(action === 'create' ? { dir: { type: 'string' }, 'mode-id': { type: 'string' } } : {}),
      },
    });
  } catch {
    throw new CliError('USAGE');
  }
  const [argument] = parsed.positionals;
  if (
    parsed.positionals.length > 1 ||
    ((action === 'install' || action === 'remove' || action === 'show' || action === 'create') && !argument)
  ) {
    throw new CliError('USAGE');
  }
  const json = parsed.values.json === true;
  const ui = process.stdout.isTTY && !json ? cliDisplay() : undefined;
  const output = (line: string) =>
    process.stdout.write((ui ? ui.success(terminalLine(line)) : terminalLine(line)) + '\n');
  const diagnostic = (line: string) => process.stderr.write(terminalLine(line) + '\n');
  const report = (check: ModeCheck) => {
    if (!json) {
      for (const warning of check.warnings) diagnostic(`Warning: ${warning}`);
    }
  };
  let cloneRoot: string | undefined;
  try {
    if (action === 'create') {
      const created = await createModeScaffold(workdir, argument!, {
        ...(typeof parsed.values.dir === 'string' ? { dir: parsed.values.dir } : {}),
        ...(typeof parsed.values['mode-id'] === 'string' ? { modeId: parsed.values['mode-id'] } : {}),
      });
      if (json) {
        process.stdout.write(JSON.stringify({ ok: true, ...created }) + '\n');
      } else {
        output(`Created Mode bundle "${created.name}" (${created.modeRef}) at ${created.directory}`);
      }
      return 0;
    }

    if (action === 'show') {
      const target = argument!;
      const builtin = BUILTIN_MODES.find((m) => m.ref === target || m.ref.split('@')[0] === target);
      if (builtin) {
        if (json) {
          process.stdout.write(
            JSON.stringify({
              ok: true,
              kind: 'builtin',
              ref: builtin.ref,
              displayName: builtin.displayName,
              description: builtin.description,
            }) + '\n',
          );
        } else if (ui) {
          process.stdout.write(
            formatFields(
              '内置模式',
              [
                ['名称', builtin.displayName],
                ['说明', builtin.description],
              ],
              builtin.ref,
            ) + '\n',
          );
        } else {
          output(`[builtin] ${builtin.ref} — ${builtin.displayName}`);
          output(`  description: ${builtin.description}`);
        }
        return 0;
      }

      for (const directory of await userModeDirectories(env)) {
        const bundle = await readModeBundle(directory).catch(() => undefined);
        if (!bundle) continue;
        const dirName = path.basename(bundle.directory);
        const refs = Object.keys(bundle.modes).sort();
        const matches =
          dirName === target ||
          bundle.metadata?.name === target ||
          refs.some((ref) => ref === target || ref.split('@')[0] === target);
        if (!matches) continue;
        const skills = await bundleSkills(bundle.directory, false);
        const modeDetails = refs.map((ref) => {
          const mode = bundle.modes[ref]!;
          return {
            ref,
            ...(mode.display_name ? { displayName: mode.display_name } : {}),
            ...(mode.description ? { description: mode.description } : {}),
            sandboxBackend: mode.sandbox?.backend ?? 'default',
            plugins: mode.plugins && !Array.isArray(mode.plugins) ? Object.keys(mode.plugins) : [],
          };
        });
        const payload = {
          kind: 'bundle' as const,
          directory: dirName,
          path: bundle.directory,
          version: bundle.metadata?.version ?? null,
          modeRefs: refs,
          skills,
          modes: modeDetails,
        };
        if (json) {
          process.stdout.write(JSON.stringify({ ok: true, ...payload }) + '\n');
        } else if (ui) {
          process.stdout.write(
            formatFields(
              '模式包',
              [
                ['版本', payload.version ?? '—'],
                ['路径', ui.pathText(bundle.directory)],
                ['技能', skills.join(', ') || '—'],
              ],
              dirName,
            ) +
              '\n' +
              formatDetails(
                '模式',
                modeDetails.map((m) => ({
                  name: m.ref,
                  meta: m.sandboxBackend,
                  detail: m.plugins.join(', '),
                })),
              ) +
              '\n',
          );
        } else {
          output(`[bundle] ${dirName} · version: ${payload.version ?? '—'}`);
          output(`  path:   ${bundle.directory}`);
          output(`  modes:  ${refs.join(', ')}`);
          output(`  skills: ${skills.join(', ') || '—'}`);
          for (const item of modeDetails) {
            output(
              `  - ${item.ref} · sandbox: ${item.sandboxBackend} · plugins: ${item.plugins.join(', ') || '(none)'}`,
            );
          }
        }
        return 0;
      }

      const notFoundMsg = `Mode "${target}" is not installed.`;
      if (json) {
        process.stdout.write(JSON.stringify({ ok: false, error: notFoundMsg }) + '\n');
      } else {
        diagnostic(`Error: ${notFoundMsg}`);
      }
      return 1;
    }

    if (action === 'install') {
      const source = argument!;
      const gh = parseGitHubModeSource(source);
      const scpPath = gh ? undefined : gitScpUrl.exec(source)?.[1];
      const remote = Boolean(gh) || gitUrl.test(source) || scpPath !== undefined;
      const ref = (parsed.values.ref as string | undefined) ?? gh?.ref;
      if (parsed.values.ref !== undefined && (!remote || !ref?.trim() || ref.startsWith('-'))) {
        throw new CliError('USAGE');
      }
      let sourceDir: string;
      let sourceName: string | undefined;
      if (remote) {
        const cloneTarget = gh ? gh.repoUrl : source;
        if (!gh) assertSafeGitValue(cloneTarget, 'Git URL');
        const repoPath = gh ? undefined : (scpPath ?? decodeURIComponent(new URL(source).pathname));
        sourceName = gh
          ? gh.subpath
            ? path.posix.basename(gh.subpath)
            : gh.repoName
          : path.posix.basename(repoPath!).replace(/\.git$/i, '');
        cloneRoot = await mkdtemp(path.join(tmpdir(), 'saturn-mode-clone-'));
        const repoDir = path.join(cloneRoot, 'repository');
        await cloneModeSource(cloneTarget, repoDir, ref, env);
        if (gh?.subpath) {
          sourceDir = path.resolve(repoDir, gh.subpath);
          if (!isInsideSkillDir(repoDir, sourceDir)) {
            throw new UsageError('Invalid Mode subpath. Use a path inside the repository.');
          }
        } else {
          sourceDir = repoDir;
        }
      } else {
        sourceDir = path.resolve(workdir, source);
      }
      let installedCheck: ModeCheck | undefined;
      const installed = await installModeBundle(
        sourceDir,
        {
          env,
          name: parsed.values.name as string | undefined,
          force: parsed.values.force as boolean | undefined,
          ...(sourceName === undefined ? {} : { sourceName }),
        },
        (check) => {
          installedCheck = check;
          report(check);
          if (!json) {
            for (const capability of check.capabilities) output(capability);
          }
        },
      );
      if (json) {
        process.stdout.write(
          JSON.stringify({
            ok: true,
            destination: installed.destination,
            inPlace: installed.inPlace,
            ...(installedCheck
              ? {
                  summary: installedCheck.summary,
                  warnings: installedCheck.warnings,
                  capabilities: installedCheck.capabilities,
                }
              : {}),
          }) + '\n',
        );
      } else {
        output(
          `${installed.inPlace ? 'Checked existing Mode bundle at' : 'Installed Mode bundle at'} ${installed.destination}`,
        );
      }
      return 0;
    }
    if (action === 'remove') {
      await removeModeBundle(argument!, env);
      if (json) {
        process.stdout.write(JSON.stringify({ ok: true, removed: argument! }) + '\n');
      } else {
        output(`Removed Mode bundle "${argument}"`);
      }
      return 0;
    }

    if (action === 'list') {
      const builtins = BUILTIN_MODES.map(({ ref }) => ref);
      const bundles: ModeBundleSummary[] = [];
      const errors: { directory: string; message: string }[] = [];
      for (const directory of await userModeDirectories(env)) {
        try {
          const bundle = await readModeBundle(directory);
          if (bundle) bundles.push(await summarize(bundle, false));
        } catch (error) {
          errors.push({ directory: path.basename(directory), message: message(error) });
        }
      }
      if (json) {
        process.stdout.write(JSON.stringify({ ok: errors.length === 0, builtins, bundles, errors }) + '\n');
      } else if (process.stdout.isTTY) {
        process.stdout.write(
          formatDetails(
            '模式',
            [
              ...builtins.map((name) => ({ name, meta: '内置' })),
              ...bundles.map((b) => ({
                name: b.directory,
                meta: '已安装  ·  ' + (b.version ?? '—'),
                detail:
                  b.modeRefs.join(', ') + (b.skills.length ? '  ·  Skills  ' + b.skills.join(', ') : ''),
              })),
              ...errors.map((e) => ({ name: e.directory, detail: e.message, status: 'error' as const })),
            ],
            '尚未发现 Mode。',
          ) + '\n',
        );
      } else {
        for (const ref of builtins) output(`[builtin] ${ref}`);
        for (const { directory, modeRefs, skills, version } of bundles) {
          output(
            `[bundle] ${directory} · version: ${version ?? '—'} · modes: ${modeRefs.join(', ')} · skills: ${skills.join(', ') || '—'}`,
          );
        }
        for (const error of errors) diagnostic(`Error: ${error.directory}: ${error.message}`);
      }
      return errors.length ? 1 : 0;
    }

    let failed = false;
    const checkResults: {
      directory: string;
      ok: boolean;
      summary?: ModeBundleSummary;
      warnings?: readonly string[];
      capabilities?: readonly string[];
      error?: string;
    }[] = [];
    for await (const result of checkModePackages(
      env,
      argument ? path.resolve(workdir, argument) : undefined,
    )) {
      if (result.ok) {
        if (json || ui) {
          checkResults.push({
            directory: result.directory,
            ok: true,
            summary: result.check.summary,
            warnings: result.check.warnings,
            capabilities: result.check.capabilities,
          });
        } else {
          output(`OK ${result.check.summary.directory} · ${result.check.summary.modeRefs.join(', ')}`);
          report(result.check);
        }
      } else {
        failed = true;
        if (json || ui) {
          checkResults.push({
            directory: result.directory,
            ok: false,
            error: message(result.error),
          });
        } else {
          diagnostic(`Error: ${result.directory}: ${message(result.error)}`);
        }
      }
    }
    if (ui)
      process.stdout.write(
        formatDetails(
          '模式检查',
          checkResults.map((r) => ({
            name: r.directory,
            status: !r.ok ? 'error' : r.warnings?.length ? 'warning' : 'ok',
            detail: r.error ?? r.warnings?.join(' · ') ?? '',
            meta: r.summary?.modeRefs.join(', ') ?? '',
          })),
          '没有已安装的模式包。',
        ) + '\n',
      );
    if (json) {
      process.stdout.write(JSON.stringify({ ok: !failed, results: checkResults }) + '\n');
    }
    return failed ? 1 : 0;
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (json) {
      process.stdout.write(JSON.stringify({ ok: false, error: message(error) }) + '\n');
    } else {
      diagnostic(`Error: ${message(error)}`);
    }
    return 1;
  } finally {
    if (cloneRoot !== undefined) await rm(cloneRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}
