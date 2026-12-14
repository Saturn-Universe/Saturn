import { isTerminalRunStatus, RuntimeError, validateStartedRun } from '@saturn-universe/core';
import type {
  RunId,
  CommandId,
  ExecutionEnvironmentReader,
  ToolExecutor,
  RuntimeStateReader,
  RuntimeClock,
  ToolExecutionReader,
  Hash,
} from '@saturn-universe/core';
import type { CommandDependencies } from './command-dependencies.js';
export async function recoverRuntime(
  d: {
    reader: CommandDependencies['reader'] & { recoverableRuns?(): Promise<readonly RunId[]> };
    state: RuntimeStateReader;
    environment?: ExecutionEnvironmentReader;
    tools: ToolExecutionReader;
    executor: ToolExecutor;
    clock: RuntimeClock;
    hash: Hash;
    signal?: AbortSignal;
    loop: {
      drive(runId: RunId, signal: AbortSignal): Promise<void>;
      resume(runId: RunId, commandId: CommandId): Promise<void>;
      checkPluginVersions?(runId: RunId): Promise<void>;
    };
  },
  schedule?: (runId: RunId, prepare: (signal: AbortSignal) => Promise<void>) => void,
  selectedRuns?: readonly RunId[],
): Promise<void> {
  const runIds =
    selectedRuns ??
    (d.reader.recoverableRuns
      ? await d.reader.recoverableRuns()
      : Object.values((await d.reader.snapshot()).state.runs)
          .filter((run) => !isTerminalRunStatus(run.status))
          .map((run) => run.id));
  const signal = d.signal ?? new AbortController().signal;
  if (schedule) {
    for (const runId of runIds) schedule(runId, (activeSignal) => prepare(runId, activeSignal));
    return;
  }
  await Promise.all(
    runIds.map(async (runId) => {
      try {
        await d.loop.checkPluginVersions?.(runId);
      } catch (error) {
        if (
          error instanceof RuntimeError &&
          ['PLUGIN_VERSION_UNAVAILABLE', 'RUN_RESOURCE_UNAVAILABLE'].includes(error.code)
        )
          return;
        throw error;
      }
      await prepare(runId, signal);
      if (!signal.aborted && !(await d.state.run(runId)).pluginBlock) await d.loop.drive(runId, signal);
    }),
  );
  async function prepare(runId: RunId, signal: AbortSignal) {
    if (signal.aborted) return;
    const entry = await d.state.run(runId);
    if (entry.pluginBlock || isTerminalRunStatus(entry.status)) return;
    // The active driver handles running batches after checking the saved model finish reason.
    if (schedule && entry.status !== 'paused') return;
    const limits = d.environment ? (await d.environment.load(runId)).config.limits : undefined;
    if (entry.status === 'running' || entry.status === 'paused') {
      const { deadlineAt } = validateStartedRun(entry, limits);
      if (deadlineAt && Date.parse(d.clock.now()) >= Date.parse(deadlineAt)) return;
    }
    if (entry.status === 'running' && entry.blockedTurnIds.length) return;
    const multiMemberTeam = ((await d.state.team?.(runId))?.members.length ?? 0) > 1;
    const turns = await d.state.turns(runId);
    for (const turn of turns) {
      if (multiMemberTeam && turn.status === 'paused' && entry.status === 'paused') {
        const result = await d.state.turnResult(turn.id);
        if (result?.status === 'paused' && result.reason === 'approval') continue;
      }
      const calls = await d.tools.pending(turn.id);
      if (calls.length && entry.status === 'running') {
        const last = (await d.state.modelAttempts(turn.id)).at(-1);
        if (last?.status === 'responded' && ['length', 'content_filter'].includes(last.response.finishReason))
          continue;
      }
      for (const assistantMessageId of new Set(calls.map((call) => call.call.assistantMessageId))) {
        if (signal.aborted) return;
        const input = {
          runId,
          turnId: turn.id,
          agentSessionId: turn.agentSessionId,
          assistantMessageId,
          signal,
        };
        if (schedule) await d.executor.executeBatch(input);
        else await d.executor.recover(input);
      }
    }
    if (signal.aborted) return;
    const current = await d.state.run(runId);
    if (current.status !== 'paused') return;
    if (multiMemberTeam) return;
    const currentDeadline = validateStartedRun(current, limits).deadlineAt;
    if (currentDeadline && Date.parse(d.clock.now()) >= Date.parse(currentDeadline)) return;
    const calls = (await Promise.all(turns.map((turn) => d.tools.pending(turn.id)))).flat();
    if (
      signal.aborted ||
      ((await d.state.resumePreference?.(runId)) === 'deferred' &&
        !current.deliveries?.some((d) => d.status === 'accepted')) ||
      calls.some(
        (call) =>
          call.status === 'outcome_unknown' ||
          call.status === 'running' ||
          call.approval?.status === 'pending',
      )
    )
      return;
    try {
      await d.loop.resume(
        runId,
        `recover:${runId}:resume:${d.hash(calls.map((call) => ({ id: call.call.id, status: call.status, approval: call.approval ?? null })))}` as CommandId,
      );
    } catch (error) {
      if (
        !schedule ||
        !(error instanceof RuntimeError) ||
        !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code) ||
        (await d.state.run(runId)).status === 'paused'
      )
        throw error;
    }
  }
}
