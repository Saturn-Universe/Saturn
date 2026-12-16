import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import semver from 'semver';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { RuntimeError } from '@saturn-universe/core';
import {
  isInsideSkillDir,
  userModeDirectories,
  pluginCommandSchema,
  type PluginCommandSummary,
} from '@saturn-universe/protocol';
import {
  bundleModeDefinitionsSchema,
  modeDefinitionsSchema,
  readText,
  type RawModeDefinition,
} from './context-extensions.js';
import type { ProviderCatalog } from './provider-catalog.js';

export const modeBundleNamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const semanticVersion = z
  .string()
  .refine((value) => semver.valid(value) === value.split('+')[0], 'Expected a semantic version');
const bundleMetadataSchema = z.strictObject({
  schema_version: z.literal(1).optional(),
  name: z.string().regex(modeBundleNamePattern).optional(),
  version: semanticVersion.optional(),
  min_saturn_version: semanticVersion.optional(),
  license: z.string().optional(),
  homepage: z.string().optional(),
  description: z.string().optional(),
});
const bundleSchema = z.object({
  bundle: bundleMetadataSchema.optional(),
  modes: bundleModeDefinitionsSchema,
  // An invalid optional command must not prevent loading the rest of a Mode.
  commands: z.array(pluginCommandSchema).max(32).catch([]),
});
const { version: saturnVersion } = createRequire(import.meta.url)('../package.json') as { version: string };
const maxPromptFileBytes = 16 * 1024;

export interface ModeBundle {
  readonly commands?: readonly PluginCommandSummary[];
  readonly directory: string;
  readonly metadata: z.output<typeof bundleMetadataSchema> | undefined;
  readonly modes: Record<string, RawModeDefinition>;
}

/** Returns undefined when the directory has no manifest. */
export async function readModeBundle(directory: string): Promise<ModeBundle | undefined> {
  const root = await realpath(directory);
  const filename = path.join(root, 'mode.toml');
  const stat = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return undefined;
  const invalid = (detail: string) =>
    new RuntimeError(
      'INVALID_CONFIG',
      `Invalid mode.toml in Mode directory ${path.basename(root)}: ${detail}`,
    );
  if (!stat.isFile() || stat.nlink !== 1) throw invalid('Expected a regular, unlinked mode.toml file');
  let manifest: unknown;
  try {
    manifest = parse(await readFile(filename, 'utf8'));
  } catch {
    throw invalid('Could not read or parse TOML');
  }
  try {
    const { bundle, modes, commands } = bundleSchema.parse(manifest);
    // Compare the prerelease components as well as the major, minor and patch versions.
    const minimum = bundle?.min_saturn_version;
    if (minimum && semver.lt(saturnVersion, minimum)) {
      throw invalid(`Upgrade Saturn to ${minimum} or later (current version: ${saturnVersion})`);
    }
    for (const [ref, mode] of Object.entries(modes)) {
      if (!mode.prompts) continue;
      const { instructions_file, ...prompts } = mode.prompts;
      const load = async (file: string, field: string) => {
        try {
          return await readPromptFile(root, file);
        } catch {
          throw invalid(
            `${ref}.prompts.${field} must reference a regular UTF-8 Markdown file inside the bundle (16 KiB maximum)`,
          );
        }
      };
      const expand = async <T extends { text_file?: string | undefined; text?: string | undefined }>(
        { text_file, ...section }: T,
        field: string,
      ) => ({ ...section, ...(text_file === undefined ? {} : { text: await load(text_file, field) }) });
      if (instructions_file !== undefined)
        prompts.instructions = await load(instructions_file, 'instructions_file');
      for (const field of ['core', 'execution_policy'] as const) {
        const section = prompts[field];
        if (section) prompts[field] = await expand(section, `${field}.text_file`);
      }
      for (const role of ['main', 'planner', 'worker'] as const) {
        const sections = prompts.roles?.[role];
        if (!sections) continue;
        for (const [index, section] of sections.entries()) {
          sections[index] = await expand(section, `roles.${role}.${index}.text_file`);
        }
      }
      mode.prompts = prompts;
    }
    return {
      directory: root,
      metadata: bundle,
      ...(commands.length ? { commands } : {}),
      modes: modeDefinitionsSchema.parse(modes),
    };
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const issue = error.issues[0]!;
    throw invalid(`${issue.path.join('.') || 'manifest'}: ${issue.message}`);
  }
}

async function readPromptFile(directory: string, supplied: string): Promise<string> {
  const parts = supplied.split(/[\\/]/);
  if (
    path.posix.isAbsolute(supplied) ||
    path.win32.isAbsolute(supplied) ||
    /[:\0]/.test(supplied) ||
    parts.includes('..') ||
    path.extname(supplied).toLowerCase() !== '.md'
  )
    throw new Error('Invalid prompt path');
  const target = path.resolve(directory, ...parts);
  if (!isInsideSkillDir(directory, target)) throw new Error('Invalid prompt path');
  const stat = await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid prompt file');
  const resolved = await realpath(target);
  if (!isInsideSkillDir(directory, resolved)) throw new Error('Invalid prompt path');
  return readText(resolved, maxPromptFileBytes, stat);
}

interface ModePluginSource {
  readonly commands?: readonly PluginCommandSummary[];
  readonly directory: string;
  readonly bundled: boolean;
}

type ModeLayer = {
  readonly modes: ProviderCatalog['modes'];
  readonly pluginSource?: ModePluginSource;
};

export async function loadModeConfiguration(env: NodeJS.ProcessEnv, configured: readonly ModeLayer[]) {
  const discovered = new Map<string, ModeLayer>();
  const modePackageDirectories = new Map<string, string>();
  for (const directory of await userModeDirectories(env)) {
    try {
      if (path.relative(directory, await realpath(directory)) !== '') continue;
      const bundle = await readModeBundle(directory);
      if (!bundle) continue;
      for (const [ref, mode] of Object.entries(bundle.modes)) {
        discovered.set(ref, {
          modes: { [ref]: mode },
          pluginSource: {
            directory,
            bundled: true,
            ...(bundle.commands ? { commands: bundle.commands.filter((c) => c.mode === ref) } : {}),
          },
        });
        modePackageDirectories.set(ref, directory);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid mode.toml in Mode directory ${path.basename(directory)}`,
      );
    }
  }

  const modes = new Map<string, RawModeDefinition>();
  const modePluginSources = new Map<string, Map<string, ModePluginSource>>();
  for (const layer of [...discovered.values(), ...configured]) {
    for (const [ref, mode] of Object.entries(layer.modes ?? {})) {
      const base = modes.get(ref);
      modes.set(ref, base ? mergeModes(base, mode) : mode);
      const sources = modePluginSources.get(ref) ?? new Map<string, ModePluginSource>();
      modePluginSources.set(ref, sources);
      if (Array.isArray(mode.plugins)) {
        for (const id of sources.keys()) if (!mode.plugins.includes(id)) sources.delete(id);
      } else {
        for (const [id, plugin] of Object.entries(mode.plugins ?? {})) {
          // A workspace declaration must never gain trust from an inherited entry.
          if (!layer.pluginSource) sources.delete(id);
          else if (plugin.entry !== undefined) sources.set(id, layer.pluginSource);
        }
      }
    }
  }
  return {
    modes: modes.size ? Object.fromEntries(modes) : undefined,
    modePluginSources,
    modePackageDirectories,
  };
}

function mergeModes(base: RawModeDefinition, override: RawModeDefinition): RawModeDefinition {
  const { instructions, allowed_tools, denied_tools, web, ...rest } = override;
  const normalized = {
    ...rest,
    ...(web ? { web } : {}),
    prompts: { ...override.prompts, ...(instructions === undefined ? {} : { instructions }) },
    tools: {
      ...override.tools,
      ...(allowed_tools === undefined ? {} : { allowed_tools }),
      ...(denied_tools === undefined ? {} : { denied_tools }),
    },
  };
  const {
    instructions: baseInstructions,
    allowed_tools: baseAllowed,
    denied_tools: baseDenied,
    ...baseRest
  } = base;
  const merged = mergeTables(
    {
      ...baseRest,
      prompts: { instructions: baseInstructions, ...base.prompts },
      tools: { allowed_tools: baseAllowed, denied_tools: baseDenied, ...base.tools },
    },
    normalized,
  );

  if (override.sandbox?.backend === 'host' && base.sandbox?.backend && base.sandbox.backend !== 'host') {
    merged.sandbox = { scope: base.sandbox.scope ?? 'per_run_and_worker', ...override.sandbox };
  }

  if (Array.isArray(base.plugins) && !Array.isArray(override.plugins) && override.plugins) {
    merged.plugins = { ...Object.fromEntries(base.plugins.map((id) => [id, {}])), ...override.plugins };
  } else if (Array.isArray(override.plugins) && base.plugins && !Array.isArray(base.plugins)) {
    const basePlugins = base.plugins;
    merged.plugins = Object.fromEntries(
      override.plugins.map((id) => [id, Object.hasOwn(basePlugins, id) ? basePlugins[id] : {}]),
    );
  } else if (isTable(merged.plugins) && override.plugins && !Array.isArray(override.plugins)) {
    for (const [id, plugin] of Object.entries(override.plugins)) {
      if (plugin.allowed_tools === undefined) continue;
      const binding = merged.plugins[id];
      if (!isTable(binding)) continue;
      if (plugin.read_only_tools === undefined) delete binding.read_only_tools;
      if (plugin.auto_approve_tools === undefined) delete binding.auto_approve_tools;
    }
  }
  return merged as RawModeDefinition;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeTables(base: Record<string, unknown>, override: Record<string, unknown>) {
  const fields = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(override)) {
    const previous = fields.get(key);
    fields.set(key, isTable(previous) && isTable(value) ? mergeTables(previous, value) : value);
  }
  return Object.fromEntries(fields);
}
