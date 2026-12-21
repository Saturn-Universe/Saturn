import type { Context } from '@deepseek-ai/cordis';
import {
  compactMcpToolSetPrefix,
  compactToolSetVersion,
  configForDerivedAgent,
  hasStableCompactTools,
  isAsyncCoordinatorConfig,
  isCompactToolSet,
  legacyCompactToolSetVersion,
  RuntimeError,
} from '@saturn-universe/core';
import type {
  AgentSessionId,
  ModelCapabilities,
  PermissionMode,
  RunConfig,
  TeamConfig,
  ToolDefinition,
  ToolHandler,
  ToolRegistrationOptions,
  ToolPermissionPolicy,
} from '@saturn-universe/core';
import type { HostMcpServerSummary } from '@saturn-universe/protocol';
import {
  Registry,
  dataReviewToolName,
  dataReviewToolSet,
  outsideWorkspacePrefix,
  plannerToolName,
  spawnTeamToolName,
  askOperatorToolName,
  teamNotifyParentToolName,
  teamWaitToolName,
  isTeamMemberControlTool,
  todoWriteToolName,
} from '@saturn-universe/tools';
import type { ProviderCatalog } from '../../provider-catalog.js';
import { resolveWorkerReasoning } from '../../provider-catalog.js';
import type { PluginToolGrants } from '../../plugin-tool-grants.js';
import { skillToolName } from '../../skills-runtime.js';
import { inspectToolName } from '../../saturn-inspect.js';
import { configReadResource, configToolName } from '../../saturn-config.js';
import {
  contributionScopeKey,
  globalScope,
  matchesScope,
  primaryRole,
  ScopedLayers,
  validateContributionScope,
} from '../scoped-layers.js';
import type { ContributionScope, ContributionTarget } from '../scoped-layers.js';
import {
  contributionIdentity,
  registerPluginContribution,
  trackPluginTool,
} from '../plugin-contributions.js';
import { sandboxTargetToolNames } from './sandbox-target-tools-plugin.js';
import { webToolNames } from './web-search-tools-plugin.js';

function configForToolRole(config: RunConfig, role: ContributionTarget['role']): RunConfig {
  const context = config.contextExtensions;
  const mode = context?.mode;
  const filter = role === 'main' || role === 'worker' ? mode?.toolRoles?.[role] : undefined;
  if (!context || !mode || !filter) return config;
  const { allowedTools: globalAllowed, deniedTools: globalDenied } = mode;
  const { allowedTools: roleAllowed, deniedTools: roleDenied } = filter;
  const allowedTools =
    globalAllowed && roleAllowed
      ? globalAllowed.filter((name) => roleAllowed.includes(name))
      : (globalAllowed ?? roleAllowed);
  return {
    ...config,
    contextExtensions: {
      ...context,
      mode: {
        ...mode,
        ...(allowedTools !== undefined ? { allowedTools } : {}),
        deniedTools: [...(globalDenied ?? []), ...(roleDenied ?? [])],
      },
    },
  };
}

export interface McpServerConfigurationMeta {
  readonly scope: 'user' | 'project' | 'workspace' | 'explicit';
  readonly source: string;
  readonly trusted: boolean;
  readonly fromProjectMcpJson?: boolean;
}

export interface ToolConfiguration {
  workspaceTools?: ProviderCatalog['workspaceTools'];
  processManager?: boolean;
  builtinAgentTools?: boolean;
  counter?: ProviderCatalog['counter'];
  mcpServers?: ProviderCatalog['mcpServers'];
  mcpServerMeta?: Readonly<Record<string, McpServerConfigurationMeta>>;
  mcpEnvLookup?: (name: string) => string | undefined;
  mcpSecrets?: readonly string[];
  pluginTools?: PluginToolGrants;
  builtinPluginTools?: PluginToolGrants;
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  workerAllowTargetServices?: boolean;
}
export type McpServer = NonNullable<ToolConfiguration['mcpServers']>[string];

interface WorkspaceDefinitions {
  workspace: ToolDefinition[];
  reconcilableWrite?: ToolDefinition;
  legacyProcesses: ToolDefinition[];
  phaseOne: ToolDefinition[];
  phaseOneTeamRead: ToolDefinition;
  phaseTwo: ToolDefinition[];
  streamlined: ToolDefinition[];
  patchTools: ToolDefinition[];
  teamFiles: ToolDefinition[];
  patchTeamFiles: ToolDefinition[];
}

interface AgentDefinitions {
  counter: ToolDefinition | undefined;
  reader: ToolDefinition | undefined;
}

export type McpDiscovery = HostMcpServerSummary;

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnTools: ReturnType<typeof createToolsService>;
  }
}

export const interactiveToolPolicies = {
  strict: 'interactive-strict-v1',
  default: 'interactive-default-v2',
  full: 'interactive-full-v2',
} satisfies Record<PermissionMode, string>;

export const legacyInteractiveToolPolicies = ['interactive-default-v1', 'interactive-full-v1'] as const;

export function isInteractiveToolPolicy(policyVersion: string): boolean {
  return (
    Object.values(interactiveToolPolicies).includes(policyVersion) ||
    (legacyInteractiveToolPolicies as readonly string[]).includes(policyVersion)
  );
}

const workspaceToolSetVersion = '9';
const phaseTwoToolSetVersion = '8';
const phaseOneToolSetVersion = '7';
const patchWorkspaceToolSetVersion = '6';
const previousWorkspaceToolSetVersion = '5';
const managedProcessTools = new Set(['start_process', 'read_process', 'write_process', 'stop_process']);
export const synchronousProcessTools = new Set(['run_process', 'run_readonly_command']);
export const plannerWorkspaceTools = ['list_dir', 'read_file', 'search_files', 'run_readonly_command'];
const optInWorkspaceTools = new Set(['search_files', 'run_process', 'start_process']);
const compactBuiltinCandidates = new Set([
  'read_file',
  'glob',
  'grep',
  'edit_file',
  'write_file',
  'apply_patch',
  'shell',
  'view_image',
  'read_process',
  'write_process',
  'stop_process',
  'read_tool_result',
  'tool_search',
  'counter',
  spawnTeamToolName,
  teamNotifyParentToolName,
  teamWaitToolName,
  skillToolName,
  inspectToolName,
  configToolName,
  ...sandboxTargetToolNames,
  ...webToolNames,
]);

function compactRoleTool(name: string, config: RunConfig, role: ContributionTarget['role']): boolean {
  const mode = config.contextExtensions?.mode;
  const allowed = mode?.allowedTools;
  const patch =
    mode?.editStrategy === 'patch' ||
    (mode?.editStrategy === undefined &&
      allowed?.includes('apply_patch') &&
      !allowed.includes('edit_file') &&
      !allowed.includes('write_file'));
  if (name === 'apply_patch') return Boolean(patch);
  if (name === 'edit_file' || name === 'write_file') return !patch;
  if (name === teamNotifyParentToolName)
    return (
      role === 'worker' &&
      (config.teamAsyncWorkers || isAsyncCoordinatorConfig(config) || !!allowed?.includes(name))
    );
  return true;
}

// Shared registration blocks preserve the model-visible order of every historical tool set.
export const sharedToolPriority = {
  applyPatch: 0,
  counter: 10,
  legacyProcess: 20,
  workspace: 30,
  resultReader: 40,
  discovery: 42,
  mcp: 50,
} as const;

function readiness<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

function createToolsService(
  config: ToolConfiguration,
  trustedConfig: boolean,
  hash: (value: unknown) => string,
) {
  const workspaceVersions = config.workspaceTools
    ? [
        '2',
        '3',
        previousWorkspaceToolSetVersion,
        patchWorkspaceToolSetVersion,
        phaseOneToolSetVersion,
        phaseTwoToolSetVersion,
        workspaceToolSetVersion,
      ]
    : [];
  const supportedVersions = [
    '1',
    '4',
    ...workspaceVersions,
    compactToolSetVersion,
    legacyCompactToolSetVersion,
    'planner',
    dataReviewToolSet,
  ];
  let streamlinedMcpVersion: string | undefined;
  const registry = new Registry('1', supportedVersions, hash, (version, { name, source }) => {
    if (source.kind !== 'builtin') return true;
    if (isCompactToolSet(version)) return compactBuiltinCandidates.has(name) || isTeamMemberControlTool(name);
    if (version === workspaceToolSetVersion || version === streamlinedMcpVersion)
      return !optInWorkspaceTools.has(name);
    return true;
  });
  const registerRaw = registry.register.bind(registry);
  const scoped = new ScopedLayers<{
    name: string;
    version: string;
    toolSets: readonly string[];
    scopeKey?: string;
  }>();
  const knownPluginTools = new Map<
    string,
    {
      name: string;
      version: string;
      scopeKey?: string;
      scope: ContributionScope;
      toolSets: readonly string[];
    }
  >();
  function registerTool(
    definition: ToolDefinition,
    handler: ToolHandler,
    versions: readonly string[],
    options: ToolRegistrationOptions,
    scope?: ContributionScope,
  ) {
    const { name, version, scopeKey } = definition;
    const identity = { name, version, ...(scopeKey === undefined ? {} : { scopeKey }) };
    const key = { kind: 'tool' as const, id: name, version, ...(scopeKey === undefined ? {} : { scopeKey }) };
    const toolSets = scope && scope.kind !== 'global' ? [...versions, 'planner'] : [...versions];
    return registerPluginContribution(key, (managed) => {
      const addScope = () => (scope ? scoped.register(scope, name, { ...identity, toolSets }) : undefined);
      let stopScope = addScope();
      let stopTool: () => void;
      try {
        stopTool = registerRaw(
          definition,
          trackPluginTool(handler),
          scopeKey === undefined || !scope ? toolSets : [],
          options,
        );
      } catch (error) {
        stopScope?.();
        throw error;
      }
      const ref = contributionIdentity(key);
      const previous = knownPluginTools.get(ref);
      if (managed) knownPluginTools.set(ref, { ...identity, toolSets, scope: scope ?? globalScope });
      return {
        deactivate() {
          stopScope?.();
          stopScope = undefined;
          stopTool();
        },
        activate() {
          stopScope = addScope();
          registry.activate(name, version, scopeKey);
        },
        release(retired) {
          registry.release(name, version, scopeKey);
          if (!retired) {
            if (previous) knownPluginTools.set(ref, previous);
            else knownPluginTools.delete(ref);
          }
        },
      };
    });
  }
  registry.register = (definition, handler, versions = supportedVersions, options = {}) =>
    registerTool(definition, handler, versions, options);
  const mcpConfig = new Map(Object.entries(config.mcpServers ?? {}));
  const isMcpServerTrusted = (id: string) => config.mcpServerMeta?.[id]?.trusted ?? trustedConfig;
  const activeMcpServers = Object.fromEntries([...mcpConfig].filter(([id]) => isMcpServerTrusted(id)));
  const hasActiveMcp = Object.keys(activeMcpServers).length > 0;
  const pluginTools = new Map(
    Object.entries({
      ...(config.builtinPluginTools ?? {}),
      ...(trustedConfig ? (config.pluginTools ?? {}) : {}),
    }),
  );

  let workspaceDefinitions: Omit<WorkspaceDefinitions, 'phaseOneTeamRead'> & {
    phaseOneTeamRead?: ToolDefinition;
  } = {
    workspace: [],
    legacyProcesses: [],
    phaseOne: [],
    phaseTwo: [],
    streamlined: [],
    patchTools: [],
    teamFiles: [],
    patchTeamFiles: [],
  };
  let agentDefinitions: AgentDefinitions = { counter: undefined, reader: undefined };
  let mcpServers: McpDiscovery[] = [];
  let mcpVersions: string[] = [];
  let currentMcpVersion: string | undefined;
  let compactMcpVersion: string | undefined;
  let legacyCompactMcpVersion: string | undefined;
  let phaseTwoMcpVersion: string | undefined;
  const workspaceNames = new Set<string>();
  const workspaceReady = readiness<void>();
  const agentReady = readiness<void>();
  const mcpReady = readiness<ToolDefinition[]>();
  if (!config.workspaceTools) workspaceReady.resolve();
  if (config.builtinAgentTools === false) agentReady.resolve();
  if (!mcpConfig.size) mcpReady.resolve([]);

  // All contributors publish definitions before any of them registers version membership.
  // The version digest uses the historical hash input, independently of Registry display order.
  const toolSets = Promise.all([workspaceReady.promise, agentReady.promise, mcpReady.promise]).then(
    ([, , remote]) => {
      const { workspace, legacyProcesses, phaseOne, phaseTwo, streamlined, patchTools } =
        workspaceDefinitions;
      const { counter, reader } = agentDefinitions;
      const definitionsFor = (local: ToolDefinition[]) => [
        ...(counter ? [counter] : []),
        ...local,
        ...remote,
      ];
      const definitions = definitionsFor(workspace);
      const legacyDefinitions = definitions
        .filter(({ name }) => !managedProcessTools.has(name))
        .map((definition) => legacyProcesses.find(({ name }) => name === definition.name) ?? definition);
      const mcpVersion = (definitions: ToolDefinition[]) =>
        'mcp-' + hash({ servers: activeMcpServers, definitions });
      const legacyVersion = hasActiveMcp ? mcpVersion(legacyDefinitions) : undefined;
      const legacyReaderVersion =
        legacyVersion && reader ? mcpVersion([...legacyDefinitions, reader]) : legacyVersion;
      const withReader = (items: ToolDefinition[]) => (reader ? [...items, reader] : items);
      const modernMcpVersion = hasActiveMcp ? mcpVersion(withReader(definitions)) : undefined;
      const phaseOneByName = new Map(phaseOne.map((definition) => [definition.name, definition]));
      const phaseTwoByName = new Map(phaseTwo.map((definition) => [definition.name, definition]));
      const streamlinedByName = new Map(streamlined.map((definition) => [definition.name, definition]));
      const streamlinedWithPatch = new Map(streamlinedByName);
      const applyPatch = patchTools.find(({ name }) => name === 'apply_patch');
      if (applyPatch) streamlinedWithPatch.set(applyPatch.name, applyPatch);
      const upgrade = (local: ToolDefinition[], replacements: Map<string, ToolDefinition>) => [
        ...local.map((definition) => replacements.get(definition.name) ?? definition),
        ...[...replacements.values()].filter(
          ({ name }) => !local.some((definition) => definition.name === name),
        ),
      ];
      let phaseOneMcpVersion = modernMcpVersion;
      if (modernMcpVersion && phaseOne.length) {
        const upgraded = upgrade(workspace, phaseOneByName);
        phaseOneMcpVersion = mcpVersion(withReader(definitionsFor(upgraded)));
        const phaseTwoWorkspace = upgrade(upgraded, phaseTwoByName);
        phaseTwoMcpVersion = mcpVersion(withReader(definitionsFor(phaseTwoWorkspace)));
        if (streamlined.length)
          streamlinedMcpVersion = mcpVersion(
            withReader(definitionsFor(upgrade(phaseTwoWorkspace, streamlinedWithPatch))),
          );
      } else {
        phaseTwoMcpVersion = modernMcpVersion;
        if (modernMcpVersion && streamlined.length)
          streamlinedMcpVersion = mcpVersion(
            withReader(definitionsFor(upgrade(workspace, streamlinedWithPatch))),
          );
      }
      currentMcpVersion = streamlinedMcpVersion ?? phaseTwoMcpVersion;
      if (hasActiveMcp) {
        const digest = hash({ servers: activeMcpServers, definitions: remote });
        compactMcpVersion = compactMcpToolSetPrefix + digest;
        legacyCompactMcpVersion = 'mcp-compact-' + digest;
      }
      const compactMcpVersions = [compactMcpVersion, legacyCompactMcpVersion].filter(
        (version): version is string => version !== undefined,
      );
      const compactVersions = [compactToolSetVersion, legacyCompactToolSetVersion, ...compactMcpVersions];
      const legacyMcpVersions = [
        ...new Set([legacyVersion, legacyReaderVersion].filter((value): value is string => Boolean(value))),
      ];
      mcpVersions = [
        ...new Set([
          ...legacyMcpVersions,
          ...[modernMcpVersion, phaseOneMcpVersion, phaseTwoMcpVersion, currentMcpVersion].filter(
            (value): value is string => value !== undefined,
          ),
          ...compactMcpVersions,
        ]),
      ];
      supportedVersions.push(...mcpVersions);
      const legacyProcessVersions = ['2', '3', '4', ...legacyMcpVersions];
      const patchEditVersions = [patchWorkspaceToolSetVersion, phaseOneToolSetVersion];
      const patchVersions = [
        ...patchEditVersions,
        phaseTwoToolSetVersion,
        workspaceToolSetVersion,
        ...(streamlinedMcpVersion ? [streamlinedMcpVersion] : []),
      ];
      const streamlinedVersions = [
        workspaceToolSetVersion,
        ...(streamlinedMcpVersion ? [streamlinedMcpVersion] : []),
      ];
      const phaseTwoVersions = [
        phaseTwoToolSetVersion,
        ...streamlinedVersions,
        ...(phaseTwoMcpVersion && phaseTwo.length ? [phaseTwoMcpVersion] : []),
      ];
      const phaseOneVersions = [
        phaseOneToolSetVersion,
        phaseTwoToolSetVersion,
        ...streamlinedVersions,
        ...(phaseOneMcpVersion && phaseOneMcpVersion !== modernMcpVersion ? [phaseOneMcpVersion] : []),
        ...(phaseTwoMcpVersion && phaseTwoMcpVersion !== phaseOneMcpVersion ? [phaseTwoMcpVersion] : []),
      ];
      const replacedInStreamlined = (name: string, version: string) =>
        streamlinedVersions.includes(version) && streamlinedByName.has(name);
      const defaultVersions = [
        '4',
        compactToolSetVersion,
        legacyCompactToolSetVersion,
        ...(config.workspaceTools
          ? [
              previousWorkspaceToolSetVersion,
              ...patchEditVersions,
              phaseTwoToolSetVersion,
              workspaceToolSetVersion,
            ]
          : []),
        ...mcpVersions,
      ];
      return {
        mcpVersions,
        compactVersions,
        legacyProcessVersions,
        patchVersions: [...patchVersions, ...compactVersions],
        patchEditVersions,
        expandedProcessVersions: [patchWorkspaceToolSetVersion],
        phaseOneVersions: (name: string) =>
          phaseOneVersions.filter(
            (version) =>
              !replacedInStreamlined(name, version) &&
              (!phaseTwoVersions.includes(version) || !phaseTwoByName.has(name)),
          ),
        phaseTwoVersions: (name: string) => [
          ...phaseTwoVersions.filter(
            (version) =>
              !replacedInStreamlined(name, version) &&
              (name !== 'read_process' ||
                config.processManager !== false ||
                !streamlinedVersions.includes(version)),
          ),
          ...(['edit_file', 'glob'].includes(name) ? compactVersions : []),
        ],
        streamlinedVersions: (name: string) => [
          ...streamlinedVersions,
          ...(name === 'start_process' ? [] : compactVersions),
        ],
        defaultVersions,
        spawnTeamV2Versions: defaultVersions.filter(
          (version) =>
            version === '4' ||
            version === phaseTwoToolSetVersion ||
            version === workspaceToolSetVersion ||
            isCompactToolSet(version) ||
            version === phaseTwoMcpVersion ||
            version === currentMcpVersion,
        ),
        counterVersions: supportedVersions.filter(
          (version) => version !== 'planner' && version !== dataReviewToolSet,
        ),
        readerVersions: [
          ...new Set([
            '4',
            previousWorkspaceToolSetVersion,
            ...patchEditVersions,
            phaseTwoToolSetVersion,
            workspaceToolSetVersion,
            'planner',
            ...(legacyReaderVersion ? [legacyReaderVersion] : []),
            ...(modernMcpVersion ? [modernMcpVersion] : []),
            ...(phaseOneMcpVersion ? [phaseOneMcpVersion] : []),
            ...(phaseTwoMcpVersion ? [phaseTwoMcpVersion] : []),
            ...(currentMcpVersion ? [currentMcpVersion] : []),
            ...compactVersions,
          ]),
        ],
        workspaceVersions: (name: string) => [
          ...supportedVersions.filter(
            (version) =>
              version !== '1' &&
              version !== dataReviewToolSet &&
              !isCompactToolSet(version) &&
              !replacedInStreamlined(name, version) &&
              (!patchVersions.includes(version) || name !== 'edit_file') &&
              (!synchronousProcessTools.has(name) || !legacyProcessVersions.includes(version)) &&
              (version !== patchWorkspaceToolSetVersion ||
                (!synchronousProcessTools.has(name) && name !== 'start_process')) &&
              (!phaseOneVersions.includes(version) || !phaseOneByName.has(name)) &&
              (!phaseTwoVersions.includes(version) || !phaseTwoByName.has(name)) &&
              (!managedProcessTools.has(name) ||
                version === previousWorkspaceToolSetVersion ||
                patchVersions.includes(version) ||
                version === modernMcpVersion ||
                version === phaseOneMcpVersion ||
                version === phaseTwoMcpVersion ||
                version === currentMcpVersion) &&
              (version !== '2' || name !== 'list_dir') &&
              (version !== 'planner' || plannerWorkspaceTools.includes(name)),
          ),
          ...(['list_dir', 'search_files', 'run_process', 'write_process', 'stop_process'].includes(name)
            ? compactVersions
            : []),
        ],
      };
    },
  );

  const policy: ToolPermissionPolicy = {
    async evaluate({ definition, policyVersion, resources }) {
      const deny = { decision: 'deny', reason: 'Tool permission denied' } as const;
      if (policyVersion === 'web-org-v1') {
        if (
          definition.source.kind !== 'builtin' ||
          !['read_file', 'list_dir'].includes(definition.name) ||
          resources.some(
            (resource) =>
              resource.startsWith(outsideWorkspacePrefix) ||
              resource
                .split(/[\\/]/)
                .some((part) =>
                  /^(?:\.env(?:\.|$)|web-org\.key|web-(?:org|tasks)\.sqlite(?:[-.]|$))/i.test(part),
                ),
          )
        )
          return deny;
        return { decision: 'allow' };
      }
      const legacy = policyVersion === '1';
      const strict =
        policyVersion === interactiveToolPolicies.strict || policyVersion === 'interactive-default-v1';
      const standard = policyVersion === interactiveToolPolicies.default;
      const legacyFull = policyVersion === 'interactive-full-v1';
      const full = policyVersion === interactiveToolPolicies.full;
      if (!legacy && !strict && !standard && !legacyFull && !full) return deny;
      const { source } = definition;
      if (source.kind === 'mcp') {
        const server = mcpConfig.get(source.serverId);
        if (
          !isMcpServerTrusted(source.serverId) ||
          !server ||
          (server.tools && !server.tools.includes(source.remoteName))
        )
          return deny;
        const readOnly =
          definition.effects === 'read' &&
          (Boolean(server.read_only_tools?.includes(source.remoteName)) ||
            config.mcpServerMeta?.[source.serverId]?.scope === 'user');
        if (full || legacyFull || ((legacy || standard) && readOnly)) return { decision: 'allow' };
        return { decision: 'ask', reason: 'Approve the configured MCP operation' };
      }
      if (source.kind === 'plugin') {
        const grant = pluginTools.get(source.sourceId);
        if (!grant?.allowedTools.includes(definition.name)) return deny;
        const reason = 'Approve the configured plugin operation';
        const readOnly =
          definition.effects === 'read' && Boolean(grant.readOnlyTools?.includes(definition.name));
        const autoApproved = Boolean(grant.autoApproveTools?.includes(definition.name));
        if (full) return { decision: 'allow' };
        if (legacyFull) return readOnly ? { decision: 'allow' } : { decision: 'ask', reason };
        if (standard) return readOnly || autoApproved ? { decision: 'allow' } : { decision: 'ask', reason };
        return readOnly ? { decision: 'allow' } : { decision: 'ask', reason };
      }
      if (source.kind !== 'builtin') return deny;
      if (definition.name === dataReviewToolName) return { decision: 'allow' };
      if (definition.name === plannerToolName) return { decision: 'allow' };
      if (
        definition.name === spawnTeamToolName ||
        definition.name === todoWriteToolName ||
        definition.name === teamNotifyParentToolName ||
        definition.name === teamWaitToolName ||
        isTeamMemberControlTool(definition.name)
      )
        return { decision: 'allow' };
      if (definition.name === configToolName)
        return resources.length === 1 && resources[0] === configReadResource
          ? { decision: 'allow' }
          : { decision: 'ask', reason: 'Persist Saturn team settings? ' + resources.slice(0, 2).join(' · ') };
      if (definition.name === skillToolName || definition.name === inspectToolName)
        return { decision: 'allow' };
      if (definition.name === askOperatorToolName) return { decision: 'allow' };
      if (definition.name === 'tool_search' && definition.effects === 'read') return { decision: 'allow' };
      if (webToolNames.has(definition.name)) return { decision: 'allow' };
      if (definition.name === agentDefinitions.reader?.name) return { decision: 'allow' };
      if (sandboxTargetToolNames.has(definition.name)) {
        if (full || legacyFull || standard || ((legacy || strict) && definition.effects === 'read'))
          return { decision: 'allow' };
        return { decision: 'ask', reason: 'Approve the sandbox target container operation' };
      }
      if (workspaceNames.has(definition.name)) {
        const outside = resources
          .filter((resource) => resource.startsWith(outsideWorkspacePrefix))
          .map((resource) => resource.slice(outsideWorkspacePrefix.length));
        if (outside.length) {
          if (full) return { decision: 'allow' };
          return legacy
            ? { decision: 'deny', reason: 'Path is unavailable or outside the permitted workspace' }
            : { decision: 'ask', reason: `Approve access outside the workspace: ${outside.join(', ')}` };
        }
        if (full || legacyFull || standard || ((legacy || strict) && definition.effects === 'read'))
          return { decision: 'allow' };
        return { decision: 'ask', reason: 'Approve the resolved local operation' };
      }
      if (definition.name !== agentDefinitions.counter?.name) return deny;
      const counterApproval = config.counter?.approval;
      if (counterApproval !== 'allow' && counterApproval !== 'ask') return deny;
      if (full || legacyFull || ((legacy || standard) && counterApproval === 'allow'))
        return { decision: 'allow' };
      return { decision: 'ask', reason: 'Approve the controlled local counter write' };
    },
  };

  const teamVariant = (definition: ToolDefinition, toolSetVersion: string) => {
    if (definition.source.kind !== 'builtin') return definition;
    const { workspace, patchTools, legacyProcesses, patchTeamFiles, teamFiles, phaseOne, phaseOneTeamRead } =
      workspaceDefinitions;
    if (
      definition.name === 'read_file' &&
      phaseOne.some(
        (original) => original.name === definition.name && original.version === definition.version,
      )
    )
      return phaseOneTeamRead ?? definition;
    const current = [...workspace, ...patchTools, ...legacyProcesses].some(
      (original) => original.name === definition.name && original.version === definition.version,
    );
    const variants = [
      patchWorkspaceToolSetVersion,
      phaseOneToolSetVersion,
      phaseTwoToolSetVersion,
      workspaceToolSetVersion,
    ].includes(toolSetVersion)
      ? patchTeamFiles
      : teamFiles;
    return current ? (variants.find(({ name }) => name === definition.name) ?? definition) : definition;
  };
  function checkToolSet(runConfig: RunConfig) {
    const mcp = mcpVersions.includes(runConfig.toolSetVersion);
    if (!mcp && runConfig.toolSetVersion.startsWith('mcp-'))
      throw new RuntimeError('TOOL_CONFIG', 'Requested MCP tool set is unavailable');
    return mcp;
  }
  const freeze = (
    runConfig: RunConfig,
    target: ContributionTarget = { role: primaryRole(runConfig) },
    legacyTeamTools = false,
    {
      admission = false,
      operatorRequests = admission,
    }: { readonly admission?: boolean; readonly operatorRequests?: boolean } = {},
  ): Pick<RunConfig, 'toolSnapshot'> & { pluginBindings: NonNullable<RunConfig['pluginBindings']> } => {
    const mcp = checkToolSet(runConfig);
    const overrides = new Map(
      scoped
        .resolve(
          target,
          ({ scopeKey, toolSets }) => scopeKey !== undefined && toolSets.includes(runConfig.toolSetVersion),
        )
        .map((entry) => [entry.name, entry]),
    );
    const operatorToolSets = [
      '4',
      'planner',
      compactToolSetVersion,
      legacyCompactToolSetVersion,
      phaseTwoToolSetVersion,
      workspaceToolSetVersion,
      phaseTwoMcpVersion,
      currentMcpVersion,
      compactMcpVersion,
      legacyCompactMcpVersion,
    ];
    if (
      admission &&
      operatorRequests &&
      !legacyTeamTools &&
      target.role !== 'search' &&
      operatorToolSets.includes(runConfig.toolSetVersion) &&
      registry.isActive(askOperatorToolName, '1')
    )
      overrides.set(askOperatorToolName, { name: askOperatorToolName, version: '1', toolSets: [] });
    // Admit only for new local main Runs, never add tools to an existing frozen prefix.
    if (
      admission &&
      !legacyTeamTools &&
      target.role === 'main' &&
      !runConfig.remoteInitiated &&
      operatorToolSets.includes(runConfig.toolSetVersion)
    ) {
      for (const name of [inspectToolName, configToolName]) {
        if (registry.isActive(name, '1') && !overrides.has(name))
          overrides.set(name, { name, version: '1', toolSets: [] });
      }
    }
    const spawnVersion = legacyTeamTools
      ? '3'
      : (['11', '10', '9', '7', '6', '5'].find((version) => registry.isActive(spawnTeamToolName, version)) ??
        '5');
    if (
      admission &&
      (!legacyTeamTools || runConfig.teamDefaultConcurrency !== undefined) &&
      (runConfig.toolSetVersion === '4' ||
        isCompactToolSet(runConfig.toolSetVersion) ||
        mcp ||
        [
          previousWorkspaceToolSetVersion,
          patchWorkspaceToolSetVersion,
          phaseOneToolSetVersion,
          phaseTwoToolSetVersion,
          workspaceToolSetVersion,
        ].includes(runConfig.toolSetVersion)) &&
      registry.isActive(spawnTeamToolName, spawnVersion) &&
      !overrides.has(spawnTeamToolName)
    ) {
      overrides.set(spawnTeamToolName, { name: spawnTeamToolName, version: spawnVersion, toolSets: [] });
    }
    if (
      admission &&
      !legacyTeamTools &&
      runConfig.toolSetVersion === 'planner' &&
      registry.isActive(plannerToolName, '2') &&
      !overrides.has(plannerToolName)
    )
      overrides.set(plannerToolName, { name: plannerToolName, version: '2', toolSets: [] });
    const filtered = configForToolRole(runConfig, target.role);
    const snapshot = registry.snapshotForAdmission(filtered, overrides, ({ name, version, scopeKey }) =>
      knownPluginTools.has(
        contributionIdentity({
          kind: 'tool',
          id: name,
          version,
          ...(scopeKey === undefined ? {} : { scopeKey }),
        }),
      ),
    );
    const { reconcilableWrite } = workspaceDefinitions;
    const upgradeWrite =
      admission &&
      hasStableCompactTools(runConfig.toolSetVersion) &&
      reconcilableWrite &&
      registry.isActive(reconcilableWrite.name, reconcilableWrite.version);
    const rawDefinitions = snapshot.definitions.map((definition) => {
      // Pin the new process-write capability for new Runs without changing existing tool sets.
      const selected =
        upgradeWrite &&
        definition.name === reconcilableWrite.name &&
        definition.source.kind === 'builtin' &&
        definition.version === '1'
          ? reconcilableWrite
          : definition;
      return runConfig.team ? teamVariant(selected, runConfig.toolSetVersion) : selected;
    });
    const allowMemberControl = target.role === 'main' && isAsyncCoordinatorConfig(runConfig);
    const definitions = rawDefinitions.filter(
      ({ name, source }) =>
        !(source.kind === 'mcp' && runConfig.disabledMcpServers?.includes(source.serverId)) &&
        (allowMemberControl || !isTeamMemberControlTool(name)) &&
        (target.role !== 'worker' || config.workerAllowTargetServices || !sandboxTargetToolNames.has(name)) &&
        (!isCompactToolSet(runConfig.toolSetVersion) || compactRoleTool(name, filtered, target.role)),
    );
    const allowed = filtered.contextExtensions?.mode?.allowedTools;
    const denied = filtered.contextExtensions?.mode?.deniedTools;
    if (allowed) {
      const selected = new Set(definitions.map(({ name }) => name));
      const inactive = [...knownPluginTools.values()].find(
        ({ name, version, scopeKey, scope, toolSets }) =>
          allowed.includes(name) &&
          !denied?.includes(name) &&
          !selected.has(name) &&
          matchesScope(scope, target) &&
          toolSets.includes(runConfig.toolSetVersion) &&
          !registry.isActive(name, version, scopeKey),
      );
      if (inactive) throw new RuntimeError('PLUGIN_INACTIVE', `Tool ${inactive.name} is inactive`);
    }
    for (const { name, version, scopeKey } of definitions)
      if (!registry.isActive(name, version, scopeKey))
        throw new RuntimeError('PLUGIN_INACTIVE', `Tool ${name}@${version} is inactive`);
    const needsSnapshot =
      runConfig.team ||
      runConfig.toolSetVersion === 'planner' ||
      runConfig.toolSetVersion === dataReviewToolSet ||
      runConfig.search?.mode === 'selective' ||
      isCompactToolSet(runConfig.toolSetVersion) ||
      mcp ||
      definitions.some(({ source }) => source.kind !== 'builtin');
    return {
      ...(needsSnapshot ? { toolSnapshot: { ...snapshot, definitions } } : {}),
      pluginBindings: {
        contextProviders: [],
        hooks: [],
        ...runConfig.pluginBindings,
        tools: definitions.map((definition) => registry.pin(definition)),
      },
    };
  };

  return {
    registry,
    policy,
    registerTool(
      definition: ToolDefinition,
      handler: ToolHandler,
      versions: readonly string[],
      { scope = globalScope, ...options }: ToolRegistrationOptions & { scope?: ContributionScope } = {},
    ) {
      const validated = validateContributionScope(scope);
      const { scopeKey: _providedScopeKey, ...definitionFields } = definition;
      const scopeKey = contributionScopeKey(validated);
      return registerTool(
        scopeKey === undefined ? definitionFields : { ...definitionFields, scopeKey },
        handler,
        versions,
        scopeKey === undefined ? options : { ...options, order: options.order ?? { tier: 'tail' } },
        validated,
      );
    },
    agentSessionIds: () => scoped.agentSessionIds(),
    async pluginToolVersions() {
      return (await toolSets).defaultVersions;
    },
    get mcpServers() {
      return mcpServers;
    },
    setWorkspaceDefinitions(definitions: WorkspaceDefinitions) {
      workspaceDefinitions = definitions;
      for (const { name } of [
        ...definitions.workspace,
        ...definitions.patchTools,
        ...definitions.phaseOne,
        ...definitions.phaseTwo,
        ...definitions.streamlined,
      ])
        workspaceNames.add(name);
      workspaceReady.resolve();
      return toolSets;
    },
    setAgentDefinitions(counter: ToolDefinition | undefined, reader: ToolDefinition | undefined) {
      agentDefinitions = { counter, reader };
      agentReady.resolve();
      return toolSets;
    },
    setMcpDefinitions(definitions: ToolDefinition[], discovery: McpDiscovery[]) {
      mcpServers = discovery;
      mcpReady.resolve(definitions);
      return toolSets;
    },
    defaultVersion(capabilities: ModelCapabilities) {
      return capabilities.tools ? (compactMcpVersion ?? compactToolSetVersion) : '1';
    },
    isStreamlinedVersion(version: string) {
      return (
        isCompactToolSet(version) || version === workspaceToolSetVersion || version === streamlinedMcpVersion
      );
    },
    plannerVersion(capabilities: ModelCapabilities) {
      return capabilities.tools ? 'planner' : '1';
    },
    freeze,
    async freezeWorker(
      runConfig: RunConfig,
      team: TeamConfig,
      agentSessionId?: AgentSessionId,
      capabilities?: ModelCapabilities,
      options?: { readonly depth?: number },
    ): Promise<RunConfig> {
      const selected = configForDerivedAgent(runConfig, 'worker', agentSessionId);
      const { planner: _planner, teamHint: _teamHint, toolSnapshot: _toolSnapshot, ...rest } = selected;
      const workerBase = resolveWorkerReasoning({ ...rest, team }, capabilities);
      const { pluginBindings } = workerBase;
      // Historical parents follow the previous active-set selection and team mapping.
      if (!pluginBindings) checkToolSet(workerBase);
      const teamMaxDepth = runConfig.teamMaxDepth ?? 1;
      const agentDepth = options?.depth ?? (runConfig.agentDepth ?? 0) + 1;
      const allowSpawnTeam = agentDepth < teamMaxDepth;
      const asyncWorker = workerBase.teamAsyncWorkers === true;
      const allowNotifyParent = agentDepth === 1 || asyncWorker;
      const allowTargetServices = Boolean(config.workerAllowTargetServices);
      const filtered = configForToolRole(workerBase, 'worker');
      const { allowedTools, deniedTools } = filtered.contextExtensions?.mode ?? {};
      const snapshot = await registry.snapshot(filtered);
      let definitions = snapshot.definitions
        .filter(
          ({ name, source }) =>
            !(source.kind === 'mcp' && runConfig.disabledMcpServers?.includes(source.serverId)) &&
            (!allowedTools || allowedTools.includes(name)) &&
            !deniedTools?.includes(name) &&
            name !== todoWriteToolName &&
            !isTeamMemberControlTool(name) &&
            (allowSpawnTeam || name !== spawnTeamToolName) &&
            (allowNotifyParent || name !== teamNotifyParentToolName) &&
            (allowTargetServices || !sandboxTargetToolNames.has(name)) &&
            (!isCompactToolSet(runConfig.toolSetVersion) || compactRoleTool(name, filtered, 'worker')),
        )
        .map((definition) => teamVariant(definition, runConfig.toolSetVersion));
      if (asyncWorker) {
        const replace = async (name: string, version: string) => {
          if (!registry.isActive(name, version)) return;
          const { definition } = await registry.resolve(name, version);
          definitions = definitions.map((tool) => (tool.name === name ? definition : tool));
        };
        const spawn = definitions.find(({ name }) => name === spawnTeamToolName);
        if (allowSpawnTeam && spawn) {
          await replace(spawnTeamToolName, Number(spawn.version) >= 9 ? '12' : '8');
          if (
            (!allowedTools || allowedTools.includes(teamWaitToolName)) &&
            !deniedTools?.includes(teamWaitToolName) &&
            registry.isActive(teamWaitToolName, '1')
          )
            definitions.push((await registry.resolve(teamWaitToolName, '1')).definition);
        }
        await replace(teamNotifyParentToolName, '2');
      }
      const parentBindings = new Map(pluginBindings?.tools.map((binding) => [binding.name, binding]));
      for (const definition of definitions) await registry.resolveFrozen(definition);
      return {
        ...workerBase,
        teamMaxDepth,
        agentDepth,
        toolSnapshot: { ...snapshot, definitions },
        ...(pluginBindings
          ? {
              pluginBindings: {
                ...pluginBindings,
                tools: definitions.map((definition) => {
                  const parent = parentBindings.get(definition.name);
                  return parent && parent.version === definition.version ? parent : registry.pin(definition);
                }),
              },
            }
          : {}),
      };
    },
  };
}

export function createToolsCorePlugin(
  config: ToolConfiguration,
  trustedConfig: boolean,
  hash: (value: unknown) => string,
) {
  return {
    name: 'tools-core',
    apply(ctx: Context) {
      ctx.provide('saturnTools', createToolsService(config, trustedConfig, hash));
    },
  };
}
