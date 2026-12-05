import {
  configForDerivedAgent,
  isLimited,
  normalizeFileUriForPlatform,
  settledModelTokens,
} from '@saturn-universe/core';
import type {
  AgentId,
  AgentInput,
  AgentLoop,
  AgentResult,
  AgentSessionId,
  BranchWorkspaceHandleLike,
  ContentPart,
  EventIntent,
  ExecutionEnvironmentReader,
  MessageId,
  RunConfig,
  RunScope,
  RunState,
  RuntimeJournal,
  RuntimeStateReader,
  SearchBranchState,
  SearchHypothesisSeed,
  SearchTreeState,
  SessionSurface,
  SurfaceReader,
  TreeSearchConfig,
  TreeSearchTrigger,
  TurnId,
  WorkspaceSnapshotPort,
} from '@saturn-universe/core';

export interface SearchDependencies {
  agent: AgentLoop;
  environment: ExecutionEnvironmentReader;
  state: RuntimeStateReader;
  journal: RuntimeJournal;
  surface?: SurfaceReader | undefined;
  workspace?: WorkspaceSnapshotPort | undefined;
  freezeBranchConfig?:
    | ((
        baseConfig: RunConfig,
        options: { readonly readonly: boolean; readonly phase: 'planning' | 'execution' },
      ) => Promise<RunConfig>)
    | undefined;
  now(): string;
  id(): string;
}

export interface SearchExecutionRequest {
  readonly searchId: string;
  readonly trigger: TreeSearchTrigger;
  readonly phase: 'planning' | 'execution';
  readonly anchorAgentSessionId: AgentSessionId;
  readonly anchorTurnId: TurnId;
  readonly goal: string;
  readonly isolation: 'readonly' | 'isolated';
  readonly searchConfig: TreeSearchConfig;
  readonly baseConfig: RunConfig;
  readonly rootWorkingDirectory: string;
  readonly rootWorkingDirectoryUri: string;
  readonly initialHypotheses: readonly SearchHypothesisSeed[];
}

export interface SearchBranchReport {
  readonly branchId: string;
  readonly hypothesis: string;
  readonly verdict: 'solved' | 'promising' | 'pruned';
  readonly combinedScore: number;
  readonly summary: string;
  readonly reflection?: string;
}

export interface SearchExecutionResult {
  readonly searchId: string;
  readonly outcome: 'solved' | 'best_candidate' | 'exhausted';
  readonly winnerBranchId: string | null;
  readonly winnerSummary: string;
  readonly mergedReflections: readonly string[];
  readonly mergedFiles: readonly string[];
  readonly degradedToReadonly: boolean;
  readonly branchSummaries: readonly SearchBranchReport[];
}

interface BranchSpec {
  readonly branchId: string;
  readonly parentBranchId: string | null;
  readonly depth: number;
  readonly mode: 'wider' | 'deeper';
  readonly hypothesis: string;
  readonly strategy: string;
  readonly verification?: string;
}

interface ActiveBranch {
  readonly spec: BranchSpec;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly inputMessageId: MessageId;
  readonly handle: BranchWorkspaceHandleLike;
}

const readonlyDisallowedTools = new Set([
  'edit_file',
  'write_file',
  'shell',
  'run_process',
  'start_process',
  'write_process',
  'stop_process',
]);
const searchMetaTools = new Set(['submit_plan', 'explore_hypotheses']);
const verificationTools = new Set(['shell', 'run_process', 'run_readonly_command', 'read_process']);
const inspectionTools = new Set([
  'list_dir',
  'read_file',
  'search_files',
  'glob',
  'grep',
  'run_readonly_command',
  'read_tool_result',
  'read_process',
]);

export async function driveSelectiveSearch(
  d: SearchDependencies,
  scope: RunScope,
  request: SearchExecutionRequest,
  signal: AbortSignal,
): Promise<SearchExecutionResult> {
  const { runId } = scope;
  const searchConfig = request.searchConfig;
  const maxRollouts = Math.max(1, searchConfig.maxRollouts ?? 6);
  const branchFactor = Math.max(
    1,
    Math.min(maxRollouts, searchConfig.branchFactor ?? Math.max(2, request.initialHypotheses.length || 2)),
  );
  const maxDepth = Math.max(1, searchConfig.maxDepth ?? 2);
  const concurrency = Math.max(1, Math.min(4, searchConfig.concurrency ?? 2));
  const maxBudgetRatio = searchConfig.maxBudgetRatio ?? 0.4;
  const maxBranchSteps = Math.max(2, searchConfig.maxBranchSteps ?? 8);

  let trees = (await d.state.searches?.(runId)) ?? [];
  let tree = trees.find((item) => item.searchId === request.searchId);

  if (!tree) {
    await d.journal.append(`search:${runId}:${request.searchId}:start`, [
      d.journal.event('run.search.started', scope, {
        searchId: request.searchId,
        trigger: request.trigger,
        anchorAgentSessionId: request.anchorAgentSessionId,
        goal: request.goal,
        isolation: request.isolation,
        maxRollouts,
        branchFactor,
        maxDepth,
        concurrency,
      }),
    ]);
    trees = (await d.state.searches?.(runId)) ?? [];
    tree = trees.find((item) => item.searchId === request.searchId);
  }

  if (tree && tree.status !== 'running') {
    return resultFromTree(tree);
  }

  const mainExecutionSearch = request.phase === 'execution' && request.isolation === 'readonly';
  const runStartState = await d.state.run(runId);
  const startTokens = searchTokenUsage(runStartState);
  const firstBranch = tree?.branches[0];
  const tokenCeiling =
    mainExecutionSearch && isLimited(request.baseConfig.limits.maxTotalTokens)
      ? firstBranch
        ? (await d.environment.load(runId, firstBranch.agentSessionId)).config.limits.maxTotalTokens
        : startTokens +
          Math.floor((request.baseConfig.limits.maxTotalTokens - startTokens) * Math.min(1, maxBudgetRatio))
      : undefined;
  const anchorSurface = d.surface
    ? await d.surface.read(request.anchorAgentSessionId).catch(() => undefined)
    : undefined;
  const anchorBrief =
    !mainExecutionSearch && anchorSurface ? buildAnchorBrief(anchorSurface, request.anchorTurnId) : '';

  const handles = new Map<string, BranchWorkspaceHandleLike>();
  const reflections: string[] = [];
  const expandedParents = new Set<string>();
  const evaluated = new Map<string, SearchBranchState>();
  let nextBranchNum = 1;
  let widerRound = 0;

  if (tree) {
    for (const branch of tree.branches) {
      const parsedNum = Number(/^b(\d+)$/.exec(branch.branchId)?.[1] ?? '0');
      if (parsedNum >= nextBranchNum) nextBranchNum = parsedNum + 1;
      if (branch.parentBranchId) expandedParents.add(branch.parentBranchId);
      if (branch.status !== 'running') {
        evaluated.set(branch.branchId, branch);
        if (branch.reflection) reflections.push(branch.reflection);
      }
      const env = await d.environment.load(runId, branch.agentSessionId).catch(() => undefined);
      const fsPath = env ? uriToPath(env.workingDirectory) : request.rootWorkingDirectory;
      handles.set(branch.branchId, {
        searchId: request.searchId,
        branchId: branch.branchId,
        kind: branch.workspaceKind,
        workingDirectory: fsPath,
        ...(branch.degradedToReadonly ? { degradedToReadonly: true } : {}),
      });
    }
  }

  const seedQueue: SearchHypothesisSeed[] = normalizeInitialHypotheses(
    request.initialHypotheses,
    request.goal,
    branchFactor,
  );
  let nextSeedIndex = tree
    ? Math.min(seedQueue.length, tree.branches.filter((b) => b.parentBranchId === null).length)
    : 0;

  try {
    // 1. Resume any branches that were already running before a crash/restart.
    if (tree) {
      const runningBranches = tree.branches.filter((b) => b.status === 'running');
      if (runningBranches.length > 0) {
        const turns = await d.state.turns(runId);
        const resumedWave: ActiveBranch[] = [];
        for (const branch of runningBranches) {
          const branchTurn = turns.filter((t) => t.agentSessionId === branch.agentSessionId).at(-1);
          if (!branchTurn) continue;
          resumedWave.push({
            spec: {
              branchId: branch.branchId,
              parentBranchId: branch.parentBranchId,
              depth: branch.depth,
              mode: branch.mode,
              hypothesis: branch.hypothesis,
              strategy: branch.strategy,
            },
            agentSessionId: branch.agentSessionId,
            turnId: branchTurn.id,
            inputMessageId: branchTurn.inputMessageId,
            handle: handles.get(branch.branchId)!,
          });
        }
        if (resumedWave.length > 0) {
          await executeWave(resumedWave);
        }
      }
    }

    // 2. Selective Tree Search expansion waves.
    while (
      (!hasSolvedBranch() || (mainExecutionSearch && nextSeedIndex < seedQueue.length)) &&
      totalBranchCount() < maxRollouts
    ) {
      if (signal.aborted || (await d.state.run(runId)).status === 'cancelling') break;
      const runNow = await d.state.run(runId);
      if (
        (tokenCeiling !== undefined && searchTokenUsage(runNow) >= tokenCeiling) ||
        !hasSearchBudget(runNow, startTokens, request.baseConfig, maxBudgetRatio, Date.parse(d.now()))
      ) {
        break;
      }

      const remainingSlots = maxRollouts - totalBranchCount();
      const waveSpecs = pickNextWave(remainingSlots);
      if (!waveSpecs.length) break;

      const activeWave: ActiveBranch[] = [];
      for (const spec of waveSpecs) {
        if (signal.aborted) break;
        const created = await materializeBranch(spec);
        activeWave.push(created);
      }
      if (!activeWave.length) break;
      await executeWave(activeWave);
    }
  } finally {
    // Ensure winner workspace is merged before cleaning up managed branch directories.
  }

  const allBranches = [...evaluated.values()];
  const winner = selectWinner(allBranches);
  let mergedFiles: readonly string[] = [];
  if (winner) {
    const winnerHandle = handles.get(winner.branchId);
    if (
      winnerHandle &&
      winnerHandle.kind !== 'shared_readonly' &&
      !winner.degradedToReadonly &&
      d.workspace
    ) {
      try {
        const merged = await d.workspace.mergeBranchWorkspace(winnerHandle, request.rootWorkingDirectory);
        mergedFiles = merged.mergedFiles;
      } catch {
        // Keep mergedFiles empty if merge fails; branches are still cleaned up below.
      }
    }
  }

  if (d.workspace) {
    for (const handle of handles.values()) {
      if (handle.kind === 'shared_readonly') continue;
      await d.workspace.cleanupBranchWorkspace(handle, request.rootWorkingDirectory).catch(() => {});
    }
  }

  const outcome: SearchExecutionResult['outcome'] = winner
    ? winner.status === 'solved'
      ? 'solved'
      : 'best_candidate'
    : 'exhausted';
  const winnerSummary = winner
    ? (winner.summary ?? winner.hypothesis)
    : 'No search branch succeeded within budget.';
  const mergedReflections = dedupeStrings(reflections);
  const degradedToReadonly = allBranches.some((b) => Boolean(b.degradedToReadonly));

  if (!mainExecutionSearch || (await d.state.run(runId)).status === 'running')
    await d.journal.append(`search:${runId}:${request.searchId}:converge`, [
      d.journal.event('run.search.converged', scope, {
        searchId: request.searchId,
        winnerBranchId: winner?.branchId ?? null,
        outcome,
        winnerSummary,
        mergedReflections,
        ...(mergedFiles.length ? { mergedFiles } : {}),
      }),
    ]);

  return {
    searchId: request.searchId,
    outcome,
    winnerBranchId: winner?.branchId ?? null,
    winnerSummary,
    mergedReflections,
    mergedFiles,
    degradedToReadonly,
    branchSummaries: allBranches.map((branch) => ({
      branchId: branch.branchId,
      hypothesis: branch.hypothesis,
      verdict: branch.status === 'running' ? 'pruned' : branch.status,
      combinedScore: branch.combinedScore ?? 0,
      summary: branch.summary ?? branch.hypothesis,
      ...(branch.reflection ? { reflection: branch.reflection } : {}),
    })),
  };

  function totalBranchCount(): number {
    return evaluated.size;
  }

  function hasSolvedBranch(): boolean {
    for (const b of evaluated.values()) {
      if (b.status === 'solved') return true;
    }
    return false;
  }

  function pickNextWave(remainingSlots: number): BranchSpec[] {
    const specs: BranchSpec[] = [];
    const waveLimit = Math.min(concurrency, remainingSlots);

    if (evaluated.size === 0) {
      if (mainExecutionSearch) nextSeedIndex = Math.min(seedQueue.length, waveLimit);
      for (const seed of seedQueue.slice(0, waveLimit)) {
        specs.push({
          branchId: `b${nextBranchNum++}`,
          parentBranchId: null,
          depth: 1,
          mode: 'wider',
          hypothesis: seed.summary,
          strategy: seed.strategy,
          ...(seed.verification ? { verification: seed.verification } : {}),
        });
      }
      return specs;
    }

    if (nextSeedIndex < seedQueue.length) {
      const slice = seedQueue.slice(nextSeedIndex, nextSeedIndex + waveLimit);
      nextSeedIndex += slice.length;
      for (const seed of slice) {
        specs.push({
          branchId: `b${nextBranchNum++}`,
          parentBranchId: null,
          depth: 1,
          mode: 'wider',
          hypothesis: seed.summary,
          strategy: seed.strategy,
          ...(seed.verification ? { verification: seed.verification } : {}),
        });
      }
      return specs;
    }

    // Go Deeper if a promising branch has high score and depth < maxDepth.
    const promising = [...evaluated.values()]
      .filter(
        (b) =>
          b.status === 'promising' &&
          (b.combinedScore ?? 0) >= 0.6 &&
          b.depth < maxDepth &&
          !expandedParents.has(b.branchId),
      )
      .sort((a, b) => (b.combinedScore ?? 0) - (a.combinedScore ?? 0));

    if (promising.length > 0) {
      const parent = promising[0]!;
      expandedParents.add(parent.branchId);
      specs.push({
        branchId: `b${nextBranchNum++}`,
        parentBranchId: parent.branchId,
        depth: parent.depth + 1,
        mode: 'deeper',
        hypothesis: `Refine "${parent.hypothesis}"`,
        strategy: `Build on prior branch ${parent.branchId} findings (${parent.summary ?? parent.hypothesis}) and complete verification.`,
      });
      return specs;
    }

    // Go Wider only if no promising candidate exists yet (all pruned) and rollouts remain.
    const hasPromising = [...evaluated.values()].some((b) => b.status === 'promising');
    if (!hasPromising && widerRound < 2) {
      widerRound += 1;
      specs.push({
        branchId: `b${nextBranchNum++}`,
        parentBranchId: null,
        depth: 1,
        mode: 'wider',
        hypothesis: `Alternative approach #${widerRound} for: ${request.goal}`,
        strategy: `Previous hypotheses failed or stalled. Try a fundamentally different diagnostic/fix angle avoiding recorded dead ends.`,
      });
    }
    return specs;
  }

  async function materializeBranch(spec: BranchSpec): Promise<ActiveBranch> {
    const handle: BranchWorkspaceHandleLike = d.workspace
      ? await d.workspace.createBranchWorkspace({
          rootDir: request.rootWorkingDirectory,
          searchId: request.searchId,
          branchId: spec.branchId,
          mode: request.isolation,
          ...(searchConfig.maxCopyBytes !== undefined ? { maxCopyBytes: searchConfig.maxCopyBytes } : {}),
        })
      : {
          searchId: request.searchId,
          branchId: spec.branchId,
          kind: 'shared_readonly',
          workingDirectory: request.rootWorkingDirectory,
        };
    handles.set(spec.branchId, handle);

    const effectiveReadonly = request.isolation === 'readonly' || Boolean(handle.degradedToReadonly);
    const branchAgentId = d.id() as AgentId;
    const branchAgentSessionId = d.id() as AgentSessionId;
    const scopedBase = configForDerivedAgent(request.baseConfig, 'search', branchAgentSessionId);
    const frozenBase = d.freezeBranchConfig
      ? await d.freezeBranchConfig(scopedBase, {
          readonly: effectiveReadonly,
          phase: request.phase,
        })
      : scopedBase;
    const currentRun = await d.state.run(runId);
    const branchConfig = sanitizeBranchConfig(
      frozenBase,
      effectiveReadonly,
      currentRun,
      maxBranchSteps,
      mainExecutionSearch,
      tokenCeiling,
    );

    const branchTurnId = d.id() as TurnId;
    const branchMessageId = d.id() as MessageId;
    const createdAt = d.now();
    const workingDirectoryUri =
      handle.kind === 'shared_readonly'
        ? mainExecutionSearch
          ? pathToFileUri(handle.workingDirectory)
          : request.rootWorkingDirectoryUri
        : pathToFileUri(handle.workingDirectory);
    const branchScope = {
      kind: 'agent_session' as const,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      runId,
      agentId: branchAgentId,
      agentSessionId: branchAgentSessionId,
    };
    const promptText = buildBranchPrompt(anchorBrief, request.goal, spec, reflections, effectiveReadonly);

    const events: EventIntent[] = [
      d.journal.event(
        'agent.created',
        { kind: 'workspace', workspaceId: scope.workspaceId },
        {
          agent: {
            id: branchAgentId,
            workspaceId: scope.workspaceId,
            role: 'specialist',
            defaultScope: 'run',
            modeRef: branchConfig.modeRef,
            createdAt,
          },
        },
      ),
      d.journal.event('agent_session.created', branchScope, {
        agentSession: {
          id: branchAgentSessionId,
          workspaceId: scope.workspaceId,
          agentId: branchAgentId,
          owner: { scope: 'run', sessionId: scope.sessionId, runId },
          status: 'open',
          createdAt,
        },
      }),
      d.journal.event('run.agent.attached', scope, {
        membership: {
          runId,
          agentId: branchAgentId,
          agentSessionId: branchAgentSessionId,
          role: 'worker',
          searchBranchId: spec.branchId,
          branchWorkingDirectoryUri: workingDirectoryUri,
          config: branchConfig,
        },
      }),
      d.journal.event('turn.queued', branchScope, {
        turnId: branchTurnId,
        ordinal: 1,
        inputMessageId: branchMessageId,
      }),
      d.journal.event('message.user.added', branchScope, {
        message: {
          id: branchMessageId,
          agentSessionId: branchAgentSessionId,
          runId,
          turnId: branchTurnId,
          role: 'user',
          content: [{ type: 'text', text: promptText }],
        },
      }),
      d.journal.event('run.search.branch.created', scope, {
        searchId: request.searchId,
        branchId: spec.branchId,
        parentBranchId: spec.parentBranchId,
        depth: spec.depth,
        mode: spec.mode,
        hypothesis: spec.hypothesis,
        strategy: spec.strategy,
        agentSessionId: branchAgentSessionId,
        workspaceKind: handle.kind,
        ...(handle.degradedToReadonly ? { degradedToReadonly: true } : {}),
      }),
    ];

    await d.journal.append(`search:${runId}:${request.searchId}:branch:${spec.branchId}`, events);
    return {
      spec,
      agentSessionId: branchAgentSessionId,
      turnId: branchTurnId,
      inputMessageId: branchMessageId,
      handle,
    };
  }

  async function executeWave(wave: readonly ActiveBranch[]): Promise<void> {
    const pending = new Map<
      string,
      Promise<{ readonly branch: ActiveBranch; readonly result: AgentResult }>
    >();

    for (const branch of wave) {
      const input: AgentInput = {
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        runId,
        agentId: (await d.environment.load(runId, branch.agentSessionId)).route.agentId,
        agentSessionId: branch.agentSessionId,
        turnId: branch.turnId,
        inputMessageId: branch.inputMessageId,
      };
      const promise = d.agent.resume(input, signal).then(async (result) => {
        if (mainExecutionSearch && result.status === 'paused')
          await d.agent.resume(input, AbortSignal.abort());
        return { branch, result };
      });
      pending.set(branch.spec.branchId, promise);
    }

    while (pending.size > 0) {
      const { branch, result } = await Promise.race(pending.values());
      pending.delete(branch.spec.branchId);
      if (mainExecutionSearch && (await d.state.run(runId)).status !== 'running') continue;
      const branchSurface = d.surface
        ? await d.surface.read(branch.agentSessionId).catch(() => undefined)
        : undefined;
      const evaluation = evaluateBranchResult(branch.spec, result, branchSurface, request.phase);

      await d.journal.append(`search:${runId}:${request.searchId}:eval:${branch.spec.branchId}`, [
        d.journal.event('run.search.branch.evaluated', scope, {
          searchId: request.searchId,
          branchId: branch.spec.branchId,
          ...(evaluation.hardScore !== undefined ? { hardScore: evaluation.hardScore } : {}),
          softScore: evaluation.softScore,
          combinedScore: evaluation.combinedScore,
          verdict: evaluation.verdict,
          summary: evaluation.summary,
          ...(evaluation.reflection ? { reflection: evaluation.reflection } : {}),
        }),
      ]);

      evaluated.set(branch.spec.branchId, {
        branchId: branch.spec.branchId,
        parentBranchId: branch.spec.parentBranchId,
        depth: branch.spec.depth,
        mode: branch.spec.mode,
        hypothesis: branch.spec.hypothesis,
        strategy: branch.spec.strategy,
        agentSessionId: branch.agentSessionId,
        workspaceKind: branch.handle.kind,
        ...(branch.handle.degradedToReadonly ? { degradedToReadonly: true } : {}),
        status: evaluation.verdict,
        ...(evaluation.hardScore !== undefined ? { hardScore: evaluation.hardScore } : {}),
        softScore: evaluation.softScore,
        combinedScore: evaluation.combinedScore,
        summary: evaluation.summary,
        ...(evaluation.reflection ? { reflection: evaluation.reflection } : {}),
      });
      if (evaluation.reflection) reflections.push(evaluation.reflection);
    }
  }
}

function sanitizeBranchConfig(
  base: RunConfig,
  readonlyMode: boolean,
  runState: RunState,
  maxBranchSteps: number,
  restrictToInspectionTools = false,
  tokenCeiling?: number,
): RunConfig {
  const {
    planner: _planner,
    team: _team,
    continuation: _continuation,
    search: _search,
    checkpoint: _checkpoint,
    ...rest
  } = base;

  const allowed = (name: string) =>
    !searchMetaTools.has(name) && (!readonlyMode || !readonlyDisallowedTools.has(name));

  const snapshot =
    base.toolSnapshot ??
    (!restrictToInspectionTools ? undefined : { version: base.toolSetVersion, definitions: [] });
  const filteredSnapshot = snapshot
    ? {
        ...snapshot,
        definitions: snapshot.definitions.filter(
          (def) =>
            allowed(def.name) &&
            (!readonlyMode || def.effects === 'read') &&
            (!restrictToInspectionTools || (def.source.kind === 'builtin' && inspectionTools.has(def.name))),
        ),
      }
    : undefined;

  const filteredExtensions = base.contextExtensions
    ? {
        ...base.contextExtensions,
        ...(base.contextExtensions.mode
          ? {
              mode: {
                ...base.contextExtensions.mode,
                ...(base.contextExtensions.mode.allowedTools
                  ? { allowedTools: base.contextExtensions.mode.allowedTools.filter(allowed) }
                  : {}),
              },
            }
          : {}),
      }
    : undefined;

  return {
    ...rest,
    ...(filteredSnapshot ? { toolSnapshot: filteredSnapshot } : {}),
    ...(base.pluginBindings
      ? {
          pluginBindings: {
            ...base.pluginBindings,
            tools: base.pluginBindings.tools.filter(({ name }) =>
              filteredSnapshot
                ? filteredSnapshot.definitions.some((definition) => definition.name === name)
                : allowed(name),
            ),
          },
        }
      : {}),
    ...(filteredExtensions ? { contextExtensions: filteredExtensions } : {}),
    limits: {
      ...base.limits,
      ...(tokenCeiling === undefined ? {} : { maxTotalTokens: tokenCeiling }),
      maxSteps: isLimited(base.limits.maxSteps)
        ? Math.min(base.limits.maxSteps, runState.stepsStarted + maxBranchSteps)
        : runState.stepsStarted + maxBranchSteps,
      maxModelAttempts: isLimited(base.limits.maxModelAttempts)
        ? Math.min(base.limits.maxModelAttempts, runState.modelAttempts + maxBranchSteps * 2)
        : runState.modelAttempts + maxBranchSteps * 2,
    },
  };
}

export function searchTokenUsage(run: RunState): number {
  return settledModelTokens(run) + run.reservedTokens;
}

export function hasSearchBudget(
  run: RunState,
  startTokens: number,
  config: RunConfig,
  maxBudgetRatio: number,
  nowMs: number,
): boolean {
  const limits = config.limits;
  const currentTokens = searchTokenUsage(run);
  if (!Number.isFinite(maxBudgetRatio) || maxBudgetRatio <= 0) return false;
  if (isLimited(limits.maxTotalTokens)) {
    const remainingTokens = limits.maxTotalTokens - currentTokens;
    const allowedSearchTokens = Math.floor((limits.maxTotalTokens - startTokens) * maxBudgetRatio);
    if (currentTokens - startTokens >= allowedSearchTokens) return false;
    if (remainingTokens / limits.maxTotalTokens < 0.2) return false;
  }
  if (isLimited(limits.maxSteps) && (limits.maxSteps - run.stepsStarted) / limits.maxSteps < 0.2)
    return false;
  if (
    isLimited(limits.maxModelAttempts) &&
    (limits.maxModelAttempts - run.modelAttempts) / limits.maxModelAttempts < 0.2
  )
    return false;
  if (isLimited(limits.maxToolCalls) && run.toolCallsStarted >= limits.maxToolCalls) return false;
  if (run.deadlineAt && isLimited(limits.wallTimeMs)) {
    const remainingMs = Date.parse(run.deadlineAt) - nowMs;
    if (!Number.isFinite(remainingMs) || remainingMs / limits.wallTimeMs < 0.2) return false;
  }
  return true;
}

function evaluateBranchResult(
  spec: BranchSpec,
  result: AgentResult,
  surface: SessionSurface | undefined,
  phase: 'planning' | 'execution',
): {
  readonly hardScore?: number;
  readonly softScore: number;
  readonly combinedScore: number;
  readonly verdict: 'solved' | 'promising' | 'pruned';
  readonly summary: string;
  readonly reflection?: string;
} {
  if (result.status !== 'completed') {
    const reason =
      result.status === 'failed'
        ? result.error.message
        : result.status === 'interrupted'
          ? `Interrupted (${result.reason})`
          : `Paused (${result.reason})`;
    return {
      hardScore: 0,
      softScore: 0.1,
      combinedScore: 0.03,
      verdict: 'pruned',
      summary: `${spec.hypothesis} failed: ${reason}`,
      reflection: `Hypothesis "${spec.hypothesis}" did not complete (${reason}).`,
    };
  }

  let totalCalls = 0;
  let successCalls = 0;
  let failedCalls = 0;
  let verifySuccess = false;
  let verifyFailed = false;
  let writeSuccess = false;
  let readSuccess = false;
  let finalText = '';

  if (surface) {
    const callNames = new Map<string, string>();
    for (const item of surface.items) {
      if (!item.active) continue;
      if (item.message.role === 'assistant') {
        for (const call of item.message.toolCalls) {
          callNames.set(call.id, call.toolName);
        }
        const text = renderParts(item.message.content).trim();
        if (text) finalText = text;
      } else if (item.message.role === 'tool') {
        totalCalls += 1;
        const name = callNames.get(item.message.result.toolCallId) ?? '';
        const outcome = item.message.result.outcome;
        if (outcome.status === 'success') {
          successCalls += 1;
          const processData =
            outcome.data && typeof outcome.data === 'object' && !Array.isArray(outcome.data)
              ? (outcome.data as Record<string, unknown>)
              : undefined;
          const managedProcess =
            name === 'read_process' || (name === 'shell' && typeof processData?.process_id === 'string');
          const exitedProcess = managedProcess && processData?.status === 'exited';
          const exitCode = managedProcess ? processData?.exit_code : readExitCode(outcome.data);
          if (verificationTools.has(name) && (!managedProcess || exitedProcess)) {
            if ((managedProcess && exitCode !== 0) || (exitCode !== undefined && exitCode !== 0)) {
              verifyFailed = true;
              verifySuccess = false;
            } else {
              verifySuccess = true;
              verifyFailed = false;
            }
          } else if (name === 'edit_file' || name === 'write_file') {
            writeSuccess = true;
          } else if (inspectionTools.has(name)) {
            readSuccess = true;
          }
        } else {
          failedCalls += 1;
          if (verificationTools.has(name)) verifyFailed = true;
        }
      }
    }
  }

  let hardScore = 0.35;
  if (verifySuccess && !verifyFailed) {
    hardScore = phase === 'execution' && writeSuccess ? 1.0 : 0.9;
  } else if (verifyFailed) {
    hardScore = 0.15;
  } else if (totalCalls > 0 && failedCalls > successCalls) {
    hardScore = 0.1;
  } else if (readSuccess && failedCalls === 0) {
    hardScore = 0.65;
  } else if (writeSuccess && !verifySuccess) {
    hardScore = 0.55;
  }

  const admitsFailure =
    /(cannot|unable|failed|error|dead end|wrong hypothesis|不存在|失败|无法解决|错误路径)/i.test(finalText);
  const claimsSolved =
    /(solved|verified|all tests pass|root cause found|confirmed|fixed|通过|已验证|根因)/i.test(finalText);

  let softScore = 0.3;
  if (finalText.length >= 20) softScore = 0.55;
  if (finalText.length >= 40 && claimsSolved && !admitsFailure) softScore = 0.9;
  if (admitsFailure && !verifySuccess) softScore = 0.2;

  const combinedScore = Math.round((hardScore * 0.7 + softScore * 0.3) * 100) / 100;
  const summary = finalText ? truncate(finalText.replace(/\s+/g, ' ').trim(), 280) : spec.hypothesis;

  if (verifySuccess && !verifyFailed && !admitsFailure && (phase === 'execution' || claimsSolved)) {
    return {
      hardScore,
      softScore,
      combinedScore,
      verdict: 'solved',
      summary,
    };
  }

  if (combinedScore < 0.4 || hardScore <= 0.2 || (admitsFailure && !verifySuccess)) {
    return {
      hardScore,
      softScore,
      combinedScore,
      verdict: 'pruned',
      summary,
      reflection: `Avoid "${spec.hypothesis}": ${summary}`,
    };
  }

  return {
    hardScore,
    softScore,
    combinedScore,
    verdict: 'promising',
    summary,
  };
}

function selectWinner(branches: readonly SearchBranchState[]): SearchBranchState | undefined {
  const solved = branches.find((b) => b.status === 'solved');
  if (solved) return solved;
  const candidates = branches
    .filter((b) => b.status === 'promising')
    .sort((a, b) => (b.combinedScore ?? 0) - (a.combinedScore ?? 0));
  return candidates[0];
}

function normalizeInitialHypotheses(
  seeds: readonly SearchHypothesisSeed[],
  goal: string,
  branchFactor: number,
): SearchHypothesisSeed[] {
  if (seeds.length >= 2) return [...seeds];
  const fallback: SearchHypothesisSeed[] = [
    ...seeds,
    {
      id: 'h-inspect',
      summary: `Direct inspection & verification for: ${truncate(goal, 120)}`,
      strategy: 'Inspect the primary files/symbols involved and verify the most direct hypothesis.',
    },
    {
      id: 'h-alt',
      summary: `Alternative root-cause check for: ${truncate(goal, 120)}`,
      strategy: 'Check caller/config/test interactions or an alternative mechanism if the direct path fails.',
    },
    {
      id: 'h-evidence',
      summary: 'Check whether the reported failure originates in the verification setup.',
      strategy:
        'Compare the intended acceptance criteria with the test fixture and environment. Look for a minimal discriminating check.',
    },
  ];
  return fallback.slice(0, Math.max(2, branchFactor));
}

function buildAnchorBrief(surface: SessionSurface, anchorTurnId: TurnId): string {
  const turnItems = new Map<TurnId, (typeof surface.items)[number][]>();
  for (const item of surface.items) {
    if (!item.active) continue;
    const list = turnItems.get(item.message.turnId);
    if (list) list.push(item);
    else turnItems.set(item.message.turnId, [item]);
    if (item.message.turnId === anchorTurnId && item.message.role === 'user') {
      // Include up to anchor turn user prompt & prior turns.
    }
  }
  const recent = [...turnItems.entries()].slice(-4);
  const blocks: string[] = [];
  for (const [, items] of recent) {
    const lines: string[] = [];
    for (const item of items) {
      if (item.message.role === 'user') {
        const text = renderParts(item.message.content).trim();
        if (text) lines.push(`User: ${truncate(text, 400)}`);
      } else if (item.message.role === 'assistant') {
        const text = renderParts(item.message.content).trim();
        if (text) lines.push(`Assistant: ${truncate(text, 400)}`);
      }
    }
    if (lines.length) blocks.push(lines.join('\n'));
  }
  return truncate(blocks.join('\n\n'), 3000);
}

function buildBranchPrompt(
  anchorBrief: string,
  goal: string,
  spec: BranchSpec,
  reflections: readonly string[],
  readonlyMode: boolean,
): string {
  const lines: string[] = [];
  if (anchorBrief) {
    lines.push('Shared context brief (background data):', anchorBrief, '');
  }
  lines.push(
    `Search goal: ${goal}`,
    `Branch ${spec.branchId} (${spec.mode}, depth=${spec.depth}):`,
    `Hypothesis: ${spec.hypothesis}`,
    `Strategy: ${spec.strategy}`,
  );
  if (spec.verification) lines.push(`Verification target: ${spec.verification}`);
  if (readonlyMode) {
    lines.push('Workspace mode: read-only inspection (do not attempt file edits).');
  }
  if (reflections.length) {
    lines.push('', 'Dead ends / reflections from prior branches (avoid repeating):');
    for (const r of reflections.slice(-6)) lines.push(`- ${r}`);
  }
  lines.push(
    '',
    'Investigate/execute this single hypothesis using tools, verify your findings, and provide a concise final report stating concrete evidence and whether the hypothesis succeeded or failed.',
  );
  return lines.join('\n');
}

function resultFromTree(tree: SearchTreeState): SearchExecutionResult {
  const outcome: SearchExecutionResult['outcome'] = tree.status === 'running' ? 'exhausted' : tree.status;
  return {
    searchId: tree.searchId,
    outcome,
    winnerBranchId: tree.winnerBranchId ?? null,
    winnerSummary: tree.winnerSummary ?? '',
    mergedReflections: tree.mergedReflections,
    mergedFiles: tree.mergedFiles ?? [],
    degradedToReadonly: tree.branches.some((b) => Boolean(b.degradedToReadonly)),
    branchSummaries: tree.branches.map((b) => ({
      branchId: b.branchId,
      hypothesis: b.hypothesis,
      verdict: b.status === 'running' ? 'pruned' : b.status,
      combinedScore: b.combinedScore ?? 0,
      summary: b.summary ?? b.hypothesis,
      ...(b.reflection ? { reflection: b.reflection } : {}),
    })),
  };
}

function readExitCode(data: unknown): number | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const exitCode = (data as Record<string, unknown>).exitCode;
  return typeof exitCode === 'number' ? exitCode : undefined;
}

function renderParts(parts: readonly ContentPart[]): string {
  return parts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join('\n');
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`;
}

function dedupeStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function pathToFileUri(fsPath: string): string {
  if (fsPath.startsWith('file://')) return fsPath;
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const urlMod = getBuiltin?.('node:url') as { pathToFileURL(p: string): { href: string } } | undefined;
  if (urlMod?.pathToFileURL) return urlMod.pathToFileURL(fsPath).href;
  const normalized = fsPath.replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

export interface ExploreHypothesesPayload {
  readonly goal: string;
  readonly isolation: 'readonly' | 'isolated';
  readonly hypotheses: readonly SearchHypothesisSeed[];
}

export function extractExploreHypothesesCall(
  surface: SessionSurface,
  turnId: TurnId,
): ExploreHypothesesPayload | undefined {
  for (let i = surface.items.length - 1; i >= 0; i--) {
    const item = surface.items[i]!;
    if (!item.active || item.message.turnId !== turnId || item.message.role !== 'tool') continue;
    const outcome = item.message.result.outcome;
    if (
      outcome.status !== 'success' ||
      !outcome.data ||
      typeof outcome.data !== 'object' ||
      Array.isArray(outcome.data)
    )
      continue;
    const data = outcome.data as Record<string, unknown>;
    if (
      data.kind !== 'explore_hypotheses' ||
      typeof data.goal !== 'string' ||
      !Array.isArray(data.hypotheses)
    )
      continue;
    const hypotheses: SearchHypothesisSeed[] = [];
    for (const h of data.hypotheses) {
      if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
      const rec = h as Record<string, unknown>;
      if (typeof rec.id === 'string' && typeof rec.summary === 'string' && typeof rec.strategy === 'string') {
        hypotheses.push({
          id: rec.id,
          summary: rec.summary,
          strategy: rec.strategy,
          ...(typeof rec.verification === 'string' && rec.verification.trim()
            ? { verification: rec.verification.trim() }
            : {}),
        });
      }
    }
    if (hypotheses.length >= 2) {
      return {
        goal: data.goal,
        isolation: data.isolation === 'isolated' ? 'isolated' : 'readonly',
        hypotheses,
      };
    }
  }
  return undefined;
}

export function formatSearchResultMessage(
  result: SearchExecutionResult,
  phase: 'planning' | 'execution',
): string {
  const lines = [
    `Selective tree search (${result.searchId}) converged: outcome=${result.outcome}, winner=${result.winnerBranchId ?? 'none'}.`,
    `Winner summary: ${result.winnerSummary}`,
  ];
  if (result.degradedToReadonly) {
    lines.push('Note: Workspace copy size exceeded limit; search branches ran in shared read-only mode.');
  }
  if (result.mergedFiles.length) {
    lines.push(`Merged files into workspace: ${result.mergedFiles.join(', ')}`);
  }
  if (result.branchSummaries.length) {
    lines.push('Branch evaluations:');
    for (const b of result.branchSummaries) {
      lines.push(`- ${b.branchId} [${b.verdict}, score=${b.combinedScore}]: ${b.summary}`);
    }
  }
  if (result.mergedReflections.length) {
    lines.push('Failure reflections (dead ends to avoid):');
    for (const r of result.mergedReflections) lines.push(`- ${r}`);
  }
  lines.push(
    phase === 'planning'
      ? 'Now submit your grounded execution plan using submit_plan, incorporating the winning strategy, evidence, and reflections.'
      : 'Use these converged findings and reflections to verify/finalize your answer or run any final checks.',
  );
  return lines.join('\n');
}

function uriToPath(uriOrPath: string): string {
  if (!uriOrPath.startsWith('file://')) return uriOrPath;
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const urlMod = getBuiltin?.('node:url') as { fileURLToPath(u: string): string } | undefined;
  if (urlMod?.fileURLToPath) {
    try {
      return urlMod.fileURLToPath(normalizeFileUriForPlatform(uriOrPath, process.platform));
    } catch {
      return uriOrPath;
    }
  }
  return uriOrPath;
}
