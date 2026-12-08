import type { Context } from '@deepseek-ai/cordis';
import { RuntimeError } from '@saturn-universe/core';
import type { JsonValue, ToolBinding, ToolObservation } from '@saturn-universe/core';
import type { SandboxManager } from '../../sandbox-manager.js';

export const sandboxTargetUpToolName = 'sandbox_target_up';
export const sandboxTargetDownToolName = 'sandbox_target_down';
export const sandboxTargetLogsToolName = 'sandbox_target_logs';

export const sandboxTargetToolNames = new Set<string>([
  sandboxTargetUpToolName,
  sandboxTargetDownToolName,
  sandboxTargetLogsToolName,
]);

interface TargetUpArgs {
  readonly name?: string;
  readonly command: string;
  readonly port: number;
  readonly capabilities?: readonly string[];
  readonly seedFiles?: Readonly<Record<string, string>>;
  readonly readyTimeoutMs?: number;
}

interface TargetDownArgs {
  readonly name?: string;
}

interface TargetLogsArgs {
  readonly name?: string;
  readonly tailLines?: number;
}

function toTargetToolError(error: unknown): ToolObservation {
  if (error instanceof RuntimeError) {
    return {
      effect: 'none',
      outcome: {
        status: 'error',
        error: {
          code: error.code,
          message: error.message,
          retryable: false,
        },
      },
    };
  }
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: {
        code: 'SANDBOX_TARGET_FAILED',
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      },
    },
  };
}

export function createSandboxTargetToolBindings(sandbox: SandboxManager): readonly ToolBinding[] {
  const targetUp: ToolBinding = {
    definition: {
      name: sandboxTargetUpToolName,
      version: '1',
      description:
        'Start an isolated target service container on a per-run --internal Docker network (no external internet access) with a snapshot of the current /workspace, optional read-only seed files (such as /fixtures/settings.json), and allowlisted capabilities (e.g. SYS_CHROOT). Returns { targetId, name, host, port, network, status, initialLogs } so the main sandbox can connect to host:port.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 48,
            description: 'Optional target alias / hostname on the internal network (default: "target").',
          },
          command: {
            type: 'string',
            minLength: 1,
            maxLength: 4096,
            description: 'Shell command executed inside the target container /workspace.',
          },
          port: {
            type: 'integer',
            minimum: 1024,
            maximum: 65535,
            description: 'TCP port the target service listens on (1024..65535).',
          },
          capabilities: {
            type: 'array',
            maxItems: 8,
            items: { type: 'string', minLength: 1, maxLength: 64 },
            description: 'Optional allowlisted Linux capabilities for the target (e.g. ["SYS_CHROOT"]).',
          },
          seedFiles: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'Optional map of absolute container paths (for example, "/fixtures/settings.json") to read-only file contents.',
          },
          readyTimeoutMs: {
            type: 'integer',
            minimum: 500,
            maximum: 60000,
            description: 'Milliseconds to wait for container running readiness (default: 10000).',
          },
        },
        required: ['command', 'port'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'non_idempotent_write',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'serial_per_run',
      timeoutMs: 90_000,
    },
    handler: {
      async invoke(input, ctx): Promise<ToolObservation> {
        const parsed = input as unknown as TargetUpArgs;
        try {
          const result = await sandbox.startTarget({
            runId: ctx.runId,
            agentSessionId: ctx.agentSessionId,
            signal: ctx.signal,
            ...(parsed.name !== undefined ? { name: parsed.name } : {}),
            command: parsed.command,
            port: parsed.port,
            ...(parsed.capabilities !== undefined ? { capabilities: parsed.capabilities } : {}),
            ...(parsed.seedFiles !== undefined ? { seedFiles: parsed.seedFiles } : {}),
            ...(parsed.readyTimeoutMs !== undefined ? { readyTimeoutMs: parsed.readyTimeoutMs } : {}),
          });
          const data: Record<string, JsonValue> = {
            targetId: result.targetId,
            name: result.name,
            host: result.host,
            port: result.port,
            network: result.network,
            status: result.status,
            initialLogs: result.initialLogs,
          };
          return {
            effect: 'applied',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              data,
            },
          };
        } catch (error) {
          return toTargetToolError(error);
        }
      },
    },
  };

  const targetDown: ToolBinding = {
    definition: {
      name: sandboxTargetDownToolName,
      version: '1',
      description: 'Stop and remove an isolated target service container started by sandbox_target_up.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 48,
            description: 'Target name to stop (default: "target").',
          },
        },
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'non_idempotent_write',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'serial_per_run',
      timeoutMs: 30_000,
    },
    handler: {
      async invoke(input, ctx): Promise<ToolObservation> {
        const parsed = (input ?? {}) as unknown as TargetDownArgs;
        try {
          const result = await sandbox.stopTarget(ctx.runId, parsed.name, ctx.agentSessionId);
          const data: Record<string, JsonValue> = {
            targetId: result.targetId,
            name: result.name,
            status: result.status,
          };
          return {
            effect: 'applied',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              data,
            },
          };
        } catch (error) {
          return toTargetToolError(error);
        }
      },
    },
  };

  const targetLogs: ToolBinding = {
    definition: {
      name: sandboxTargetLogsToolName,
      version: '1',
      description:
        'Read recent stdout/stderr logs from a running target container started by sandbox_target_up.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 48,
            description: 'Target name to inspect (default: "target").',
          },
          tailLines: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: 'Number of trailing log lines to fetch (default: 80).',
          },
        },
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 15_000,
    },
    handler: {
      async invoke(input, ctx): Promise<ToolObservation> {
        const parsed = (input ?? {}) as unknown as TargetLogsArgs;
        try {
          const result = await sandbox.getTargetLogs(
            ctx.runId,
            parsed.name,
            parsed.tailLines,
            ctx.agentSessionId,
          );
          const data: Record<string, JsonValue> = {
            targetId: result.targetId,
            name: result.name,
            logs: result.logs,
            truncated: result.truncated,
          };
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              data,
            },
          };
        } catch (error) {
          return toTargetToolError(error);
        }
      },
    },
  };

  return [targetUp, targetDown, targetLogs];
}

export function createSandboxTargetToolsPlugin() {
  return {
    name: 'sandbox-target-tools',
    inject: ['saturnTools', 'saturnSandbox'],
    async apply(ctx: Context, startupSignal: AbortSignal) {
      const sandbox = ctx.get('saturnSandbox') as Context['saturnSandbox'];
      if (!sandbox?.isTargetServicesEnabled()) {
        return;
      }
      const versions = await ctx.saturnTools.pluginToolVersions();
      startupSignal.throwIfAborted();
      const bindings = createSandboxTargetToolBindings(sandbox);
      for (const [index, binding] of bindings.entries()) {
        ctx.effect(() =>
          ctx.saturnTools.registry.register(binding.definition, binding.handler, versions, {
            order: { tier: 'tail', priority: 5 + index },
          }),
        );
      }
    },
  };
}
