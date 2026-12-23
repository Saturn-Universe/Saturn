import type { ArtifactStore, RunId, ToolBinding } from '@saturn-universe/core';
import type {
  ProcessManager,
  ProcessManagerOptions,
  SpawnWorkerChildren,
  TeamMemberAction,
  TeamNotifyParentDelivery,
} from '@saturn-universe/tools';
import type { SkillRegistryService } from '../../skills-runtime.js';
import type { RequiredHostPlugin } from '../required-host-plugin.js';
import { createBuiltinAgentToolsPlugin } from './builtin-agent-tools-plugin.js';
import { createMcpToolsPlugin } from './mcp-tools-plugin.js';
import { createProcessManagerPlugin } from './process-manager-plugin.js';
import { createToolsCorePlugin } from './tools-core-plugin.js';
import type { ToolConfiguration } from './tools-core-plugin.js';
import { createWorkspaceToolsPlugin } from './workspace-tools-plugin.js';

export interface HostToolOptions {
  config: ToolConfiguration;
  trustedConfig: boolean;
  hash: (value: unknown) => string;
  resultReader?: ToolBinding;
  inspectTool?: ToolBinding;
  configTool?: ToolBinding;
  artifactStore?: Pick<ArtifactStore, 'put'>;
  processManager?: Omit<ProcessManagerOptions, 'directory'>;
  sharedProcessManager?: ProcessManager;
  previousDataReview?: (runId: RunId) => Promise<boolean>;
  suppressedGuidanceRoles?: ReadonlySet<'main' | 'worker'>;
  skillService?: SkillRegistryService;
  steerMember?: TeamMemberAction;
  stopMember?: TeamMemberAction;
  notifyParent?: (delivery: TeamNotifyParentDelivery) => Promise<void>;
  spawnWorkerChildren?: SpawnWorkerChildren;
  requiresWorkspace?: (modeRef: string) => boolean | undefined;
  resolveWorkerModeRef?: (selector: string) => string | undefined;
}

export function createToolPlugins(
  root: string,
  options: HostToolOptions,
  startupDependencies: string[] = [],
  withContext = false,
): RequiredHostPlugin[] {
  const {
    config,
    trustedConfig,
    hash,
    resultReader,
    artifactStore,
    processManager,
    sharedProcessManager,
    previousDataReview,
    suppressedGuidanceRoles,
    skillService,
    notifyParent,
    spawnWorkerChildren,
    steerMember,
    stopMember,
    resolveWorkerModeRef,
  } = options;
  const effectiveWorkspaceTools = Boolean(config.workspaceTools);
  const effectiveProcessManager = config.processManager ?? effectiveWorkspaceTools;
  const effectiveBuiltinAgentTools = config.builtinAgentTools !== false;
  const guidanceOwner = (plugin: RequiredHostPlugin, dependencies: string[] = []): RequiredHostPlugin =>
    withContext
      ? { ...plugin, inject: [...(plugin.inject ?? []), 'saturnContext', ...dependencies] }
      : plugin;
  return [
    { ...createToolsCorePlugin(config, trustedConfig, hash), inject: startupDependencies },
    ...(effectiveProcessManager
      ? [
          guidanceOwner({
            ...createProcessManagerPlugin(root, processManager ?? {}, sharedProcessManager),
            inject: [...startupDependencies, 'saturnTools'],
          }),
        ]
      : []),
    ...(effectiveWorkspaceTools
      ? [
          guidanceOwner(
            createWorkspaceToolsPlugin(root, {
              withProcessManager: effectiveProcessManager,
              ...(artifactStore ? { artifactStore } : {}),
            }),
            ['saturnEnvProbe'],
          ),
        ]
      : []),
    ...(effectiveBuiltinAgentTools
      ? [
          guidanceOwner(
            createBuiltinAgentToolsPlugin(
              root,
              config.counter,
              resultReader,
              previousDataReview,
              suppressedGuidanceRoles,
              skillService,
              notifyParent,
              steerMember,
              stopMember,
              resolveWorkerModeRef,
              spawnWorkerChildren,
              options.inspectTool,
              options.configTool,
              options.requiresWorkspace,
            ),
          ),
        ]
      : []),
    ...(Object.keys(config.mcpServers ?? {}).length
      ? [createMcpToolsPlugin(root, config, trustedConfig, artifactStore)]
      : []),
  ];
}
