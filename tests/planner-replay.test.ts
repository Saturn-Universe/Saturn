import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  CommandId,
  EventId,
  EventIntent,
  EventPosition,
  HostCommand,
  MessageId,
  RunConfig,
  RunId,
  RunProgressPage,
  SessionId,
  ToolExecution,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { createLiveText, runProgress } from '../apps/runtime-host/src/progress.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

afterEach(() => vi.unstubAllEnvs());

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

it('replays historical planner and run.search.* events cleanly in SQLite projections', async () => {
  const dir = await mkdtemp(path.resolve('.tmp/v01-history-replay-'));
  const store = await openSqliteStore({
    filename: path.join(dir, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  try {
    const workspaceId = 'w-hist' as WorkspaceId;
    const sessionId = 's-hist' as SessionId;
    const mainAgentId = 'a-hist-main' as AgentId;
    const mainAgentSessionId = 'as-hist-main' as AgentSessionId;
    const plannerAgentId = 'a-hist-plan' as AgentId;
    const plannerAgentSessionId = 'as-hist-plan' as AgentSessionId;
    const branchAgentId = 'a-hist-b1' as AgentId;
    const branchAgentSessionId = 'as-hist-b1' as AgentSessionId;
    const runId = 'r-hist' as RunId;
    const turnId = 't-hist' as TurnId;
    const msgId = 'm-hist' as MessageId;
    const time = '2026-11-10T00:00:00.000Z';

    const cfg: RunConfig = {
      modeRef: 'm1',
      planner: { mode: 'auto', search: { mode: 'selective', isolation: 'readonly' } },
      search: { mode: 'selective', isolation: 'isolated' },
      model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
      policyVersion: '1',
      toolSetVersion: '4',
      limits: {
        maxModelAttempts: 10,
        maxToolCalls: 10,
        maxSteps: 10,
        maxTotalTokens: 10000,
        wallTimeMs: 60000,
        modelTimeoutMs: 10000,
        toolTimeoutMs: 10000,
        maxParallelTools: 2,
      },
      retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
      responses: { storage: 'local_stateless' },
    };

    const makeEvent = <T extends EventIntent['type']>(
      type: T,
      scope: EventIntent['scope'],
      payload: Extract<EventIntent, { type: T }>['payload'],
    ): EventIntent =>
      ({
        id: randomUUID() as EventId,
        type,
        eventVersion: 1,
        scope,
        occurredAt: time,
        causationId: null,
        payload,
      }) as EventIntent;

    const sessionScope = { kind: 'session' as const, workspaceId, sessionId };
    const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
    const mainScope = {
      kind: 'agent_session' as const,
      workspaceId,
      sessionId,
      agentId: mainAgentId,
      agentSessionId: mainAgentSessionId,
    };

    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('hist'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'workspace', id: workspaceId }, lastSeq: 0 },
        { stream: { kind: 'session', id: sessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: mainAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: plannerAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: branchAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'run', id: runId }, lastSeq: 0 },
      ],
      events: [
        makeEvent(
          'workspace.created',
          { kind: 'workspace', workspaceId },
          {
            workspace: { id: workspaceId, rootUri: pathToFileURL(dir).href, status: 'open', createdAt: time },
          },
        ),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: mainAgentId,
              workspaceId,
              role: 'main',
              defaultScope: 'session',
              modeRef: 'm1',
              createdAt: time,
            },
          },
        ),
        makeEvent('session.created', sessionScope, {
          session: { id: sessionId, workspaceId, title: 'Hist', status: 'open', createdAt: time },
        }),
        makeEvent('agent_session.created', mainScope, {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: time,
          },
        }),
        makeEvent('session.agent.bound', sessionScope, {
          binding: { sessionId, agentId: mainAgentId, agentSessionId: mainAgentSessionId, role: 'main' },
        }),
        makeEvent('run.created', runScope, {
          runId,
          inputMessageId: msgId,
          workingDirectoryUri: pathToFileURL(dir).href,
        }),
        makeEvent('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId: mainAgentId,
            agentSessionId: mainAgentSessionId,
            role: 'main',
            config: cfg,
          },
        }),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: plannerAgentId,
              workspaceId,
              role: 'specialist',
              defaultScope: 'run',
              modeRef: 'planner@1',
              createdAt: time,
            },
          },
        ),
        makeEvent(
          'agent_session.created',
          {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: plannerAgentId,
            agentSessionId: plannerAgentSessionId,
          },
          {
            agentSession: {
              id: plannerAgentSessionId,
              workspaceId,
              agentId: plannerAgentId,
              owner: { scope: 'run', sessionId, runId },
              status: 'open',
              createdAt: time,
            },
          },
        ),
        makeEvent('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId: plannerAgentId,
            agentSessionId: plannerAgentSessionId,
            role: 'worker',
            config: { ...cfg, modeRef: 'planner@1' },
          },
        }),
        makeEvent('turn.queued', { ...mainScope, runId }, { turnId, ordinal: 1, inputMessageId: msgId }),
        makeEvent(
          'message.user.added',
          { ...mainScope, runId },
          {
            message: {
              id: msgId,
              agentSessionId: mainAgentSessionId,
              runId,
              turnId,
              role: 'user',
              content: [{ type: 'text', text: 'historical prompt' }],
            },
          },
        ),
        makeEvent('run.started', runScope, { startedAt: time }),
      ],
    });

    const live = createLiveText();
    const progress = async (reader = store) =>
      (await runProgress(
        reader,
        {
          type: 'run.progress',
          runId,
          after: await reader.head(),
          limit: 100,
        },
        live,
      )) as unknown as RunProgressPage;
    live.update(
      {
        ...runScope,
        agentId: plannerAgentId,
        agentSessionId: plannerAgentSessionId,
        turnId,
        inputMessageId: msgId,
      },
      { phase: 'thinking' },
    );
    live.update(
      {
        ...runScope,
        agentId: branchAgentId,
        agentSessionId: branchAgentSessionId,
        turnId,
        inputMessageId: msgId,
      },
      { phase: 'thinking' },
    );
    const before = await progress();
    expect(before.liveAgents?.planner?.agentSessionId).toBe(plannerAgentSessionId);
    expect(before.liveAgents?.b1).toBeUndefined();
    const cached = await store.progressState(runId);
    expect((await store.progressState(runId, cached.members?.revision)).members).toBeUndefined();

    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('hist-plan-search'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'workspace', id: workspaceId }, lastSeq: 3 },
        { stream: { kind: 'agent_session', id: branchAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'run', id: runId }, lastSeq: 4 },
      ],
      events: [
        makeEvent('run.team.planned', runScope, {
          plannerAgentSessionId,
          decision: 'single',
          reason: 'Historical single plan',
          fallback: false,
        }),
        makeEvent('run.search.started', runScope, {
          searchId: 'main-b1',
          trigger: 'consecutive_failures',
          anchorAgentSessionId: mainAgentSessionId,
          goal: 'Historical search',
          isolation: 'readonly',
          maxRollouts: 2,
          branchFactor: 2,
          maxDepth: 1,
          concurrency: 2,
        }),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: branchAgentId,
              workspaceId,
              role: 'specialist',
              defaultScope: 'run',
              modeRef: 'm1',
              createdAt: time,
            },
          },
        ),
        makeEvent(
          'agent_session.created',
          {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: branchAgentId,
            agentSessionId: branchAgentSessionId,
          },
          {
            agentSession: {
              id: branchAgentSessionId,
              workspaceId,
              agentId: branchAgentId,
              owner: { scope: 'run', sessionId, runId },
              status: 'open',
              createdAt: time,
            },
          },
        ),
        makeEvent('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId: branchAgentId,
            agentSessionId: branchAgentSessionId,
            role: 'worker',
            searchBranchId: 'b1',
            config: cfg,
          },
        }),
        makeEvent('run.search.branch.created', runScope, {
          searchId: 'main-b1',
          branchId: 'b1',
          parentBranchId: null,
          depth: 1,
          mode: 'wider',
          hypothesis: 'Try A',
          strategy: 'Inspect',
          agentSessionId: branchAgentSessionId,
          workspaceKind: 'shared_readonly',
          degradedToReadonly: true,
        }),
        makeEvent('run.search.branch.evaluated', runScope, {
          searchId: 'main-b1',
          branchId: 'b1',
          softScore: 0.9,
          combinedScore: 0.9,
          verdict: 'solved',
          summary: 'Solved',
        }),
        makeEvent('run.search.converged', runScope, {
          searchId: 'main-b1',
          winnerBranchId: 'b1',
          outcome: 'solved',
          winnerSummary: 'Solved',
          mergedReflections: [],
        }),
      ],
    });

    expect((await progress()).liveAgents?.b1?.agentSessionId).toBe(branchAgentSessionId);
    await store.rebuild();
    const team = await store.stateReader.team!(runId);
    expect(team?.plan?.decision).toBe('single');
    const searches = await store.stateReader.searches!(runId);
    expect(searches).toHaveLength(1);
    expect(searches[0]?.status).toBe('solved');
    await store.close();
    const reopened = await openSqliteStore({
      filename: path.join(dir, 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    try {
      expect((await progress(reopened)).liveAgents?.b1?.agentSessionId).toBe(branchAgentSessionId);
    } finally {
      await reopened.close();
    }
  } finally {
    await store.close();
  }
});

// Two probes may each need a wait for output and one more to observe process exit.
const maxProbeReads = 2;
const scenarioModelAttempts = 12;
type FixtureInput = { type: string; call_id?: string; output?: string };
type ProbeView = {
  process_id: string;
  status: string;
  exit_code: number | null;
  next_stdout_offset: number;
  next_stderr_offset: number;
  stdout: string;
};

function nextProbe(input: readonly FixtureInput[], id: string, marker: string) {
  const outputs = input.filter(
    (item) =>
      item.type === 'function_call_output' &&
      (item.call_id === id || item.call_id?.startsWith(`${id}-read-`)),
  );
  const latest = outputs.at(-1);
  if (!latest) return callItem('shell', JSON.stringify({ command: `echo ${marker}`, yield_ms: 0 }), id);
  // A successful shell call can return a running handle, not the command's exit status.
  const result = JSON.parse(latest.output!) as { status: string; data?: ProbeView };
  const data = result.data;
  if (result.status === 'success' && data?.status === 'running' && outputs.length <= maxProbeReads) {
    const args = {
      process_id: data.process_id,
      stdout_offset: data.next_stdout_offset,
      stderr_offset: data.next_stderr_offset,
      wait_ms: 6000,
    };
    return callItem('read_process', JSON.stringify(args), `${id}-read-${outputs.length}`);
  }
  if (result.status !== 'success' || data?.status !== 'exited' || data.exit_code !== 0)
    return textItem(`Probe ${id} did not exit successfully.`, 'final_answer', 'probe-failed');
  return undefined;
}

it('follows the original process cursor without starting the same planner probe again', () => {
  const output = (call_id: string, status: string, exit_code: number | null, offset: number) => ({
    type: 'function_call_output',
    call_id,
    output: JSON.stringify({
      status: 'success',
      data: {
        status,
        exit_code,
        process_id: 'fixture-process',
        next_stdout_offset: offset,
        next_stderr_offset: 0,
      },
    }),
  });
  const started = output('probe', 'running', null, 7);
  const read = output('probe-read-1', 'running', null, 10);
  const next = nextProbe([started, read], 'probe', 'HEADER_CHECK_OK');
  expect(next).toMatchObject({ name: 'read_process', call_id: 'probe-read-2' });
  expect(JSON.parse(String(next?.arguments))).toMatchObject({
    process_id: 'fixture-process',
    stdout_offset: 10,
    stderr_offset: 0,
  });
  expect(
    nextProbe([started, read, output('probe-read-2', 'exited', 0, 10)], 'probe', 'HEADER_CHECK_OK'),
  ).toBeUndefined();
});

it.each([
  { name: 'enabled', search: { mode: 'selective', triggers: ['stagnation'] }, expected: true },
  { name: 'from TOML defaults', search: undefined, expected: true },
  { name: 'off', search: { mode: 'off' }, expected: false },
  {
    name: 'out of rollouts',
    search: { mode: 'selective', triggers: ['stagnation'], maxRollouts: 1 },
    expected: false,
  },
  {
    name: 'out of token budget',
    search: { mode: 'selective', triggers: ['stagnation'], maxBudgetRatio: 0.000001 },
    maxTotalTokens: 100_000,
    expected: false,
  },
  {
    name: 'after two partial results with successful probes',
    search: { mode: 'selective', triggers: ['stagnation'] },
    semantic: true,
    expected: true,
  },
  {
    name: 'after two partial results with no search budget',
    search: { mode: 'selective', triggers: ['stagnation'], maxRollouts: 1 },
    semantic: true,
    expected: false,
  },
] satisfies {
  name: string;
  search?: RunConfig['search'] | undefined;
  maxTotalTokens?: number;
  semantic?: boolean;
  expected: boolean;
}[])(
  'handles a stalled main Turn with Selective ToT $name',
  async ({ search, expected, maxTotalTokens, semantic }) => {
    const seenToolNames: string[][] = [];
    const branchToolNames: string[][] = [];
    let continuationCombined = false;
    let usedLinearFallback = false;
    const fixture = await modelFixture((body) => {
      const tools = Array.isArray(body.tools) ? (body.tools as { name: string }[]).map((t) => t.name) : [];
      const input = body.input as FixtureInput[];
      const joined = JSON.stringify(input);
      const respond = (text: string, id: string) => ({
        response: nativeResponse([textItem(text, 'final_answer', id)]),
      });
      const inspect = (file: string, id: string) => ({
        response: nativeResponse([callItem('read_file', JSON.stringify({ path: file }), id)]),
      });
      if (joined.includes('Search goal:') && !joined.includes('Selective tree search')) {
        branchToolNames.push(tools);
        expect(joined).not.toContain('OLD SPECULATION');
        if (joined.includes('Branch b1')) {
          if (!input.some((item) => item.call_id === 'branch-read' && item.type === 'function_call_output'))
            return inspect('parser.txt', 'branch-read');
          return respond('WINNING EVIDENCE: the parser fixture uses a different delimiter.', 'branch-winner');
        }
        return respond('DEAD END: the alternative hypothesis failed.', 'branch-dead-end');
      }
      seenToolNames.push(tools);
      if (joined.includes('Selective tree search')) {
        continuationCombined = joined.includes('WINNING EVIDENCE') && joined.includes('DEAD END');
        return respond('Completed with verified evidence.', 'search-followup');
      }
      if (semantic) {
        if (joined.includes('Pivot protocol')) {
          usedLinearFallback = joined.includes('Your previous response reported a partial result');
          return respond('Completed after the linear verification reminder.', 'linear-completed');
        }
        const continued = joined.includes('OLD SPECULATION');
        const next = continued
          ? nextProbe(input, 'continued-probe', 'DELIMITER_CHECK_OK')
          : nextProbe(input, 'initial-probe', 'HEADER_CHECK_OK');
        if (next) return { response: nativeResponse([next]) };
        return continued
          ? respond('The delimiter check is still a partial result only.', 'continued-partial')
          : respond('OLD SPECULATION: The header check is a partial result only.', 'initial-partial');
      }
      if (joined.includes('OLD SPECULATION'))
        return respond('No additional changes were made.', 'linear-followup');
      if (!input.some((item) => item.call_id === 'initial-read' && item.type === 'function_call_output'))
        return inspect('parser.txt', 'initial-read');
      return respond('OLD SPECULATION: I need to further investigate the parser.', 'initial-final');
    });

    const root = await mkdtemp(path.resolve('.tmp/v01-no-tot-'));
    const home = await mkdtemp(path.resolve('.tmp/v01-no-tot-home-'));
    vi.stubEnv('SATURN_HOME', home);
    vi.stubEnv('SATURN_V01_NOTOT_KEY', 'synthetic-no-tot-key');

    await mkdir(path.join(root, '.saturn'), { recursive: true });
    const catalog = parseProviderCatalog({
      version: 1,
      default_profile: 'main',
      workspace_tools: true,
      run_defaults: {
        planner: 'auto',
        search: 'selective',
        // Preserve the original model budget for the scenario after transport-only process polls.
        max_model_attempts: scenarioModelAttempts + (semantic ? 2 * maxProbeReads : 0),
        ...(maxTotalTokens === undefined ? {} : { max_total_tokens: maxTotalTokens }),
      },
      profiles: {
        main: {
          provider_id: 'main-provider',
          revision: '1',
          codec_version: 1,
          base_url: fixture.baseURL,
          model_id: 'fixed',
          credential_ref: 'env:SATURN_V01_NOTOT_KEY',
          capabilities: fixture.profile.models.fixed,
        },
      },
    });
    await writeFile(path.join(root, '.saturn/config.toml'), formatProviderCatalog(catalog));
    await writeFile(path.join(root, 'parser.txt'), 'Pipe-delimited parser fixture');

    const store = await openSqliteStore({
      filename: path.join(workspaceDataDir(root), 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    const host = await composeRuntime(store, root);
    const send = (command: HostCommand) =>
      host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command,
      });

    try {
      const ws = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
        workspaceId: WorkspaceId;
      };
      const sess = (await send({
        type: 'session.create',
        workspaceId: ws.workspaceId,
        title: 'no-tot',
      })) as { sessionId: SessionId };
      const { runId } = (await send({
        type: 'run.submit',
        input: {
          workspaceId: ws.workspaceId,
          sessionId: sess.sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Determine why parsing fails.' }],
          ...(search ? { config: { search } } : {}),
        },
      })) as { runId: RunId };

      await expect
        .poll(async () => (await store.stateReader.run(runId)).status, { timeout: 15000 })
        .toBe('completed');

      expect(seenToolNames[0]).toContain('spawn_team');
      expect(seenToolNames[0]).not.toContain('todo_write');
      expect(seenToolNames[0]).not.toContain('explore_hypotheses');
      const searches = await store.stateReader.searches!(runId);
      if (semantic) {
        const details = (await send({ type: 'run.query', runId })) as unknown as {
          tools: ToolExecution[];
        };
        const probes = details.tools.filter(({ call }) => call.toolName === 'shell');
        expect(probes.map(({ call }) => call.providerCallId)).toEqual(['initial-probe', 'continued-probe']);
        for (const [index, probe] of probes.entries()) {
          const reads = details.tools.filter(
            ({ call }) =>
              call.toolName === 'read_process' &&
              call.providerCallId.startsWith(`${probe.call.providerCallId}-read-`),
          );
          const observations = [probe, ...reads].map(({ result }) => result?.outcome);
          const views = observations.map((outcome) => outcome?.data as ProbeView | undefined);
          const processId = views[0]?.process_id;
          expect(processId).toEqual(expect.any(String));
          for (const outcome of observations)
            expect(outcome).toMatchObject({ status: 'success', data: { process_id: processId } });
          expect(observations.at(-1)).toMatchObject({ data: { status: 'exited', exit_code: 0 } });
          if (!reads.length) expect(observations[0]).toMatchObject({ data: { exitCode: 0 } });
          expect(views.map((view) => view?.stdout).join('')).toContain(
            index === 0 ? 'HEADER_CHECK_OK' : 'DELIMITER_CHECK_OK',
          );
        }
        const pollCount = details.tools.filter(({ call }) => call.toolName === 'read_process').length;
        expect((await store.stateReader.run(runId)).modelAttempts - pollCount).toBeLessThanOrEqual(
          scenarioModelAttempts,
        );
        expect(probes[0]!.call.arguments).not.toEqual(probes[1]!.call.arguments);
        expect(usedLinearFallback).toBe(!expected);
        if (expected) expect(searches[0]?.searchId).toBe('execution-t2');
      }
      if (expected) {
        expect(searches).toEqual([
          expect.objectContaining({
            trigger: 'stagnation',
            isolation: 'readonly',
            winnerSummary: expect.stringContaining('WINNING EVIDENCE'),
            mergedReflections: expect.arrayContaining([expect.stringContaining('DEAD END')]),
            branches: [
              expect.objectContaining({ branchId: 'b1', workspaceKind: 'shared_readonly' }),
              expect.objectContaining({ branchId: 'b2', workspaceKind: 'shared_readonly' }),
              expect.objectContaining({ branchId: 'b3', parentBranchId: 'b1', depth: 2 }),
            ],
          }),
        ]);
        expect(continuationCombined).toBe(true);
        expect(branchToolNames.length).toBeGreaterThanOrEqual(2);
        for (const names of branchToolNames) {
          expect(names).toContain('read_file');
          for (const name of ['spawn_team', 'apply_patch', 'run_process', 'shell', 'write_file'])
            expect(names).not.toContain(name);
        }
      } else {
        expect(searches).toEqual([]);
        expect(branchToolNames).toEqual([]);
      }

      const searchEvents: string[] = [];
      let after = '0' as EventPosition;
      for (;;) {
        const page = (await send({
          type: 'run.progress',
          runId,
          after,
          limit: 100,
        })) as unknown as RunProgressPage;
        searchEvents.push(...page.events.map((e) => e.type).filter((type) => type.startsWith('run.search.')));
        if (!page.hasMore) break;
        expect(BigInt(page.cursor)).toBeGreaterThan(BigInt(after));
        after = page.cursor;
      }
      if (expected) expect(searchEvents).toContain('run.search.converged');
      else expect(searchEvents).toEqual([]);
    } finally {
      await host.close();
      await store.close();
      await fixture.close();
    }
  },
  20000,
);
