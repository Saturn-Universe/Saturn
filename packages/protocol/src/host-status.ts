import {
  contextExtensionRefPattern,
  isEventPosition,
  normalizeProviderProtocol,
  providerProtocolInputs,
} from '@saturn-universe/core';
import type {
  HostSandboxStatus,
  ModelPricing,
  ModeSummary,
  ModeWebWorkspace,
  PermissionMode,
  ProviderProtocol,
} from '@saturn-universe/core';
import { z } from 'zod';
import type { DiscoveredSkillSummary } from './skills.js';
import { modelDisplaySchema, modelPricingSchema } from './wire-shapes.js';
import type { Assert, Equal, ModelDisplay, Wire } from './wire-shapes.js';

export const pluginCommandSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  description: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  scope: z.enum(['workspace', 'mode']),
  mode: z.string().min(1).max(128),
  plugin: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
});
export type PluginCommandSummary = z.infer<typeof pluginCommandSchema>;

interface HostModelDisplay extends Partial<ModelDisplay> {
  readonly images?: boolean;
  readonly reasoningModel?: boolean;
  readonly reasoningEfforts?: readonly string[];
  readonly contextWindow?: number;
}

const metadataSource = z.enum(['override', 'gateway', 'models.dev', 'builtin', 'default']);
const metadataSources = z.object({
  contextWindow: metadataSource,
  maxOutputTokens: metadataSource,
  reasoningModel: metadataSource,
  reasoningEfforts: metadataSource,
  images: metadataSource,
});
const poolStatus = z.object({
  active: z.number(),
  total: z.number(),
  failovers: z.number(),
  members: z.array(
    z.object({
      member: z.number(),
      available: z.boolean().optional(),
      cooldownUntil: z.number().optional(),
      requests: z.number(),
      tokens: z.number(),
      inFlight: z.number(),
    }),
  ),
});
export interface HostProfileSummary extends HostModelDisplay {
  readonly maxOutputTokens?: number;
  readonly thinkingBudget?: number;
  readonly requestedEffort?: string;
  readonly metadataSources?: z.infer<typeof metadataSources>;
  readonly pool?: z.infer<typeof poolStatus>;
  readonly name: string;
  readonly defaultReasoningEffort?: string | null;
  readonly providerId?: string;
  readonly protocol?: ProviderProtocol;
  readonly pricingSource?: 'builtin';
  readonly pricing?: ModelPricing;
  readonly baseURL?: string;
  readonly ready?: boolean;
}

export interface HostMcpServerSummary {
  readonly id: string;
  readonly scope?: 'user' | 'project' | 'workspace' | 'explicit';
  readonly transport?: 'stdio' | 'http';
  readonly discovery: 'ready' | 'unavailable' | 'auth_required' | 'trust_required' | 'pending_trust';
  readonly toolCount: number;
  readonly error?: string;
}

export interface HostStatusFields extends HostModelDisplay {
  readonly providerReload?: { readonly state: 'applied' | 'failed'; readonly generation: number };
  readonly epoch: number;
  readonly cursor: string;
  readonly configSource?: string;
  readonly idleTimeoutMs?: number;
  readonly lastActivityAt?: string;
  readonly idleBlocker?: 'terminal' | 'client' | 'work' | 'approval' | 'recoverable' | 'closing';
  readonly idleWal?: { readonly busy: number; readonly log: number; readonly checkpointed: number };
  readonly exitPolicy?: 'if_idle' | 'shutdown';
  readonly launch?: {
    readonly configPathKey?: string;
    readonly allowUnsafeSandboxFallback: boolean;
  };
  readonly workspaceTools?: boolean;
  readonly defaultProfile?: string;
  readonly selectedProfile?: string;
  readonly taskProfiles?: Readonly<Record<string, string>>;
  readonly profiles?: readonly HostProfileSummary[];
  readonly activeMode: ModeSummary;
  readonly availableModes: readonly ModeSummary[];
  readonly pluginCommands?: readonly PluginCommandSummary[];
  readonly sandbox?: HostSandboxStatus;
  readonly boardUrl?: string;
  readonly boardPending?: boolean;
  readonly modes?: readonly string[];
  readonly skills?: readonly string[];
  readonly discoveredSkills?: readonly DiscoveredSkillSummary[];
  readonly mcpServers?: readonly HostMcpServerSummary[];
  readonly teamPresets?: readonly string[];
  readonly runDefaults?: {
    readonly permissionMode?: PermissionMode;
    readonly reasoningEffort?: string;
    readonly workerReasoningEffort?: string;
    readonly modeRef?: string;
  };
}

export type HostStatusSnapshot = HostStatusFields & Readonly<Record<string, unknown>>;

const strings = z.array(z.string());
const modelDisplay = {
  ...modelDisplaySchema.partial({ modelId: true }).shape,
  images: z.boolean().optional(),
  reasoningModel: z.boolean().optional(),
  reasoningEfforts: strings.optional(),
  contextWindow: z.number().optional(),
};
const viewId = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const components = z.enum(['conversation', 'activity', 'overview']);
export const modeWebWorkspaceSchema = z.strictObject({
  version: z.literal(1),
  views: z
    .array(
      z.strictObject({
        id: viewId,
        label: z
          .string()
          .max(64)
          .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
          .trim()
          .min(1),
        component: viewId,
      }),
    )
    .min(1)
    .max(12)
    .refine((views) => new Set(views.map((view) => view.id)).size === views.length),
  settings: z.strictObject({ defaultView: viewId.optional(), compact: z.boolean().optional() }).optional(),
});

// A newer Mode may use components this Host cannot render. Keep only known
// components and never send a default pointing at an unavailable view.
export function parseModeWebWorkspace(value: unknown): ModeWebWorkspace | undefined {
  const result = modeWebWorkspaceSchema.safeParse(value);
  if (!result.success) return undefined;
  const views = result.data.views.flatMap(({ id, label, component }) => {
    const known = components.safeParse(component);
    return known.success ? [{ id, label, component: known.data }] : [];
  });
  if (!views.length) return undefined;
  const { defaultView, compact } = result.data.settings ?? {};
  const settings = {
    ...(defaultView && views.some((view) => view.id === defaultView) ? { defaultView } : {}),
    ...(compact !== undefined ? { compact } : {}),
  };
  return { version: 1, views, ...(Object.keys(settings).length ? { settings } : {}) };
}

export const modeSummary = z.object({
  webWorkspace: z.unknown().transform(parseModeWebWorkspace).optional(),
  remoteWrite: z.boolean().optional(),
  diffSidebar: z.boolean().optional(),
  ref: z.string().regex(contextExtensionRefPattern),
  displayName: z.string(),
  description: z.string(),
});
const hostStatus = z.object({
  epoch: z.number().int().positive(),
  cursor: z.custom<string>(isEventPosition),
  configSource: z.string().optional(),
  idleTimeoutMs: z.number().int().positive().optional(),
  lastActivityAt: z.iso.datetime().optional(),
  idleBlocker: z.enum(['terminal', 'client', 'work', 'approval', 'recoverable', 'closing']).optional(),
  idleWal: z
    .strictObject({ busy: z.number().int(), log: z.number().int(), checkpointed: z.number().int() })
    .optional(),
  exitPolicy: z.enum(['if_idle', 'shutdown']).optional(),
  launch: z
    .object({
      configPathKey: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      allowUnsafeSandboxFallback: z.boolean(),
    })
    .optional(),
  workspaceTools: z.boolean().optional(),
  defaultProfile: z.string().optional(),
  selectedProfile: z.string().optional(),
  providerReload: z
    .strictObject({ state: z.enum(['applied', 'failed']), generation: z.number().int().positive() })
    .optional(),
  taskProfiles: z.record(z.string(), z.string()).optional(),
  ...modelDisplay,
  profiles: z
    .array(
      z.object({
        name: z.string(),
        providerId: z.string().optional(),
        protocol: z.enum(providerProtocolInputs).transform(normalizeProviderProtocol).optional(),
        ...modelDisplay,
        defaultReasoningEffort: z.string().nullable().optional(),
        maxOutputTokens: z.number().optional(),
        thinkingBudget: z.number().optional(),
        requestedEffort: z.string().optional(),
        metadataSources: metadataSources.optional(),
        pool: poolStatus.optional(),
        pricingSource: z.literal('builtin').optional(),
        pricing: modelPricingSchema.optional(),
        baseURL: z.string().optional(),
        ready: z.boolean().optional(),
      }),
    )
    .optional(),
  activeMode: modeSummary,
  availableModes: z.array(modeSummary),
  pluginCommands: z.array(pluginCommandSchema).max(128).optional(),
  sandbox: z
    .object({
      backend: z.enum(['host', 'native', 'auto', 'docker', 'gvisor', 'sysbox']),
      scope: z.enum(['none', 'per_run_and_worker']),
      state: z.enum(['disabled', 'ready', 'fallback_host', 'unavailable']),
      image: z.string().optional(),
      activeContainers: z.number().int().nonnegative(),
      fallbackActive: z.boolean(),
      reason: z.string().optional(),
    })
    .optional(),
  boardUrl: z.string().optional(),
  boardPending: z.boolean().optional(),
  modes: strings.optional(),
  skills: strings.optional(),
  discoveredSkills: z
    .array(
      z.object({
        name: z.string(),
        description: z.string(),
        scope: z.enum(['builtin', 'project', 'user', 'mode', 'config']),
        source: z.string(),
        resources: strings,
        ref: z.string().optional(),
        license: z.string().optional(),
        compatibility: z.string().optional(),
        allowedTools: z.string().optional(),
        indexedBySecurityPlugin: z.boolean().optional(),
      }),
    )
    .optional(),
  mcpServers: z
    .array(
      z.object({
        id: z.string(),
        scope: z.enum(['user', 'project', 'workspace', 'explicit']).optional(),
        transport: z.enum(['stdio', 'http']).optional(),
        discovery: z.enum(['ready', 'unavailable', 'auth_required', 'trust_required', 'pending_trust']),
        toolCount: z.number().int().nonnegative(),
        error: z.string().optional(),
      }),
    )
    .optional(),
  teamPresets: strings.optional(),
  runDefaults: z
    .object({
      permissionMode: z.enum(['strict', 'default', 'full']).optional(),
      reasoningEffort: z.string().optional(),
      workerReasoningEffort: z.string().optional(),
      modeRef: z.string().optional(),
    })
    .optional(),
});

export type HostStatusSchemaMatchesFields = Assert<
  Equal<Wire<z.output<typeof hostStatus>>, Wire<HostStatusFields>>
>;

export function parseHostStatusResult(value: unknown): HostStatusSnapshot | undefined {
  const parsed = hostStatus.safeParse(value);
  if (!parsed.success) return undefined;
  const { activeMode, availableModes } = parsed.data;
  const catalog = new Map(availableModes.map((mode) => [mode.ref, mode]));
  const available = catalog.get(activeMode.ref);
  if (
    catalog.size !== availableModes.length ||
    !available ||
    available.displayName !== activeMode.displayName ||
    available.description !== activeMode.description
  )
    return undefined;
  // Retain extension fields for callers that consume the full status object.
  return { ...(value as HostStatusSnapshot), activeMode, availableModes } as HostStatusSnapshot;
}
