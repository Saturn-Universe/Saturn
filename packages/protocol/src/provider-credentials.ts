import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import {
  NO_PROVIDER_CREDENTIAL,
  normalizeProviderBaseUrl,
  normalizeProviderProtocol,
  providerIdPattern,
  providerPresetCredentialKeys,
  providerPresets,
  providerProtocolInputs,
  RuntimeError,
} from '@saturn-universe/core';
import os from 'node:os';
import path from 'node:path';

export {
  isLoopbackProviderEndpoint,
  NO_PROVIDER_CREDENTIAL,
  providerPresetCredentialKeys,
} from '@saturn-universe/core';

export function saturnHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.SATURN_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.saturn');
}

export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), 'config.toml');
}

export function userCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), 'credentials.toml');
}

export function userEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), '.env');
}

export function userAuthCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), 'credentials.env');
}

export function userWebSearchEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), 'web-search.env');
}

export function workspaceConfigPath(root: string): string {
  return path.join(root, '.saturn', 'config.toml');
}

export function workspaceEnvPath(root: string): string {
  return path.join(root, '.env');
}

const envKeyNameSource = '[A-Za-z_][A-Za-z0-9_]*';
const envKeyPattern = new RegExp(`^${envKeyNameSource}$`);
export const providerIdSchema = z.string().max(197).regex(providerIdPattern);
export const providerBaseUrlSchema = z.string().transform((value, ctx) => {
  const url = normalizeProviderBaseUrl(value);
  if (url !== undefined) return url;
  ctx.addIssue({ code: 'custom', message: 'Invalid endpoint' });
  return z.NEVER;
});
export const providerModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const providerModelRouteSchema = z.object({
  protocol: z.enum(providerProtocolInputs).transform(normalizeProviderProtocol).optional(),
  base_url: providerBaseUrlSchema.optional(),
});
const credentialRefPattern = new RegExp(`^env:${envKeyNameSource}$`);
export const credentialRefSchema = z
  .string()
  .refine((value) => value === NO_PROVIDER_CREDENTIAL || credentialRefPattern.test(value));
const knownProviderEnvKeys = new Set(providerPresets.flatMap(providerPresetCredentialKeys));
const credentialsSchema = z.strictObject({
  version: z.literal(1),
  credentials: z.record(z.string().regex(envKeyPattern), z.string()),
});

export interface ResolvedCredentialMap {
  readonly values: ReadonlyMap<string, string>;
  readonly secrets: readonly string[];
  readonly sources: readonly string[];
}

export function parseDotenvText(text: string): ReadonlyMap<string, string> {
  if (text.includes('\0')) {
    throw new RuntimeError('INVALID_CONFIG', 'Provider .env file is invalid');
  }
  const normalized = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const entries = new Map<string, string>();
  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trimStart() : trimmed;
    const eq = line.indexOf('=');
    if (eq <= 0) {
      throw new RuntimeError('INVALID_CONFIG', 'Provider .env file is invalid');
    }
    const key = line.slice(0, eq).trim();
    if (!envKeyPattern.test(key)) {
      throw new RuntimeError('INVALID_CONFIG', 'Provider .env file is invalid');
    }
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0]!;
      if (value.length < 2 || !value.endsWith(quote)) {
        throw new RuntimeError('INVALID_CONFIG', 'Provider .env file is invalid');
      }
      value = value.slice(1, -1);
    }
    entries.set(key, value);
  }
  return entries;
}

async function readDotenvLayer(
  filePath: string,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string> | undefined> {
  let text: string;
  try {
    text = await readFile(filePath, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new RuntimeError('INVALID_CONFIG', 'Provider .env file could not be loaded');
  }
  return parseDotenvText(text);
}

async function readCredentialsToml(
  filePath: string,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string> | undefined> {
  let text: string;
  try {
    text = await readFile(filePath, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new RuntimeError('INVALID_CONFIG', 'User credentials file could not be loaded');
  }
  try {
    const { parse } = await import('smol-toml');
    signal?.throwIfAborted();
    const parsed = credentialsSchema.parse(parse(text));
    return new Map(Object.entries(parsed.credentials));
  } catch {
    signal?.throwIfAborted();
    throw new RuntimeError('INVALID_CONFIG', 'User credentials file is invalid');
  }
}

export async function resolveCredentialMap(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  protectedKeys?: ReadonlySet<string>,
): Promise<ResolvedCredentialMap> {
  const values = new Map<string, string>();
  const secrets = new Set<string>();
  const sources: string[] = [];
  const fileKeys = new Set<string>();

  const applyLayer = (filePath: string, entries: ReadonlyMap<string, string> | undefined) => {
    if (!entries) return;
    sources.push(filePath);
    for (const [key, value] of entries) {
      fileKeys.add(key);
      values.set(key, value);
      if (value.trim()) secrets.add(value);
    }
  };

  const userEnv = userEnvPath(env);
  applyLayer(userEnv, await readDotenvLayer(userEnv, signal));

  const userCredentials = userCredentialsPath(env);
  applyLayer(userCredentials, await readCredentialsToml(userCredentials, signal));

  const authCredentials = userAuthCredentialsPath(env);
  applyLayer(authCredentials, await readDotenvLayer(authCredentials, signal));

  const webSearchEnv = userWebSearchEnvPath(env);
  applyLayer(webSearchEnv, await readDotenvLayer(webSearchEnv, signal));

  const workspaceEnv = workspaceEnvPath(root);
  const workspaceValues = await readDotenvLayer(workspaceEnv, signal);
  applyLayer(
    workspaceEnv,
    protectedKeys?.size && workspaceValues
      ? new Map([...workspaceValues].filter(([key]) => !protectedKeys.has(key)))
      : workspaceValues,
  );

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    values.set(key, value);
    if (
      (fileKeys.has(key) ||
        knownProviderEnvKeys.has(key) ||
        /^SATURN_PROVIDER_(?:[A-Z0-9_]+_)?API_KEY$/.test(key)) &&
      value.trim()
    ) {
      secrets.add(value);
    }
  }

  return {
    values,
    secrets: [...secrets],
    sources,
  };
}
