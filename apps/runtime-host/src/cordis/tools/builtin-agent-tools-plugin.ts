import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { buildTeamHintPrompt } from '@saturn-universe/context';
import { hasStableCompactTools, isCompactToolSet, maxRunTeamWorkers } from '@saturn-universe/core';
import type {
  PromptSection,
  RunConfig,
  RunId,
  ToolBinding,
  ToolContext,
  ToolSpec,
} from '@saturn-universe/core';
import {
  createAskOperatorTool,
  createCounterTool,
  createDataReviewTool,
  createPlannerTool,
  createSpawnTeamTool,
  createTeamNotifyParentTool,
  createTeamSteerMemberTool,
  createTeamStopMemberTool,
  createTeamWaitTool,
  createTodoWriteTool,
  dataReviewToolSet,
  teamNotifyParentToolName,
  type SpawnWorkerChildren,
  type TeamMemberAction,
  type TeamNotifyParentDelivery,
} from '@saturn-universe/tools';
import type { ToolConfiguration } from './tools-core-plugin.js';
import { sharedToolPriority } from './tools-core-plugin.js';
import { registerToolGuidance } from './tool-guidance.js';
import { createNativeSkillTool, skillToolName, type SkillRegistryService } from '../../skills-runtime.js';

// The built-in tools provider carries this Run hint for both current and historical bindings.
export function teamHintSections(hint: RunConfig['teamHint'], tools: readonly ToolSpec[]): PromptSection[] {
  if (!hint || !tools.some(({ canonicalName }) => canonicalName === 'spawn_team')) return [];
  return [
    {
      id: 'team-hint',
      source: 'tools',
      priority: 85,
      authority: 'configured_instruction',
      required: false,
      text: buildTeamHintPrompt(hint),
    },
  ];
}

export function createBuiltinAgentToolsPlugin(
  root: string,
  settings: ToolConfiguration['counter'],
  resultReader?: ToolBinding,
  previousDataReview?: (runId: RunId) => Promise<boolean>,
  suppressedGuidanceRoles?: ReadonlySet<'main' | 'worker'>,
  skillService?: SkillRegistryService,
  notifyParent?: (delivery: TeamNotifyParentDelivery) => Promise<void>,
  steerMember?: TeamMemberAction,
  stopMember?: TeamMemberAction,
  resolveWorkerModeRef?: (selector: string) => string | undefined,
  spawnWorkerChildren?: SpawnWorkerChildren,
  inspectTool?: ToolBinding,
  configTool?: ToolBinding,
  requiresWorkspace?: (modeRef: string) => boolean | undefined,
) {
  return {
    name: 'builtin-agent-tools',
    inject: ['saturnTools'],
    async apply(ctx: Context, startupSignal: AbortSignal) {
      const tools = ctx.saturnTools;
      const counter =
        settings &&
        createCounterTool(path.join(root, '.saturn', 'counter'), {
          reconcile: settings.reconcile ?? false,
          holdAfterApply: settings.holdAfterApply ?? false,
        });
      const sets = await tools.setAgentDefinitions(counter?.definition, resultReader?.definition);
      startupSignal.throwIfAborted();

      if (counter)
        ctx.effect(() =>
          tools.registry.register(counter.definition, counter.handler, sets.counterVersions, {
            order: { tier: 'shared', priority: sharedToolPriority.counter },
          }),
        );
      if (resultReader)
        ctx.effect(() =>
          tools.registry.register(resultReader.definition, resultReader.handler, sets.readerVersions, {
            order: { tier: 'shared', priority: sharedToolPriority.resultReader },
          }),
        );
      const store = (ctx.get('saturnStorage') as Context['saturnStorage'] | undefined)?.store;
      const resolveCaller = store
        ? async (toolCtx: ToolContext) => {
            const { runId, agentSessionId } = toolCtx;
            const env = await store.environmentReader.load(runId, agentSessionId);
            const memberId = env.membership?.teamMemberId ?? 'main';
            const depth = env.config.agentDepth ?? (env.membership?.role === 'worker' ? 1 : 0);
            const [team, mainEnv] = await Promise.all([
              store.stateReader.team?.(runId),
              depth === 0 ? env : store.environmentReader.load(runId),
            ]);
            const activeDepth1Count =
              depth === 0 && env.config.teamMaxActiveDepth1 !== undefined
                ? (team?.members ?? []).filter(
                    (member) =>
                      member.parent === 'main' &&
                      !['completed', 'failed', 'interrupted', 'stopped'].includes(member.status),
                  ).length
                : 0;
            return {
              memberId,
              depth,
              maxDepth: env.config.teamMaxDepth ?? 1,
              modeRef: env.config.modeRef,
              ...(requiresWorkspace ? { requiresWorkspace } : {}),
              workSubpath: env.config.team?.members.find((member) => member.id === memberId)?.workSubpath,
              ...(env.config.teamMaxActiveDepth1 !== undefined
                ? { maxActiveDepth1: env.config.teamMaxActiveDepth1 }
                : {}),
              ...(depth === 0 ? { activeDepth1Count } : {}),
              ...(env.config.teamMaxConcurrency !== undefined
                ? { maxConcurrentWorkers: env.config.teamMaxConcurrency }
                : {}),
              historicalMemberIds: new Set(team?.tasks.map(({ memberId }) => memberId)),
              maxRunWorkers: maxRunTeamWorkers(mainEnv.config),
            };
          }
        : undefined;
      const spawnTeamV1Versions = sets.defaultVersions.filter(
        (version) => !sets.spawnTeamV2Versions.includes(version),
      );
      const tail = [
        // Existing Run bindings can still resolve v1 even when no historical set is configured.
        {
          binding: createSpawnTeamTool({ legacyLimits: true, ...(resolveCaller ? { resolveCaller } : {}) }),
          versions: spawnTeamV1Versions,
          priority: 0,
        },
        {
          binding: createSpawnTeamTool({
            legacyLimits: true,
            includeSandboxProfile: true,
            includeWorkSubpath: true,
            ...(resolveCaller ? { resolveCaller } : {}),
          }),
          versions: sets.spawnTeamV2Versions,
          priority: 0,
        },
        // Keep historical definitions resolvable for pending calls and replay.
        ...[true, false].flatMap((legacyTaskSchema) => {
          const common = {
            legacyTaskSchema,
            includeSandboxProfile: true,
            includeWorkSubpath: true,
            ...(resolveCaller ? { resolveCaller } : {}),
          };
          const variants = [createSpawnTeamTool(common)];
          if (resolveWorkerModeRef) {
            const routed = { ...common, resolveModeRef: resolveWorkerModeRef };
            if (legacyTaskSchema) variants.push(createSpawnTeamTool({ ...routed, legacyLimits: true }));
            variants.push(
              createSpawnTeamTool(routed),
              createSpawnTeamTool({ ...routed, includeWorkerExecution: true }),
            );
          }
          return variants.map((binding) => ({ binding, versions: [], priority: 0 }));
        }),
        {
          binding: createTodoWriteTool(),
          versions: [...sets.defaultVersions, dataReviewToolSet],
          priority: 1,
        },
        { binding: createPlannerTool({ legacyLimits: true }), versions: ['planner'], priority: 2 },
        { binding: createPlannerTool(), versions: [], priority: 2 },
        { binding: createDataReviewTool(previousDataReview), versions: [dataReviewToolSet], priority: 3 },
        { binding: createAskOperatorTool(), versions: [], priority: 4 },
        ...(inspectTool ? [{ binding: inspectTool, versions: [], priority: 5 }] : []),
        ...(configTool ? [{ binding: configTool, versions: [], priority: 6 }] : []),
        ...(skillService && skillService.skills.length > 0
          ? [
              {
                binding: createNativeSkillTool(
                  skillService,
                  store
                    ? async ({ runId, agentSessionId }) =>
                        (await store.environmentReader.load(runId, agentSessionId)).config.disabledSkills
                    : undefined,
                ),
                versions: sets.defaultVersions,
                priority: 4,
              },
            ]
          : []),
      ];
      for (const {
        binding: { definition, handler },
        versions,
        priority,
      } of tail)
        ctx.effect(() =>
          tools.registry.register(definition, handler, versions, { order: { tier: 'tail', priority } }),
        );

      const resolveNotifyCaller = store
        ? async (toolCtx: ToolContext) => {
            try {
              const env = await store.environmentReader.load(toolCtx.runId, toolCtx.agentSessionId);
              const memberId = env.membership?.teamMemberId ?? 'main';
              const depth = env.config.agentDepth ?? (env.membership?.role === 'worker' ? 1 : 0);
              const team = await store.stateReader.team?.(toolCtx.runId);
              const member = team?.members.find((item) => item.id === memberId);
              const parentId = member?.parent ?? (memberId !== 'main' ? 'main' : null);
              return { memberId, parentId, depth, asyncWorker: env.config.teamAsyncWorkers === true };
            } catch {
              return { memberId: 'main', parentId: null, depth: 0 };
            }
          }
        : undefined;
      const notifyParentTool = createTeamNotifyParentTool({
        ...(resolveNotifyCaller ? { resolveCaller: resolveNotifyCaller } : {}),
        ...(notifyParent ? { notifyParent } : {}),
      });
      ctx.effect(() =>
        tools.registerTool(notifyParentTool.definition, notifyParentTool.handler, sets.defaultVersions, {
          scope: { kind: 'role', roles: ['worker'] },
          order: { tier: 'tail', priority: 5 },
        }),
      );
      if (spawnWorkerChildren && resolveWorkerModeRef && resolveCaller && resolveNotifyCaller && store) {
        const asyncSpawn = [true, false].map((legacyTaskSchema) =>
          createSpawnTeamTool({
            legacyTaskSchema,
            includeSandboxProfile: true,
            includeWorkSubpath: true,
            includeWorkerExecution: true,
            resolveModeRef: resolveWorkerModeRef,
            resolveCaller,
            spawnWorkerChildren,
          }),
        );
        const asyncNotify = createTeamNotifyParentTool({
          resolveCaller: resolveNotifyCaller,
          asyncWorkers: true,
          ...(notifyParent ? { notifyParent } : {}),
        });
        const wait = createTeamWaitTool(async (context) => {
          const caller = await resolveNotifyCaller(context);
          if (!caller.asyncWorker || !caller.parentId) return [];
          const team = await store.stateReader.team?.(context.runId);
          return (team?.members ?? []).filter(({ parent }) => parent === caller.memberId).map(({ id }) => id);
        });
        for (const { definition, handler } of [...asyncSpawn, asyncNotify, wait])
          ctx.effect(() =>
            tools.registry.register(definition, handler, [], { order: { tier: 'tail', priority: 5 } }),
          );
      }

      const memberControls = [
        ...(steerMember ? [createTeamSteerMemberTool(steerMember)] : []),
        ...(stopMember ? [createTeamStopMemberTool(stopMember)] : []),
      ];
      for (const { definition, handler } of memberControls) {
        ctx.effect(() =>
          tools.registerTool(definition, handler, sets.defaultVersions, {
            scope: { kind: 'role', roles: ['main'] },
            order: { tier: 'tail', priority: 6 },
          }),
        );
      }

      registerToolGuidance(ctx, 'agent-tool-guidance', -30, (visible, config) => {
        const lines: string[] = [];
        if (visible.has('read_tool_result'))
          lines.push(
            isCompactToolSet(config.toolSetVersion) && !hasStableCompactTools(config.toolSetVersion)
              ? 'When a result reports retained output, read_tool_result becomes available for its tool_call_id.'
              : 'Truncated results: Use read_tool_result with the actual tool_call_id to retrieve missing output. Never guess what was omitted.',
          );
        if (visible.has('todo_write'))
          lines.push(
            'Task tracking: Skip todo_write for simple single-step tasks. For multi-step tasks, maintain and update concise milestones. Mark a core objective completed only when fully done, and cancelled only at the user’s request or for a tool-verified external blocker.',
          );
        if (
          visible.has(skillToolName) &&
          (!skillService || skillService.indexSkills(config.disabledSkills).length > 0)
        )
          lines.push(
            'Agent skills: Before executing a specialized task that matches an entry in <available_skills>, you MUST call `skill(action="load", skill="<name>")` once upfront (batchable with initial read-only inspection) to load full methodology, and call `skill(action="read_resource", ...)` for sibling references or scripts as needed. Do not reload an already-loaded skill in the same session.',
          );
        return lines.join('\n');
      });
      if (!suppressedGuidanceRoles?.has('main')) {
        registerToolGuidance(
          ctx,
          'team-guidance',
          -40,
          (visible, config) => {
            if (!visible.has('spawn_team')) return '';
            return [
              config.teamHint
                ? 'Team delegation: Follow the team mode hint.'
                : 'Team delegation: Default to executing single-file, single-binary, simple linear verification, or short-command tasks directly yourself—do not spawn workers for simple static checks, single debugging sessions, or short validation scripts. Use spawn_team only when the task genuinely involves two or more time-consuming, independent modules or subsystems (such as separate services, frontend/backend splits, or large multi-module codebases) that require parallel work while you are occupied.',
              'Assign non-overlapping scopes and specific deliverables. End the current Turn immediately after spawn_team succeeds. If spawn_team rejects the request, address the tool error before submitting another batch.',
              'Critically synthesize worker reports. Verify disputed findings empirically and reuse verified checks already performed.',
            ].join(' ');
          },
          { kind: 'role', roles: ['main'] },
        );
      }
      if (!suppressedGuidanceRoles?.has('worker')) {
        registerToolGuidance(
          ctx,
          'team-guidance',
          -40,
          (visible, config) =>
            [
              'Worker scope: Stay within your assignment and avoid duplicating teammates’ work. Report concise, empirically verified facts with exact paths, symbols, command observations, and follow-up leads.',
              ...(visible.has('spawn_team')
                ? [
                    config.teamAsyncWorkers
                      ? 'Sub-team delegation: Use spawn_team for independent background work. Continue your own task immediately and call team_wait only when you need a report to proceed.'
                      : 'Sub-team delegation: You may call spawn_team (parent can be omitted to default to your own member ID) to delegate leaf sub-tasks when parallel sub-work is justified. End your turn immediately after spawn_team succeeds. If spawn_team rejects the request, address the tool error before submitting another batch.',
                  ]
                : []),
              ...(visible.has(teamNotifyParentToolName)
                ? [
                    config.teamAsyncWorkers
                      ? 'Use `team_notify_parent({ message, kind? })` to send progress to your direct parent without interrupting your current turn.'
                      : 'Incremental parent updates: Use `team_notify_parent({ message, kind? })` to push milestones, quota/cooldown blocks, or cross-task clues to `main` without interrupting your current turn.',
                  ]
                : []),
            ].join(' '),
          { kind: 'role', roles: ['worker'] },
        );
      }
    },
  };
}
