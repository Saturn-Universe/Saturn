import type { Context } from '@deepseek-ai/cordis';
import {
  RuntimeError,
  rewriteModelRequest,
  snapshotToolPermissionRequest,
  tightenToolPermission,
} from '@saturn-universe/core';
import type { HookBinding, HookRegistry, RuntimeHooks } from '@saturn-universe/core';
import {
  contributionScopeKey,
  globalScope,
  mainTarget,
  matchesScope,
  ScopedVersions,
  validateContributionScope,
} from './scoped-layers.js';
import type { ContributionScope, ContributionTarget } from './scoped-layers.js';
import { registerPluginContribution, trackPluginWork } from './plugin-contributions.js';

interface RuntimeHookService extends HookRegistry {
  register(
    binding: HookBinding,
    hooks: RuntimeHooks,
    options?: {
      readonly active?: boolean;
      readonly scope?: ContributionScope;
    },
  ): () => void;
  list(target?: ContributionTarget): readonly HookBinding[];
  agentSessionIds(): ReturnType<ScopedVersions<RuntimeHooks>['agentSessionIds']>;
  forBindings(bindings: readonly HookBinding[], target?: ContributionTarget): RuntimeHooks;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnHooks: RuntimeHookService;
  }
}

export const runtimeHooksPlugin = {
  name: 'runtime-hooks',
  apply(ctx: Context) {
    const entries = new ScopedVersions<RuntimeHooks>('Hook', 'DUPLICATE_HOOK_BINDING');
    let disposed = false;
    ctx.effect(() => () => {
      disposed = true;
      entries.clear();
    });
    const service: RuntimeHookService = {
      register({ id, version }, hooks, { active = true, scope = globalScope } = {}) {
        if (disposed) throw new RuntimeError('HOST_DISPOSED', 'Runtime hooks are disposed');
        if (!id.trim() || !version.trim())
          throw new RuntimeError('INVALID_HOOK_BINDING', 'Hooks require an id and version');
        const { beforeModelRequest, evaluateToolPermission, formatToolResult } = hooks;
        if (!beforeModelRequest && !evaluateToolPermission && !formatToolResult)
          throw new RuntimeError('INVALID_HOOK_BINDING', 'Register at least one Runtime hook');
        const validated = validateContributionScope(scope);
        const scopeKey = contributionScopeKey(validated);
        const binding = { id, version, ...(scopeKey === undefined ? {} : { scopeKey }) };
        return registerPluginContribution({ kind: 'hook', ...binding }, () => {
          const registration = entries.register(
            binding,
            Object.freeze({
              ...(beforeModelRequest && { beforeModelRequest: trackPluginWork(beforeModelRequest) }),
              ...(evaluateToolPermission && {
                evaluateToolPermission: trackPluginWork(evaluateToolPermission),
              }),
              ...(formatToolResult && { formatToolResult: trackPluginWork(formatToolResult) }),
            }),
            validated,
            active,
          );
          return {
            deactivate: registration,
            activate: () => {
              if (active) registration.activate();
            },
            release: () => entries.release(binding),
          };
        });
      },
      list(target = mainTarget) {
        return entries
          .list(target)
          .map((binding) => ({ ...binding }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      },
      agentSessionIds: () => entries.agentSessionIds(),
      resolve(binding) {
        return entries.resolve(binding).value;
      },
      release(binding) {
        return entries.release(binding);
      },
      forBindings(bindings, target = mainTarget) {
        const hooks = bindings
          .map((binding) => entries.resolve(binding))
          .filter(({ scope }) => matchesScope(scope, target))
          .map(({ value }) => value);
        const rewrites = hooks.flatMap((hook) => (hook.beforeModelRequest ? [hook.beforeModelRequest] : []));
        const permissions = hooks.flatMap((hook) =>
          hook.evaluateToolPermission ? [hook.evaluateToolPermission] : [],
        );
        const formats = hooks.flatMap((hook) => (hook.formatToolResult ? [hook.formatToolResult] : []));
        return {
          ...(rewrites.length && {
            async beforeModelRequest(request) {
              let current = request;
              for (const rewrite of rewrites) current = await rewriteModelRequest(current, rewrite);
              if (current !== request) return { metadata: current.responsesOptions.metadata! };
            },
          }),
          ...(permissions.length && {
            async evaluateToolPermission(request, permission) {
              // Await each bound contribution. Cordis bail would stop at the first Promise.
              for (const evaluate of permissions) {
                const proposed = await evaluate(
                  snapshotToolPermissionRequest(request),
                  structuredClone(permission),
                );
                permission = tightenToolPermission(permission, proposed);
              }
              return permission;
            },
          }),
          ...(formats.length && {
            async formatToolResult(result, text, context) {
              let replacement: string | undefined;
              for (const format of formats) {
                const proposed = await format(
                  structuredClone(result),
                  replacement ?? text,
                  context ? { ...context } : undefined,
                );
                if (proposed === undefined) continue;
                if (typeof proposed !== 'string')
                  throw new RuntimeError(
                    'INVALID_TOOL_RESULT_FORMAT',
                    'Tool result formatter must return text',
                  );
                replacement = proposed;
              }
              return replacement;
            },
          }),
        };
      },
    };
    ctx.provide('saturnHooks', service);
  },
};
