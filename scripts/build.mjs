import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { declaredDependencies, dependencyOrder, readWorkspacePackages } from './workspace-packages.mjs';

const emittedFilePrefix = 'TSFILE: ';
const compilerOutputFile = /(?:\.(?:[cm]?js|jsx)|\.d\.[cm]?ts)(?:\.map)?$/;

function fileKey(filename) {
  const absolute = path.resolve(filename);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function pruneCompilerOutputs(dist, emitted) {
  const directories = [dist];
  for (const directory of directories) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) directories.push(filename);
      else if (entry.isFile() && compilerOutputFile.test(entry.name) && !emitted.has(fileKey(filename))) {
        rmSync(filename, { force: true });
      }
    }
  }
}

// Combine package-local modules on the cold path. Bare imports stay external
// so plugins, the Host, and the storage worker use the installed dependencies.
const startupEntries = new Map([
  ['@saturn-universe/protocol', 'index.js'],
  ['@saturn-universe/storage', 'worker.js'],
  ['@saturn-universe/runtime-host', 'composition.js'],
]);

async function bundleStartupEntry(directory, filename, destination = filename) {
  const { build } = await import('vite');
  const result = await build({
    root: directory,
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      ssr: true,
      target: 'node26',
      minify: false,
      write: false,
      rollupOptions: {
        input: filename,
        external: (id) => !path.isAbsolute(id) && !id.startsWith('.'),
        preserveEntrySignatures: 'strict',
        output: { format: 'es', inlineDynamicImports: true },
      },
    },
  });
  const [entry] = result.output;
  if (result.output.length !== 1 || entry.type !== 'chunk' || !entry.isEntry)
    throw new Error(`Unexpected build output for ${filename}`);
  writeFileSync(destination, entry.code);
  return entry.imports;
}

function releaseFiles(dist, include = () => true) {
  const files = new Map();
  const directories = [dist];
  for (const directory of directories) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory() && !['node_modules', '.git'].includes(entry.name)) {
        directories.push(filename);
      } else if (entry.isFile() && !entry.name.startsWith('.env')) {
        const relative = path.relative(dist, filename).split(path.sep).join('/');
        if (include(relative))
          files.set(relative, createHash('sha256').update(readFileSync(filename)).digest('hex'));
      }
    }
  }
  return Object.fromEntries(files);
}

const root = realpathSync(process.cwd());
const packages = readWorkspacePackages(root);
const releaseManifest = process.env.SATURN_RELEASE_BUILD_MANIFEST;
const releaseOutputs = new Map();
const compilerInputs = new Map();
const compilerOutputs = new Set();
const graph = new Map();
for (const [name, { manifest }] of packages) {
  graph.set(
    name,
    Object.keys(declaredDependencies(manifest)).filter((dependency) => packages.has(dependency)),
  );
}

for (const name of dependencyOrder(graph)) {
  const { dir } = packages.get(name);
  if (name === '@saturn-universe/web') {
    const result = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], {
      cwd: dir,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
    // The two products share TypeScript sources, never an installed CLI.
    // Keep Node entrypoints outside the static document root.
    const cli = packages.get('@saturn-universe/cli').dir;
    const dist = path.join(dir, 'dist');
    for (const [source, target] of [
      ['web-entry', 'index'],
      ['web-service', 'web-service'],
      ['web-daemon', 'web-daemon'],
    ]) {
      const imports = await bundleStartupEntry(
        cli,
        path.join(cli, 'dist', source + '.js'),
        path.join(dist, target + '.js'),
      );
      for (const specifier of imports) {
        if (specifier.startsWith('node:')) continue;
        const dep = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/');
        if (!Object.hasOwn(packages.get(name).manifest.dependencies, dep))
          throw new Error('Undeclared Web runtime import: ' + specifier);
      }
    }
    if (releaseManifest) {
      const allowed = packages.get(name).manifest.files;
      releaseOutputs.set(
        name,
        releaseFiles(dist, (file) =>
          allowed.some((entry) => 'dist/' + file === entry || ('dist/' + file).startsWith(entry + '/')),
        ),
      );
    }
    continue;
  }
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/typescript/bin/tsc',
      '-p',
      path.join(dir, 'tsconfig.build.json'),
      '--noEmitOnError',
      '--listEmittedFiles',
      ...(releaseManifest ? ['--listFiles'] : []),
    ],
    { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const emitted = new Set();
  for (const line of (result.stdout ?? '').split(/(?<=\n)/)) {
    const filename = line.trimEnd();
    if (filename.startsWith(emittedFilePrefix)) {
      emitted.add(fileKey(filename.slice(emittedFilePrefix.length)));
    } else if (
      releaseManifest &&
      path.isAbsolute(filename) &&
      (result.status === 0 || existsSync(filename))
    ) {
      const relative = path.relative(root, filename);
      const parts = relative.split(path.sep);
      if (parts[0] !== '..' && !path.isAbsolute(relative) && !parts.includes('node_modules')) {
        const key = fileKey(filename);
        // Declarations produced by an earlier package in this build already have output evidence.
        if (!compilerOutputs.has(key)) compilerInputs.set(key, parts.join('/'));
      }
    } else {
      process.stdout.write(line);
    }
  }
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  const dist = path.join(dir, 'dist');
  const prefix = fileKey(dist) + path.sep;
  const builtDist =
    [...emitted].some((filename) => filename.startsWith(prefix)) &&
    lstatSync(dist, { throwIfNoEntry: false })?.isDirectory();
  if (builtDist) {
    pruneCompilerOutputs(dist, emitted);
    const entry = startupEntries.get(name);
    if (entry) await bundleStartupEntry(dir, path.join(dist, entry));
  }
  if (builtDist && name === '@saturn-universe/protocol') {
    const target = path.join(dist, 'builtin-skills');
    rmSync(target, { recursive: true, force: true });
    cpSync(path.join(dir, 'src', 'builtin-skills'), target, { recursive: true });
  }
  if (name === '@saturn-universe/web-gateway') {
    // Older builds copied frontend assets into the gateway distribution.
    rmSync(path.join(dist, 'ui'), { recursive: true, force: true });
  }
  if (name === '@saturn-universe/runtime-host') {
    // Remove assets left by builds from before plugins were distributed separately.
    const builtinTarget = path.join(dist, 'builtin-plugins');
    rmSync(builtinTarget, { recursive: true, force: true });
  }
  if (releaseManifest) {
    if (!builtDist) throw new Error(`Release build produced no compiler output for ${name}`);
    for (const file of emitted) compilerOutputs.add(file);
    releaseOutputs.set(
      name,
      releaseFiles(dist, (file) => name !== '@saturn-universe/cli' || !file.startsWith('web-')),
    );
  }
}
if (releaseManifest) {
  const inputs = [...compilerInputs.values()].sort();
  const outputs = Object.fromEntries(releaseOutputs);
  writeFileSync(releaseManifest, JSON.stringify({ inputs, outputs }), { flag: 'wx' });
}
console.log(`Built ${packages.size} packages`);
