import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  agentExecutionRole,
  defaultTeamConcurrency,
  RuntimeError,
  type JsonValue,
  type ToolBinding,
  type ToolObservation,
  type ToolContext,
} from '@saturn-universe/core';
import { atomicWriteText, saturnHomeDir, withSqliteWriteLock } from '@saturn-universe/protocol';
import type { SqliteStore } from '@saturn-universe/storage';
import { loadConfiguredModes, loadProviderConfiguration, type ConfigSource } from './host-configuration.js';
import { parseProviderToml } from './provider-catalog.js';
import { resolveActiveMode } from './modes.js';
import { editTeamSettings, undoTeamEdit, undoSchema, type TeamSettings } from './team-config-edit.js';

export const configToolName = 'saturn_config';
export const configReadResource = 'saturn_config:read';
const actions = ['get', 'preview', 'validate', 'apply', 'rollback'] as const;
const integer = z.number().int().positive();
const inputSchema = z.strictObject({
  action: z.enum(actions),
  defaultConcurrency: integer.optional(),
  maxConcurrency: integer.optional(),
});
const undoRecord = z.strictObject({
  edits: undoSchema,
  originalHash: z.string().length(64),
  changes: z.strictObject({ default_concurrency: integer.optional(), max_concurrency: integer.optional() }),
});
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const reload =
  'Restart this workspace Host after active tasks finish. Existing Runs keep their frozen settings.';

function invalid(message: string): never {
  throw new RuntimeError('INVALID_ARGUMENTS', message);
}
function success(data: JsonValue, applied = false): ToolObservation {
  return {
    effect: applied ? 'applied' : 'none',
    outcome: { status: 'success', data, content: [{ type: 'text', text: JSON.stringify(data) }] },
  };
}

export function createSaturnConfigTool(
  store: Pick<SqliteStore, 'environmentReader' | 'toolReader'>,
  root: string,
  ref: string,
  file: string,
  source: ConfigSource | 'environment',
): ToolBinding {
  const home = saturnHomeDir();
  const fingerprint = (text: string) => hash(JSON.stringify([file, source, ref, text]));
  const receipt = (digest: string) => path.join(home, 'config-changes', digest + '.json');
  const read = async () => {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, await realpath(file)) !== '')
      invalid('Configuration must be a regular file without links.');
    const bytes = await readFile(file);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  async function prepare(input: JsonValue, target: Pick<ToolContext, 'runId' | 'agentSessionId'>) {
    const { config, membership } = await store.environmentReader.load(target.runId, target.agentSessionId);
    if (config.remoteInitiated || config.modeRef !== ref || agentExecutionRole(config, membership) !== 'main')
      throw new RuntimeError('PERMISSION_DENIED', 'Configuration requires the local main agent.');
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success)
      invalid('Only positive integer defaultConcurrency and maxConcurrency are supported.');
    const { action, defaultConcurrency, maxConcurrency } = parsed.data;
    const changes: TeamSettings = {};
    if (defaultConcurrency !== undefined) changes.default_concurrency = defaultConcurrency;
    if (maxConcurrency !== undefined) changes.max_concurrency = maxConcurrency;
    if ((action === 'get' || action === 'rollback') && Object.keys(changes).length)
      invalid('Do not pass values to get or rollback.');
    if ((action === 'apply' || action === 'preview') && !Object.keys(changes).length)
      invalid('Provide defaultConcurrency or maxConcurrency.');
    const text = await read();
    const layer = await loadProviderConfiguration(root, source === 'explicit' ? file : undefined);
    if (layer.configPath !== file || layer.configSource !== source)
      invalid('Active configuration changed. Restart the Host before editing.');
    async function settings(content: string) {
      const primaryCatalog = parseProviderToml(content);
      const { modes } = await loadConfiguredModes(process.env, { ...layer, primaryCatalog });
      const { activeMode } = resolveActiveMode({ ...primaryCatalog, ...(modes ? { modes } : {}) }, ref);
      const team = activeMode.team;
      const defaults = team?.defaultConcurrency ?? defaultTeamConcurrency;
      return {
        defaultConcurrency: defaults,
        ceiling: team?.maxConcurrency ?? defaults,
        configuredDefault: primaryCatalog.modes?.[ref]?.team?.default_concurrency ?? null,
        configuredMax: primaryCatalog.modes?.[ref]?.team?.max_concurrency ?? null,
      };
    }
    const before = await settings(text);
    const beforeHash = fingerprint(text);
    let next = text;
    let undo;
    if (action === 'rollback') {
      const record = await readFile(receipt(beforeHash), 'utf8').catch(() =>
        invalid('No matching change to undo. The file may have changed since the last edit.'),
      );
      const saved = undoRecord.parse(JSON.parse(record));
      next = undoTeamEdit(text, saved.edits);
      if (
        fingerprint(next) !== saved.originalHash ||
        editTeamSettings(next, ref, saved.changes).text !== text
      )
        invalid('Cannot verify the previous team settings.');
    } else if (Object.keys(changes).length) {
      const edited = editTeamSettings(text, ref, changes);
      next = edited.text;
      undo = { edits: edited.edits, originalHash: beforeHash, changes };
    }
    const after = next === text ? before : await settings(next);
    if (
      action !== 'rollback' &&
      changes.default_concurrency !== undefined &&
      after.ceiling < changes.default_concurrency
    )
      invalid('Requested default exceeds the effective ceiling. Check the Mode and sandbox limits.');
    const afterHash = fingerprint(next);
    const write = (action === 'apply' || action === 'rollback') && text !== next;
    const resources = write
      ? [
          action +
            ' ' +
            source +
            ' TOML · ' +
            ref +
            ' · default_concurrency ' +
            before.defaultConcurrency +
            ' → ' +
            after.defaultConcurrency +
            ' · ceiling ' +
            before.ceiling +
            ' → ' +
            after.ceiling,
          'max_concurrency ' +
            (before.configuredMax ?? 'inherited') +
            ' → ' +
            (after.configuredMax ?? 'inherited'),
          'before:' + beforeHash,
          'after:' + afterHash,
        ]
      : [configReadResource];
    return {
      text,
      next,
      undo,
      resources,
      write,
      afterHash,
      data: { action, source, mode: ref, before, after, changed: text !== next },
    };
  }
  async function plan(...args: Parameters<typeof prepare>) {
    try {
      return await prepare(...args);
    } catch (error) {
      if (error instanceof RuntimeError && ['PERMISSION_DENIED', 'INVALID_ARGUMENTS'].includes(error.code))
        throw error;
      return invalid(
        'Cannot safely validate this TOML edit. Check the Mode settings, team table syntax and concurrency limits.',
      );
    }
  }
  return {
    definition: {
      name: configToolName,
      version: '1',
      description:
        'Read or change persisted team concurrency for the active Saturn Mode. get reads disk defaults; preview or validate checks proposed values. apply and rollback require local approval. Omit unchanged fields. Never use for ordinary project files.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: actions },
          defaultConcurrency: { type: 'integer', minimum: 1 },
          maxConcurrency: { type: 'integer', minimum: 1 },
        },
        required: ['action'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'non_idempotent_write',
      supportsIdempotencyKey: false,
      supportsReconcile: true,
      concurrency: 'serial_per_run',
      timeoutMs: 15000,
      abortGraceMs: 2000,
    },
    handler: {
      async resolveResources(input, _directory, target) {
        if (!target) throw new RuntimeError('PERMISSION_DENIED', 'Missing caller identity.');
        return (await plan(input, target)).resources;
      },
      async invoke(input, ctx) {
        let replaced = false;
        try {
          const execute = async () => {
            const p = await plan(input, ctx);
            if (!isDeepStrictEqual(ctx.resources, p.resources))
              invalid('Configuration changed. Preview again before approving.');
            if (!p.write) return success({ ...p.data, applied: false });
            const call = (await store.toolReader.pending(ctx.turnId)).find(
              (c) => c.executionKey === ctx.executionKey,
            );
            if (
              call?.approval?.status !== 'approved' ||
              !isDeepStrictEqual(call.approval.request.resources, p.resources)
            )
              throw new RuntimeError('PERMISSION_DENIED', 'Local confirmation required.');
            if (p.undo) await atomicWriteText(receipt(p.afterHash), JSON.stringify(p.undo), 0o600);
            if ((await read()) !== p.text) invalid('Configuration changed before writing. Preview again.');
            ctx.signal.throwIfAborted();
            await atomicWriteText(file, p.next, 0o600);
            replaced = true;
            if ((await read()) !== p.next) throw new Error('Verification failed');
            return success({ ...p.data, applied: true, reload }, true);
          };
          if (ctx.resources?.[0] === configReadResource) return await execute();
          await mkdir(home, { recursive: true, mode: 0o700 });
          return await withSqliteWriteLock(
            path.join(home, '.config-write.lock'),
            () => new Error('Busy'),
            execute,
          );
        } catch (error) {
          const safe =
            error instanceof RuntimeError && ['PERMISSION_DENIED', 'INVALID_ARGUMENTS'].includes(error.code);
          return {
            effect: replaced ? 'unknown' : 'none',
            outcome: {
              status: 'error',
              error: {
                code: safe ? error.code : 'CONFIG_WRITE_FAILED',
                message: safe
                  ? error.message
                  : 'Unable to verify configuration update. Check the current settings before retrying.',
                retryable: false,
              },
            },
          };
        }
      },
      async reconcile(key, ctx) {
        const call = (await store.toolReader.pending(ctx.turnId)).find((c) => c.executionKey === key);
        if (!call) return;
        const approved = call.approval;
        if (approved?.status !== 'approved')
          return { kind: 'not_applied', evidenceRef: 'config:no-approval' };
        const digest = fingerprint(await read());
        const resources = approved.request.resources;
        if (resources.includes('before:' + digest))
          return { kind: 'not_applied', evidenceRef: 'config:unchanged' };
        if (resources.includes('after:' + digest))
          return {
            kind: 'completed',
            evidenceRef: 'config:verified',
            result: { toolCallId: call.call.id, ...success({ mode: ref, applied: true, reload }, true) },
          };
      },
    },
  };
}
