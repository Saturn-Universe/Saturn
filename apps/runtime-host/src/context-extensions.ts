import path from 'node:path';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { z } from 'zod';
import { contextExtensionRefPattern, RuntimeError } from '@saturn-universe/core';
import { modeWebWorkspaceSchema } from '@saturn-universe/protocol';
import type { FrozenSkill, ModeDefinition, RunConfig } from '@saturn-universe/core';
import { readFileWindow, relativePathWithin } from '@saturn-universe/tools';
import {
  configurationTable,
  pluginConfigSchema,
  pluginEntrySchema,
  pluginIdSchema,
} from './plugin-configuration.js';
import { configuredPluginGrantFields, validConfiguredPluginGrant } from './plugin-tool-grants.js';
import { configuredRunBudgetShape, configuredWorkerShape } from './run-budget.js';
import { modeCompactionSchema, modeRetrySchema } from './runtime-tuning.js';

const maxFileBytes = 64 * 1024;
const maxSnapshotBytes = 256 * 1024;
const ref = z.string().regex(contextExtensionRefPattern);
const resourceName = z.string().min(1).max(1024);
const identifier = z.string().trim().min(1).max(200);
const toolNames = z
  .array(z.string().min(1).max(128))
  .max(256)
  .refine((items) => new Set(items).size === items.length);

const promptMode = z.enum(['append', 'replace']);
const promptText = z.string().max(16384);
const instructionsText = z.string().trim().min(1).max(16384);
const rolePromptSectionShape = {
  id: identifier.optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  required: z.boolean().optional(),
  mode: promptMode.optional(),
};

const promptOverrideSchema = z
  .strictObject({ mode: promptMode, text: promptText })
  .refine((value) => value.mode === 'replace' || value.text.trim().length > 0);

const rolePromptSectionSchema = z
  .strictObject({ ...rolePromptSectionShape, text: promptText })
  .refine((value) => (value.mode ?? 'append') === 'replace' || value.text.trim().length > 0);

function promptRolesSchema<T extends z.ZodType>(section: T) {
  return z.strictObject({
    main: z.array(section).max(32).optional(),
    planner: z.array(section).max(32).optional(),
    worker: z.array(section).max(32).optional(),
  });
}

const modePromptsSchema = z.strictObject({
  instructions: instructionsText.optional(),
  core: promptOverrideSchema.optional(),
  execution_policy: promptOverrideSchema.optional(),
  roles: promptRolesSchema(rolePromptSectionSchema).optional(),
});

const promptFile = z.string().min(1).max(1024);
const bundleTextFields = { text: promptText.optional(), text_file: promptFile.optional() };
const onePromptText = ({ text, text_file }: { text?: string | undefined; text_file?: string | undefined }) =>
  (text === undefined) !== (text_file === undefined);
const onePromptTextMessage = 'Specify exactly one of text or text_file';
const bundlePromptOverride = z
  .strictObject({ mode: promptMode, ...bundleTextFields })
  .refine(onePromptText, onePromptTextMessage);
const bundleRolePrompt = z
  .strictObject({ ...rolePromptSectionShape, ...bundleTextFields })
  .refine(onePromptText, onePromptTextMessage);
const bundlePromptsSchema = z
  .strictObject({
    instructions: instructionsText.optional(),
    instructions_file: promptFile.optional(),
    core: bundlePromptOverride.optional(),
    execution_policy: bundlePromptOverride.optional(),
    roles: promptRolesSchema(bundleRolePrompt).optional(),
  })
  .refine(
    ({ instructions, instructions_file }) => instructions === undefined || instructions_file === undefined,
    'instructions and instructions_file are mutually exclusive',
  );

const modeToolFilterShape = {
  allowed_tools: toolNames.optional(),
  denied_tools: toolNames.optional(),
};

const modeRoleToolFilter = z.strictObject(modeToolFilterShape);
const modeReasoningEffort = z.enum(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const modeToolsSchema = z.strictObject({
  workspace_tools: z.boolean().optional(),
  process_manager: z.boolean().optional(),
  builtin_agent_tools: z.boolean().optional(),
  edit_strategy: z.enum(['file', 'patch']).optional(),
  ...modeToolFilterShape,
  roles: z
    .strictObject({ main: modeRoleToolFilter.optional(), worker: modeRoleToolFilter.optional() })
    .optional(),
  permission_mode: z.enum(['strict', 'default', 'full']).optional(),
});

const modePluginEntrySchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    entry: pluginEntrySchema.optional(),
    config: pluginConfigSchema.optional(),
    ...configuredPluginGrantFields(toolNames),
  })
  .partial({ allowed_tools: true })
  .refine(validConfiguredPluginGrant);

const modePluginsSchema = z.union([
  z.array(pluginIdSchema).max(64),
  configurationTable(pluginIdSchema, modePluginEntrySchema),
]);

const sandboxReadonlyMountSchema = z.strictObject({
  host_path: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .refine((value) => !/[\0\r\n]/.test(value) && !value.split(/[\\/]/).includes('..')),
  container_path: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .refine(
      (value) =>
        !/[\0\r\n\\]/.test(value) &&
        !value.split('/').includes('..') &&
        path.posix.normalize(value).startsWith('/readonly/') &&
        path.posix.normalize(value) !== '/readonly/',
    ),
});

const sandboxResourcesSchema = z.strictObject({
  gpu_device: z.number().int().nonnegative().optional(),
  cpus: z.number().positive().max(128).optional(),
  memory_mb: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024)
    .optional(),
  pids_limit: z.number().int().positive().max(100_000).optional(),
  disk_soft_limit_mb: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024)
    .optional(),
});

const sandboxRetentionSchema = z.strictObject({
  mode: z.enum(['always', 'on_success', 'ttl']),
  ttl_hours: z
    .number()
    .positive()
    .max(24 * 365)
    .optional(),
});

export const sandboxSnapshotExcludeSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((name) => name !== '.' && name !== '..' && !/[\0\r\n/\\]/.test(name), {
        message: 'Use a directory name without path separators',
      }),
  )
  .max(128);

export const modeSandboxSchema = z.strictObject({
  backend: z.enum(['host', 'native', 'auto', 'docker', 'gvisor', 'sysbox']).optional(),
  scope: z.enum(['none', 'per_run_and_worker']).optional(),
  image: z.string().trim().min(1).max(512).optional(),
  network: z.enum(['none', 'internal', 'proxy', 'strict_proxy', 'bridge']).optional(),
  network_name: z.string().trim().min(1).max(128).optional(),
  proxy_url: z.string().trim().min(1).max(1024).optional(),
  env: z.record(z.string(), z.string()).optional(),
  extra_hosts: z.record(z.string(), z.string()).optional(),
  strict_proxy: z
    .strictObject({
      image: z.string().trim().min(1).max(512).optional(),
      allowed_destinations: z.array(z.string().trim().min(1).max(260)).min(1).max(128),
    })
    .optional(),
  cap_add: z
    .array(z.string().regex(/^[A-Z0-9_]+$/))
    .max(32)
    .optional(),
  readonly_mounts: z.array(sandboxReadonlyMountSchema).max(32).optional(),
  kvm: z.boolean().optional(),
  tmpfs_size_mb: z.number().int().positive().max(65536).optional(),
  resources: sandboxResourcesSchema.optional(),
  retention: sandboxRetentionSchema.optional(),
  snapshot_exclude: sandboxSnapshotExcludeSchema.optional(),
  outputs: z
    .array(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/))
    .min(1)
    .max(32)
    .optional(),
  fallback_policy: z.enum(['fail_closed', 'allow_host_fallback']).optional(),
  allow_target_services: z.boolean().optional(),
  worker_allow_target_services: z.boolean().optional(),
  max_targets_per_run: z.number().int().positive().optional(),
  max_concurrent_containers: z.number().int().positive().optional(),
  allowed_target_capabilities: z
    .array(z.string().regex(/^[A-Z0-9_]+$/))
    .max(16)
    .optional(),
});

const modeTeamSchema = z.strictObject({
  max_depth: z.number().int().min(1).max(2).optional(),
  default_concurrency: z.number().int().positive().optional(),
  default_preset: identifier.optional(),
  max_concurrency: z.number().int().positive().optional(),
  max_active_depth1: z.number().int().positive().optional(),
  worker_soft_checkpoint_ms: z.number().int().nonnegative().optional(),
  async_coordinator: z.boolean().optional(),
  async_workers: z.boolean().optional(),
  coordinator_poll_interval_ms: z.number().int().min(0).optional(),
});

const modeLimitsSchema = z.strictObject(configuredRunBudgetShape());

// Layers may override just a setting. Validate the full workspace after merging.
const webSettings = modeWebWorkspaceSchema.shape.settings.unwrap().shape;
const webLayer = modeWebWorkspaceSchema.partial().extend({
  settings: z
    .strictObject({
      default_view: webSettings.defaultView,
      compact: webSettings.compact,
      wiki_library: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
        .optional(),
    })
    .optional(),
});

const modeDefinitionShape = {
  web: webLayer.optional().catch(undefined),
  tui: z.strictObject({ theme: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/) }).optional(),
  remote_write: z.boolean().optional(),
  diff_sidebar: z.boolean().optional(),
  display_name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().min(1).max(1000).optional(),
  instructions: instructionsText.optional(),
  allowed_tools: toolNames.optional(),
  denied_tools: toolNames.optional(),
  prompts: modePromptsSchema.optional(),
  tools: modeToolsSchema.optional(),
  reasoning: z
    .strictObject({
      main_effort: modeReasoningEffort.optional(),
      worker_effort: modeReasoningEffort.optional(),
    })
    .optional(),
  plugins: modePluginsSchema.optional(),
  sandbox: modeSandboxSchema.optional(),
  team: modeTeamSchema.optional(),
  limits: modeLimitsSchema.optional(),
  worker: z.strictObject(configuredWorkerShape).optional(),
  retry: modeRetrySchema.optional(),
  compaction: modeCompactionSchema.optional(),
};

type LegacyModeFields = Pick<z.output<typeof modeToolsSchema>, 'allowed_tools' | 'denied_tools'> & {
  instructions?: string | undefined;
  tools?: z.output<typeof modeToolsSchema> | undefined;
  prompts?: { instructions?: string | undefined } | undefined;
};

function hasUniqueModeFields(value: LegacyModeFields) {
  return (
    !(value.allowed_tools !== undefined && value.tools?.allowed_tools !== undefined) &&
    !(value.denied_tools !== undefined && value.tools?.denied_tools !== undefined) &&
    !(value.instructions !== undefined && value.prompts?.instructions !== undefined)
  );
}

const uniqueModeFieldsMessage = 'Do not specify the same prompt or tool field at both levels';

export const modeDefinitionSchema = z
  .strictObject(modeDefinitionShape)
  .refine(hasUniqueModeFields, uniqueModeFieldsMessage);

export type RawModeDefinition = z.output<typeof modeDefinitionSchema>;

export const modeDefinitionsSchema = z.record(ref, modeDefinitionSchema);
export const bundleModeDefinitionsSchema = z.record(
  ref,
  z
    .strictObject({ ...modeDefinitionShape, prompts: bundlePromptsSchema.optional() })
    .refine(hasUniqueModeFields, uniqueModeFieldsMessage)
    .refine(
      ({ instructions, prompts }) => instructions === undefined || prompts?.instructions_file === undefined,
      'instructions and instructions_file are mutually exclusive',
    ),
);
export const skillDefinitionsSchema = z.record(
  ref,
  z.strictObject({ path: resourceName, resources: z.array(resourceName).max(16).optional() }),
);
export async function freezeContextExtensions(
  root: string,
  mode: Pick<ModeDefinition, 'ref' | 'prompts' | 'tools'>,
  availableSkills: z.output<typeof skillDefinitionsSchema> | undefined,
  skillRefs: readonly string[] = [],
): Promise<Pick<RunConfig, 'contextExtensions'>> {
  if (skillRefs.length > 16) throw invalid();
  const modeInstructions = mode.prompts?.instructions ?? '';
  const { allowedTools, deniedTools, editStrategy, roles } = mode.tools ?? {};
  const hasFrozenMode =
    Boolean(modeInstructions.trim()) ||
    allowedTools !== undefined ||
    deniedTools !== undefined ||
    editStrategy !== undefined ||
    roles !== undefined;
  if (!hasFrozenMode && !skillRefs.length) return {};
  if (new Set(skillRefs.map((value) => value.split('@')[0])).size !== skillRefs.length) throw invalid();
  const skills: FrozenSkill[] = [];
  let remaining = maxSnapshotBytes - Buffer.byteLength(modeInstructions);
  for (const ref of skillRefs) {
    const source = availableSkills?.[ref];
    if (!source || path.basename(source.path) !== 'SKILL.md') throw invalid();
    const manifest = await resolveFile(root, root, source.path);
    if (path.basename(manifest) !== 'SKILL.md') throw invalid();
    const instructions = skillInstructions(await readText(manifest, remaining));
    remaining -= Buffer.byteLength(instructions);
    const resources: { path: string; text: string }[] = [];
    const seen = new Set([manifest]);
    for (const name of source.resources ?? []) {
      const file = await resolveFile(root, path.dirname(manifest), name);
      if (seen.has(file)) throw invalid();
      seen.add(file);
      const text = await readText(file, remaining);
      remaining -= Buffer.byteLength(text);
      resources.push({ path: name, text });
    }
    skills.push({ ref, instructions, resources });
  }
  return {
    contextExtensions: {
      ...(hasFrozenMode
        ? {
            mode: {
              ref: mode.ref,
              instructions: modeInstructions,
              ...(allowedTools !== undefined ? { allowedTools: [...allowedTools] } : {}),
              ...(deniedTools !== undefined ? { deniedTools: [...deniedTools] } : {}),
              ...(editStrategy !== undefined ? { editStrategy } : {}),
              ...(roles !== undefined ? { toolRoles: structuredClone(roles) } : {}),
            },
          }
        : {}),
      skills,
    },
  };
}

async function resolveFile(root: string, directory: string, supplied: string): Promise<string> {
  try {
    if (path.isAbsolute(supplied) || /[:\x00]/.test(supplied)) throw invalid();
    const target = path.resolve(directory, supplied);
    checkLocation(root, directory, target);
    const resolved = await realpath(target);
    checkLocation(root, directory, resolved);
    const info = await lstat(resolved);
    if (!info.isFile() || info.nlink !== 1) throw invalid();
    return resolved;
  } catch {
    throw invalid();
  }
}

function checkLocation(root: string, directory: string, resolved: string) {
  if (!relativePathWithin(directory, resolved)) throw invalid();
  const parts = path.relative(root, resolved).toLowerCase().split(path.sep);
  if (parts[0] === '.saturn' && parts[1] === 'skills') parts.splice(0, 2);
  if (parts.some((part) => /^(\.saturn|\.env(?:\..*)?|\.git)$/.test(part))) throw invalid();
  if (
    process.platform === 'win32' &&
    parts.some(
      (part) => /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/.test(part),
    )
  )
    throw invalid();
}

function skillInstructions(manifest: string): string {
  const normalized = manifest.replace(/\r\n/g, '\n');
  let body = normalized;
  if (normalized.startsWith('---\n')) {
    // Metadata and optional manifest keys are descriptive. Only the Markdown body supplies instructions.
    const end = normalized.indexOf('\n---\n', 4);
    if (end < 0) throw invalid();
    body = normalized.slice(end + 5);
  }
  if (!body.trim()) throw invalid();
  return body.trim();
}

export async function readText(file: string, remaining: number, expected?: Stats): Promise<string> {
  try {
    const flags = expected && process.platform !== 'win32' ? constants.O_RDONLY | constants.O_NOFOLLOW : 'r';
    const handle = await open(file, flags);
    try {
      const limit = Math.min(maxFileBytes, remaining);
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw invalid();
      if (expected && (expected.dev !== info.dev || expected.ino !== info.ino)) throw invalid();
      const data = await readFileWindow(handle, 0, limit + 1);
      if (data.length > limit) throw invalid();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      if (text.includes('\0')) throw invalid();
      return text;
    } finally {
      await handle.close();
    }
  } catch {
    throw invalid();
  }
}

function invalid() {
  return new RuntimeError('INVALID_CONFIG', 'Invalid Mode or Skill configuration');
}
