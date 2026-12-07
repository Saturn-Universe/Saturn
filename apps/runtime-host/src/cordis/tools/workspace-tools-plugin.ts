import type { Context } from '@deepseek-ai/cordis';
import { isCompactToolSet, type ArtifactStore, type ToolRegistrationOptions } from '@saturn-universe/core';
import { createWorkspaceTools } from '@saturn-universe/tools';
import { registerToolGuidance } from './tool-guidance.js';
import { sharedToolPriority, synchronousProcessTools } from './tools-core-plugin.js';

// The historical shared prefix puts legacy process tools before the modern workspace block.
const sharedPriorities = new Map(
  [
    'search_files',
    'write_file',
    'run_process',
    'run_readonly_command',
    'list_dir',
    'start_process',
    'read_process',
    'write_process',
    'stop_process',
    'shell',
  ].map((name, index) => [name, sharedToolPriority.workspace + index]),
);
sharedPriorities.set('glob', sharedToolPriority.discovery);
sharedPriorities.set('grep', sharedToolPriority.discovery + 1);
sharedPriorities.set('view_image', sharedToolPriority.discovery + 2);
const teamOrder = (name: string): NonNullable<ToolRegistrationOptions['order']> => ({
  tier: 'team-variant',
  priority: name === 'read_file' ? 0 : 1,
});

function workspaceGuidance(
  visible: ReadonlySet<string>,
  platform: NodeJS.Platform,
  streamlined: boolean,
  compact: boolean,
): string {
  if (compact) {
    const lines = [
      visible.has('read_file') && 'Use read_file for a known path or its immediate directory contents.',
      visible.has('glob') && 'Use glob to find paths by pattern.',
      visible.has('grep') && 'Use grep to find text in files.',
      visible.has('edit_file') && 'Use edit_file for a focused change to a file you have read.',
      visible.has('write_file') && 'Use write_file to create a file.',
      visible.has('apply_patch') && 'Use apply_patch for file changes in this Mode.',
      visible.has('shell') &&
        'Use shell to run commands. If it returns a running process_id, continue with read_process.',
    ];
    return lines.filter(Boolean).join(' ');
  }
  const files = [
    'list_dir',
    'glob',
    'read_file',
    'view_image',
    'grep',
    'search_files',
    'write_file',
    'edit_file',
    'apply_patch',
  ].filter((tool) => visible.has(tool));
  const readonly = visible.has('run_readonly_command');
  if (!files.length && !readonly) return '';
  const lines: string[] = [];
  if (files.length)
    lines.push(
      `Workspace files: Prefer structured tools (${files.join(', ')}) for the file operations they support.`,
    );
  if (readonly)
    lines.push(
      'Use run_readonly_command only for allowlisted commands listed as available in the environment context. Skip commands listed as missing.',
    );
  if (visible.has('shell'))
    lines.push(
      streamlined && visible.has('read_process') && visible.has('stop_process')
        ? 'Use shell for command strings, including pipelines. If it returns a running process_id, continue with read_process. If output spills to a file, use read_file with the reported path.'
        : 'Use shell for short command strings, including pipelines. If output spills to a file, use read_file with the reported path.',
    );
  if (platform === 'win32' && (readonly || visible.has('run_process') || visible.has('start_process')))
    lines.push(
      'On Windows, use native .exe executables. Never invoke Linux ELF binaries or /usr/bin/* paths directly.',
    );
  return lines.join('\n');
}

const processToolNames = new Set([
  'run_process',
  'run_readonly_command',
  'start_process',
  'read_process',
  'write_process',
  'stop_process',
  'shell',
]);

export function createWorkspaceToolsPlugin(
  root: string,
  {
    withProcessManager = true,
    artifactStore,
  }: { readonly withProcessManager?: boolean; readonly artifactStore?: Pick<ArtifactStore, 'put'> } = {},
) {
  return {
    name: 'workspace-tools',
    inject: withProcessManager ? ['saturnTools', 'saturnProcessManager'] : ['saturnTools'],
    async apply(ctx: Context, startupSignal: AbortSignal) {
      const tools = ctx.saturnTools;
      const sandbox = ctx.get('saturnSandbox') as Context['saturnSandbox'];
      const options = {
        ...(withProcessManager ? { processManager: ctx.saturnProcessManager! } : {}),
        ...(sandbox ? { executionBackend: sandbox.executionBackend } : {}),
        phase1: false,
      };
      const allowTool = ({ definition: { name } }: { readonly definition: { readonly name: string } }) =>
        withProcessManager || !processToolNames.has(name);
      const bindings = createWorkspaceTools(root, false, options).filter(allowTool);
      const reconcilableWrite = bindings.find(({ definition }) => definition.name === 'write_process');
      const workspace = bindings.map((binding) => {
        if (binding !== reconcilableWrite) return binding;
        const { definition, handler } = binding;
        const { reconcile: _reconcile, ...legacyHandler } = handler;
        return {
          definition: { ...definition, version: '1', supportsReconcile: false },
          handler: legacyHandler,
        };
      });
      const legacyProcesses = withProcessManager
        ? createWorkspaceTools(root, false, {
            ...options,
            legacyProcessTools: true,
          }).filter(({ definition }) => synchronousProcessTools.has(definition.name))
        : [];
      const teamFiles = createWorkspaceTools(root, true, options).filter(allowTool);
      const patchTools = createWorkspaceTools(root, false, { ...options, patchTools: true }).filter(
        ({ definition }) => ['apply_patch', 'edit_file'].includes(definition.name),
      );
      const patchTeamFiles = createWorkspaceTools(root, true, { ...options, patchTools: true }).filter(
        allowTool,
      );
      const expandedProcesses = withProcessManager
        ? createWorkspaceTools(root, false, {
            ...options,
            expandedProcessArgs: true,
          }).filter(
            ({ definition: { name } }) => synchronousProcessTools.has(name) || name === 'start_process',
          )
        : [];
      const phaseOneOptions = { ...options, phase1: true };
      const phaseOne = createWorkspaceTools(root, false, phaseOneOptions).filter(
        (entry) =>
          allowTool(entry) &&
          (entry.definition.name === 'shell' ||
            entry.definition.name === 'read_file' ||
            entry.definition.name === 'start_process' ||
            synchronousProcessTools.has(entry.definition.name)),
      );
      const phaseOneTeamRead = createWorkspaceTools(root, true, phaseOneOptions).find(
        ({ definition }) => definition.name === 'read_file',
      )!;
      const phaseTwo = createWorkspaceTools(root, false, { ...options, phase2: true }).filter(
        ({ definition: { name } }) =>
          ['read_file', 'edit_file', 'write_file', 'glob', 'grep', 'read_process'].includes(name),
      );
      const streamlined = createWorkspaceTools(root, false, {
        ...options,
        ...(artifactStore ? { artifactStore } : {}),
        streamlined: true,
        legacyShell: !withProcessManager,
      }).filter(
        (entry) =>
          allowTool(entry) &&
          ['shell', 'run_readonly_command', 'start_process', 'read_process', 'grep', 'view_image'].includes(
            entry.definition.name,
          ),
      );
      const legacyShell = withProcessManager
        ? createWorkspaceTools(root, false, { ...options, streamlined: true, legacyShell: true }).find(
            ({ definition }) => definition.name === 'shell',
          )
        : undefined;
      const compactFiles = createWorkspaceTools(root, false, { ...options, compactFiles: true }).filter(
        (binding) =>
          allowTool(binding) &&
          ['read_file', 'write_file', 'start_process'].includes(binding.definition.name),
      );
      const sets = await tools.setWorkspaceDefinitions({
        workspace: workspace.map(({ definition }) => definition),
        ...(reconcilableWrite ? { reconcilableWrite: reconcilableWrite.definition } : {}),
        legacyProcesses: legacyProcesses.map(({ definition }) => definition),
        phaseOne: phaseOne.map(({ definition }) => definition),
        phaseOneTeamRead: phaseOneTeamRead.definition,
        phaseTwo: phaseTwo.map(({ definition }) => definition),
        streamlined: streamlined.map(({ definition }) => definition),
        patchTools: patchTools.map(({ definition }) => definition),
        teamFiles: teamFiles.map(({ definition }) => definition),
        patchTeamFiles: patchTeamFiles.map(({ definition }) => definition),
      });
      startupSignal.throwIfAborted();

      if (legacyShell)
        ctx.effect(() =>
          tools.registry.register(legacyShell.definition, legacyShell.handler, [], {
            order: { tier: 'shared', priority: sharedPriorities.get('shell')! },
          }),
        );

      for (const { definition, handler } of [
        ...teamFiles,
        phaseOneTeamRead,
        ...patchTeamFiles.filter(({ definition }) => definition.name === 'edit_file'),
      ])
        ctx.effect(() =>
          tools.registry.register(definition, handler, [], { order: teamOrder(definition.name) }),
        );

      for (const { definition, handler } of patchTools) {
        const order =
          definition.name === 'apply_patch'
            ? ({ tier: 'shared', priority: sharedToolPriority.applyPatch } as const)
            : teamOrder(definition.name);
        const versions = definition.name === 'edit_file' ? sets.patchEditVersions : sets.patchVersions;
        ctx.effect(() => tools.registry.register(definition, handler, versions, { order }));
      }
      for (const { definition, handler } of legacyProcesses) {
        const priority = sharedToolPriority.legacyProcess + (definition.name === 'run_process' ? 0 : 1);
        ctx.effect(() =>
          tools.registry.register(definition, handler, sets.legacyProcessVersions, {
            order: { tier: 'shared', priority },
          }),
        );
      }
      for (const { definition, handler } of workspace) {
        const priority = sharedPriorities.get(definition.name);
        const order =
          priority === undefined ? teamOrder(definition.name) : ({ tier: 'shared', priority } as const);
        ctx.effect(() =>
          tools.registry.register(definition, handler, sets.workspaceVersions(definition.name), { order }),
        );
      }
      if (reconcilableWrite)
        ctx.effect(() =>
          tools.registry.register(reconcilableWrite.definition, reconcilableWrite.handler, [], {
            order: { tier: 'shared', priority: sharedPriorities.get('write_process')! },
          }),
        );
      for (const [bindings, versionsFor] of [
        [expandedProcesses, () => sets.expandedProcessVersions],
        [phaseOne, sets.phaseOneVersions],
        [phaseTwo, sets.phaseTwoVersions],
        [streamlined, sets.streamlinedVersions],
        [compactFiles, () => sets.compactVersions],
      ] as const) {
        for (const { definition, handler } of bindings) {
          const priority = sharedPriorities.get(definition.name);
          const order =
            priority === undefined ? teamOrder(definition.name) : ({ tier: 'shared', priority } as const);
          ctx.effect(() =>
            tools.registry.register(definition, handler, versionsFor(definition.name), { order }),
          );
        }
      }
      const environment = ctx.get('saturnEnvProbe') as Context['saturnEnvProbe'] | undefined;
      const platform = environment?.staticEnvInfo.platform ?? process.platform;
      registerToolGuidance(ctx, 'workspace-tool-guidance', -10, (visible, config) =>
        workspaceGuidance(
          visible,
          platform,
          tools.isStreamlinedVersion(config.toolSetVersion),
          isCompactToolSet(config.toolSetVersion),
        ),
      );
    },
  };
}
