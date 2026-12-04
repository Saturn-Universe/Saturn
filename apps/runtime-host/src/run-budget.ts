import {
  DEFAULT_SUBAGENT_MAX_MODEL_ATTEMPTS,
  DEFAULT_SUBAGENT_WALL_TIME_MS,
  isLimited,
} from '@saturn-universe/core';
import type {
  ModeLimitsConfig,
  RuntimeLimits,
  RuntimeTimingLimits,
  WorkerExecutionConfig,
} from '@saturn-universe/core';
import { maxPluginTimeoutMs, maxShellTimeoutMs } from '@saturn-universe/tools';
import { z } from 'zod';

export const hardLimits: Required<RuntimeLimits> = {
  maxModelAttempts: 10000,
  maxToolCalls: 10000,
  maxSteps: 20000,
  maxTotalTokens: 10000000,
  maxTurns: 10000,
  subagentMaxModelAttempts: 10000,
  wallTimeMs: 86400000,
  subagentWallTimeMs: 86400000,
  modelTimeoutMs: 600000,
  streamIdleTimeoutMs: 600000,
  requestTotalTimeoutMs: 600000,
  toolTimeoutMs: maxPluginTimeoutMs,
  shellTimeoutMs: maxShellTimeoutMs,
  maxParallelTools: 64,
};

const budgetFields = {
  maxModelAttempts: 'max_model_attempts',
  maxToolCalls: 'max_tool_calls',
  maxSteps: 'max_steps',
  maxTotalTokens: 'max_total_tokens',
  maxTurns: 'max_turns',
  subagentMaxModelAttempts: 'subagent_max_model_attempts',
  wallTimeMs: 'wall_time_ms',
  subagentWallTimeMs: 'subagent_wall_time_ms',
} as const satisfies Record<Exclude<keyof ModeLimitsConfig, keyof RuntimeTimingLimits>, string>;

const timingFields = {
  modelTimeoutMs: 'model_timeout_ms',
  streamIdleTimeoutMs: 'stream_idle_timeout_ms',
  requestTotalTimeoutMs: 'request_total_timeout_ms',
  toolTimeoutMs: 'tool_timeout_ms',
  shellTimeoutMs: 'shell_timeout_ms',
  maxParallelTools: 'max_parallel_tools',
} as const satisfies Record<keyof RuntimeTimingLimits, string>;

type ConfiguredBudgetField = (typeof budgetFields)[keyof typeof budgetFields];
type ConfiguredTimingField = (typeof timingFields)[keyof typeof timingFields];
type ConfiguredRunBudget = Partial<Record<ConfiguredBudgetField | ConfiguredTimingField, number | undefined>>;
type ConfiguredBudgetShape = Record<ConfiguredBudgetField, z.ZodOptional<ReturnType<typeof unlimitedInt>>>;
type ConfiguredTimingShape = Record<ConfiguredTimingField, z.ZodOptional<z.ZodNumber>>;

const budgetKeys = Object.keys(budgetFields) as (keyof typeof budgetFields)[];
const timingKeys = Object.keys(timingFields) as (keyof RuntimeTimingLimits)[];

export function unlimitedInt(max?: number) {
  const integer = z.number().int().min(0).safe();
  return z
    .union([max === undefined ? integer : integer.max(max), z.literal('unlimited'), z.null()])
    .transform((value) => (value === 'unlimited' || value === null ? 0 : value));
}

const routeId = z.string().trim().min(1).max(200);
export const configuredWorkerShape = {
  provider_id: routeId.optional(),
  model_id: routeId.optional(),
  max_total_tokens: unlimitedInt(hardLimits.maxTotalTokens).optional(),
  max_turns: unlimitedInt(hardLimits.maxTurns).optional(),
};

export function readConfiguredWorker(
  raw: z.output<z.ZodObject<typeof configuredWorkerShape>> | undefined,
  base?: WorkerExecutionConfig,
): WorkerExecutionConfig | undefined {
  if (!raw) return base;
  const providerId = raw.provider_id ?? base?.providerId;
  const modelId = raw.model_id ?? base?.modelId;
  const maxTotalTokens = raw.max_total_tokens ?? base?.limits?.maxTotalTokens;
  const maxTurns = raw.max_turns ?? base?.limits?.maxTurns;
  return {
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(maxTotalTokens !== undefined || maxTurns !== undefined
      ? {
          limits: {
            ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
            ...(maxTurns !== undefined ? { maxTurns } : {}),
          },
        }
      : {}),
  };
}

export function configuredRunBudgetShape(maximums?: Required<RuntimeLimits>) {
  const unlimitedFields = Object.fromEntries(
    budgetKeys.map((field) => [budgetFields[field], unlimitedInt(maximums?.[field]).optional()]),
  ) as ConfiguredBudgetShape;
  const positive = z.number().int().positive().safe();
  const timedFields = Object.fromEntries(
    timingKeys.map((field) => [timingFields[field], positive.max(hardLimits[field]).optional()]),
  ) as ConfiguredTimingShape;
  return { ...unlimitedFields, ...timedFields };
}

export interface ModeBudgetLayers {
  readonly defaults?: ModeLimitsConfig;
  readonly overrides?: ModeLimitsConfig;
}

export function readConfiguredRunBudget(raw: ConfiguredRunBudget | undefined): ModeLimitsConfig {
  const fields = { ...budgetFields, ...timingFields };
  const budget: Partial<Record<keyof ModeLimitsConfig, number>> = {};
  for (const field of [...budgetKeys, ...timingKeys]) {
    const value = raw?.[fields[field]];
    if (value !== undefined) budget[field] = value;
  }
  return budget;
}

export function explicitTimingLimits(limits: Partial<RuntimeLimits> | undefined) {
  const entries = timingKeys.flatMap((key) => {
    const value = limits?.[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  return entries.length ? (Object.fromEntries(entries) as Partial<RuntimeTimingLimits>) : undefined;
}

export function resolveRunBudget(
  rawDefaults: ConfiguredRunBudget | undefined,
  modeBudget?: ModeBudgetLayers,
  explicitLimits?: Partial<RuntimeLimits>,
): RuntimeLimits {
  const budget = {
    ...modeBudget?.defaults,
    ...readConfiguredRunBudget(rawDefaults),
    ...modeBudget?.overrides,
    ...explicitLimits,
  };
  const { wallTimeMs, toolTimeoutMs, streamIdleTimeoutMs, requestTotalTimeoutMs } = budget;
  const shellTimeoutMs =
    budget.shellTimeoutMs ?? (toolTimeoutMs === undefined ? maxShellTimeoutMs : undefined);
  return {
    maxModelAttempts: budget.maxModelAttempts ?? 0,
    maxToolCalls: budget.maxToolCalls ?? 0,
    maxSteps: budget.maxSteps ?? 0,
    maxTotalTokens: budget.maxTotalTokens ?? 0,
    ...(budget.maxTurns !== undefined ? { maxTurns: budget.maxTurns } : {}),
    subagentMaxModelAttempts: budget.subagentMaxModelAttempts ?? DEFAULT_SUBAGENT_MAX_MODEL_ATTEMPTS,
    ...(isLimited(wallTimeMs) ? { wallTimeMs } : {}),
    subagentWallTimeMs: budget.subagentWallTimeMs ?? DEFAULT_SUBAGENT_WALL_TIME_MS,
    modelTimeoutMs: budget.modelTimeoutMs ?? 300000,
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    ...(requestTotalTimeoutMs !== undefined ? { requestTotalTimeoutMs } : {}),
    toolTimeoutMs: toolTimeoutMs ?? 30000,
    ...(shellTimeoutMs !== undefined ? { shellTimeoutMs } : {}),
    maxParallelTools: budget.maxParallelTools ?? 4,
  };
}
