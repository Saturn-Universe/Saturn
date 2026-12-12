import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { canonicalJson, RuntimeError } from '@saturn-universe/core';
import type { LoggerPort, ModeDefinition } from '@saturn-universe/core';
import {
  SATURN_PLUGIN_SDK_VERSION,
  SUPPORTED_CORDIS_VERSION,
  validatePluginCompatibility,
} from '@saturn-universe/plugin-sdk';
import type { SaturnCordisPluginV1, SaturnPluginV1 } from '@saturn-universe/plugin-sdk';
import { resolve } from 'import-meta-resolve';
import semver from 'semver';
import type { loadHostConfiguration } from '../host-configuration.js';
import { isRecord, readManifest, resolvePluginEntry } from '../mode-plugin-entry.js';
import { HOST_PLUGIN_STARTUP_TIMEOUT_MS } from './plugin-sdk-adapter.js';

type PluginConfig = NonNullable<ModeDefinition['plugins']>[number]['config'];
type PluginDescriptor = SaturnPluginV1 | SaturnCordisPluginV1;

export interface LoadedHostPlugin {
  readonly descriptor: PluginDescriptor;
  readonly config: PluginConfig;
  readonly entryUrl?: string;
  readonly files?: ReadonlyMap<string, string>;
}

const sdkPackage = '@saturn-universe/plugin-sdk';
const cordisPackage = '@deepseek-ai/cordis';
const hostRequire = createRequire(import.meta.url);
// External plugin imports must go through Node's loader, including under the test module runner.
const nativeImportModule = 'data:text/javascript,export const load = (url) => import(url)';

type PluginConfiguration = Pick<
  Awaited<ReturnType<typeof loadHostConfiguration>>,
  'configSource' | 'configPath' | 'trustedPlugins' | 'modePluginSources'
>;

export async function loadModePlugins(
  activeMode: ModeDefinition,
  configuration: PluginConfiguration,
  logger: LoggerPort,
  reload?: {
    readonly active: ReadonlyMap<string, LoadedHostPlugin>;
    readonly pluginId?: string;
    readonly timeoutMs?: number;
  },
): Promise<LoadedHostPlugin[]> {
  const { configPath, configSource, trustedPlugins, modePluginSources } = configuration;
  const isTrusted = Boolean(trustedPlugins && (configSource === 'user' || configSource === 'explicit'));
  const sources = modePluginSources?.get(activeMode.ref);
  const bindings = [...(activeMode.plugins ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const resolveBinding = (id: string, entry: string) => {
    const source = sources?.get(id);
    if (source) return resolvePluginEntry(id, source.directory, entry, source.bundled ? 'legacy' : undefined);
    if (!configPath) throw new RuntimeError('INVALID_CONFIG', 'Plugin configuration requires a file path');
    return resolvePluginEntry(id, path.dirname(configPath), entry);
  };

  if (!isTrusted) {
    let hasEnabledUntrusted = false;
    for (const binding of bindings) {
      const id = binding.id;
      if (sources?.has(id)) continue;
      const enabled = binding.enabled ?? Boolean(binding.entry);
      logger.error(
        { code: 'PLUGIN_TRUST_REQUIRED', configSource, pluginId: id, enabled },
        'Executable plugins require a user or explicit Host configuration',
      );
      if (enabled) hasEnabledUntrusted = true;
    }
    if (hasEnabledUntrusted) {
      throw new RuntimeError(
        'PLUGIN_TRUST_REQUIRED',
        'Enabled plugins require a user or explicit Host configuration',
      );
    }
  }

  const loaded: LoadedHostPlugin[] = [];
  for (const binding of bindings) {
    const id = binding.id;
    if (reload?.pluginId !== undefined && reload.pluginId !== id) continue;

    const enabled = binding.enabled ?? Boolean(binding.entry);
    if (!enabled) continue;
    const entry = binding.entry;
    if (!entry) {
      throw new RuntimeError('INVALID_CONFIG', `Mode ${activeMode.ref} plugin ${id} is missing an entry`);
    }
    const source = sources?.get(id);
    const resolved = await resolveBinding(id, entry);
    const manifestRoot = source?.bundled
      ? isWithinOrEqual(source.directory, resolved.filename)
        ? source.directory
        : path.dirname(source.directory)
      : undefined;
    const mergedConfig = binding.config ? ({ ...binding.config } as PluginConfig) : undefined;
    loaded.push(
      await loadPluginFromEntry(
        id,
        resolved.filename,
        resolved.directoryManifest,
        manifestRoot,
        mergedConfig,
        reload,
      ),
    );
  }

  return loaded;
}

async function loadPluginFromEntry(
  id: string,
  filename: string,
  directoryManifest: string | undefined,
  rootDirectory: string | undefined,
  config: PluginConfig,
  reload?: {
    readonly active: ReadonlyMap<string, LoadedHostPlugin>;
    readonly pluginId?: string;
    readonly timeoutMs?: number;
  },
): Promise<LoadedHostPlugin> {
  const entryUrl = pathToFileURL(filename).href;
  await verifyCordisImport(id, entryUrl);
  await verifyPackageDependencies(id, filename, directoryManifest, rootDirectory);
  const previous = reload?.active.get(id);
  if (
    previous?.entryUrl === entryUrl &&
    previous.files &&
    previous.files.size &&
    canonicalJson(config ?? null) === canonicalJson(previous.config ?? null) &&
    (await filesUnchanged(previous.files))
  ) {
    validateDescriptor(id, previous.descriptor);
    if (previous.descriptor.kind === 'cordis') await verifyCordisInstance(id, filename);
    return previous;
  }
  const { exports, files } = await importPlugin(
    id,
    entryUrl,
    reload?.timeoutMs ?? HOST_PLUGIN_STARTUP_TIMEOUT_MS,
  );
  const descriptor = validateDescriptor(id, exports.default ?? exports.plugin);
  if (descriptor.kind === 'cordis') await verifyCordisInstance(id, filename);
  return { descriptor, config, entryUrl, files };
}

function digest(source: string | ArrayBuffer | ArrayBufferView) {
  const bytes =
    typeof source === 'string'
      ? source
      : ArrayBuffer.isView(source)
        ? Buffer.from(source.buffer, source.byteOffset, source.byteLength)
        : Buffer.from(source);
  return createHash('sha256').update(bytes).digest('hex');
}

async function filesUnchanged(files: ReadonlyMap<string, string>) {
  return (
    await Promise.all(
      [...files].map(async ([url, hash]) => {
        try {
          return digest(await readFile(new URL(url))) === hash;
        } catch {
          return false;
        }
      }),
    )
  ).every(Boolean);
}

async function importPlugin(id: string, entryUrl: string, timeoutMs: number) {
  const parameter = 'saturn-plugin-generation';
  const generation = randomUUID();
  const entry = new URL(entryUrl);
  entry.searchParams.set(parameter, generation);
  const files = new Map<string, string>();
  const isGeneration = (url?: string) =>
    url?.startsWith('file:') && new URL(url).searchParams.get(parameter) === generation;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      // Keep shared packages, including both SDK and Cordis, on Node's normal cache keys.
      if (
        !isGeneration(context.parentURL) ||
        !/^(\.\.?[/\\]|file:)/.test(specifier) ||
        !resolved.url.startsWith('file:') ||
        new URL(resolved.url).pathname.split('/').includes('node_modules')
      )
        return resolved;
      const url = new URL(resolved.url);
      url.searchParams.set(parameter, generation);
      return { ...resolved, url: url.href };
    },
    load(url, context, next) {
      const loaded = next(url, context);
      if (isGeneration(url) && loaded.source !== null && loaded.source !== undefined) {
        const file = new URL(url);
        file.searchParams.delete(parameter);
        files.set(file.href, digest(loaded.source));
      }
      return loaded;
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new RuntimeError('HOST_PLUGIN_STARTUP_TIMEOUT', `Plugin ${id} import timed out`)),
        timeoutMs,
      );
    });
    const exports: { default?: unknown; plugin?: unknown } = await Promise.race([
      import(/* @vite-ignore */ nativeImportModule)
        .then(({ load }) => load(entry.href))
        .catch((error: unknown) => {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          const reason =
            error instanceof SyntaxError
              ? 'invalid JavaScript syntax'
              : code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
                ? 'a referenced module or package could not be resolved'
                : 'module initialization failed';
          throw new RuntimeError('PLUGIN_IMPORT_FAILED', `Could not import plugin ${id}: ${reason}`);
        }),
      timeout,
    ]);
    return { exports, files };
  } finally {
    clearTimeout(timer);
    hooks.deregister();
  }
}

function validateDescriptor(id: string, value: unknown): PluginDescriptor {
  const invalid = (field: string, expected: string) =>
    new RuntimeError(
      'INVALID_PLUGIN_DESCRIPTOR',
      `Invalid descriptor for plugin ${id}: ${field} must be ${expected}`,
    );
  if (!isRecord(value)) throw invalid('export', 'an object');
  const { kind, apiVersion, sdkVersion, version, cordisVersion, cordisContextClass, plugin } = value;
  if (typeof value.id !== 'string') throw invalid('id', 'a string');
  if (typeof version !== 'string' || !version.trim() || version !== version.trim())
    throw invalid('version', 'a non-empty trimmed string');
  if (typeof apiVersion !== 'number') throw invalid('apiVersion', 'a number');
  if (sdkVersion !== undefined && typeof sdkVersion !== 'string') throw invalid('sdkVersion', 'a string');
  if (typeof sdkVersion === 'string' && !semver.valid(sdkVersion))
    throw new RuntimeError('PLUGIN_SDK_INCOMPATIBLE', `Plugin ${id} sdkVersion must be a semantic version`);
  if (value.id !== id)
    throw new RuntimeError(
      'PLUGIN_ID_MISMATCH',
      `The descriptor ID must match the configured plugin ID ${id}`,
    );

  const common = { apiVersion, ...(sdkVersion !== undefined ? { sdkVersion } : {}) };
  if (kind !== 'saturn-registrar' && kind !== 'cordis') throw invalid('kind', 'saturn-registrar or cordis');
  if (kind === 'saturn-registrar' && typeof value.setup !== 'function') throw invalid('setup', 'a function');
  if (kind === 'cordis') {
    if (typeof cordisVersion !== 'string') throw invalid('cordisVersion', 'a string');
    if (!semver.valid(cordisVersion))
      throw new RuntimeError(
        'PLUGIN_CORDIS_INCOMPATIBLE',
        `Plugin ${id} cordisVersion must be a semantic version`,
      );
    if (typeof plugin !== 'function' && (!isRecord(plugin) || typeof plugin.apply !== 'function'))
      throw invalid('plugin', 'a function or an object with an apply function');
  }
  const compatibility =
    kind === 'saturn-registrar'
      ? validatePluginCompatibility({ ...common, kind })
      : validatePluginCompatibility({
          ...common,
          kind,
          cordisVersion: cordisVersion as string,
          cordisContextClass,
          hostCordisContextClass: Context,
        });
  if (!compatibility.ok) throw new RuntimeError(compatibility.error.code, compatibility.error.message);
  return value as unknown as PluginDescriptor;
}

function cordisInstanceMismatch(id: string) {
  return new RuntimeError(
    'PLUGIN_CORDIS_INSTANCE_MISMATCH',
    `Plugin ${id} must resolve the Host's Cordis instance`,
  );
}

export async function checkPluginCordisPath(id: string, filename: string) {
  await verifyCordisImport(id, pathToFileURL(filename).href, true);
}

async function verifyCordisImport(id: string, entryUrl: string, localDiagnostic = false) {
  let pluginCordis: string;
  try {
    pluginCordis = resolve(cordisPackage, entryUrl);
  } catch (error) {
    // Offline checks diagnose a proven second instance, not malformed ancestor
    // manifests outside a bundle. Host loading still enforces strict resolution.
    if (localDiagnostic && (error as NodeJS.ErrnoException).code === 'ERR_INVALID_PACKAGE_CONFIG') return;
    // Registrars can run without Cordis in their module search path.
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return;
    throw cordisInstanceMismatch(id);
  }
  const [pluginPath, hostPath] = await Promise.all([
    realpath(fileURLToPath(pluginCordis)),
    realpath(fileURLToPath(resolve(cordisPackage, import.meta.url))),
  ]).catch(() => {
    throw cordisInstanceMismatch(id);
  });
  if (pluginPath !== hostPath) {
    if (localDiagnostic)
      throw new Error(
        'PLUGIN_CORDIS_INSTANCE_MISMATCH: ' +
          id +
          ' resolves Cordis at ' +
          pluginPath +
          ', but the Host uses ' +
          hostPath +
          '. Use an independent SATURN_HOME outside the other installation and reinstall the Mode.',
      );
    throw cordisInstanceMismatch(id);
  }
}

async function verifyCordisInstance(id: string, filename: string) {
  try {
    const pluginRequire = createRequire(filename);
    const [pluginCordis, hostCordis] = await Promise.all([
      realpath(pluginRequire.resolve(cordisPackage)),
      realpath(hostRequire.resolve(cordisPackage)),
    ]);
    if (pluginCordis === hostCordis && pluginRequire(pluginCordis).Context === Context) return;
  } catch {
    // Failure to resolve or read the constructor also prevents verifying shared identity.
  }
  throw cordisInstanceMismatch(id);
}

function isWithinOrEqual(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../');
}

async function readNearestPackageManifest(filename: string, rootDirectory?: string) {
  const boundary = rootDirectory ? path.resolve(rootDirectory) : undefined;
  let current = path.dirname(path.resolve(filename));
  while (!boundary || isWithinOrEqual(boundary, current)) {
    const candidate = path.join(current, 'package.json');
    const manifest = await readManifest(candidate);
    if (manifest !== undefined) return { filename: candidate, manifest };
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export async function verifyPackageDependencies(
  id: string,
  filename: string,
  directoryManifest?: string,
  rootDirectory?: string,
) {
  const manifests: Record<string, unknown>[] = [];
  try {
    const seen = new Set<string>();
    if (directoryManifest !== undefined) {
      const resolvedDirManifest = path.resolve(directoryManifest);
      seen.add(resolvedDirManifest);
      const manifest = await readManifest(resolvedDirManifest);
      if (manifest !== undefined) manifests.push(manifest);
    }
    const nearest = await readNearestPackageManifest(filename, rootDirectory);
    if (nearest && !seen.has(path.resolve(nearest.filename))) {
      manifests.push(nearest.manifest);
    }
  } catch {
    throw new RuntimeError('PLUGIN_PACKAGE_INVALID', `Could not read package metadata for plugin ${id}`);
  }
  for (const manifest of manifests) {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const dependencies = manifest?.[field];
      if (!isRecord(dependencies)) continue;
      for (const [name, version, code] of [
        [sdkPackage, SATURN_PLUGIN_SDK_VERSION, 'PLUGIN_SDK_INCOMPATIBLE'],
        [cordisPackage, SUPPORTED_CORDIS_VERSION, 'PLUGIN_CORDIS_INCOMPATIBLE'],
      ] as const) {
        if (!Object.hasOwn(dependencies, name)) continue;
        const range = dependencies[name];
        if (typeof range !== 'string' || !semver.satisfies(version, range, { includePrerelease: true }))
          throw new RuntimeError(
            code,
            `Plugin ${id} must declare a ${name} range in ${field} compatible with ${version}`,
          );
      }
    }
  }
}
