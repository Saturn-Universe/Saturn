import { describe, expect, it } from 'vitest';
import type { ToolContext } from '@saturn-universe/core';
import {
  createSpawnTeamTool,
  createTeamNotifyParentTool,
  createTeamSteerMemberTool,
  teamSteerMemberToolName,
  Registry,
  spawnTeamToolName,
  teamNotifyParentToolName,
} from '../src/index.js';

const dummyContext = {} as ToolContext;

it('validates team_steer_member input and returns the runtime acceptance status', async () => {
  const { definition, handler } = createTeamSteerMemberTool(async (ctx, memberId, message) => {
    expect(ctx).toBe(dummyContext);
    expect(memberId).toBe('worker');
    expect(message).toBe('Use the new target');
    return { status: 'accepted', message: 'Steering accepted.' };
  });
  const registry = new Registry('1');
  registry.register(definition, handler);

  const input = { memberId: 'worker', message: ' Use the new target ' };
  expect(registry.validateInput(teamSteerMemberToolName, '1', input)).toBe(true);
  expect(registry.validateInput(teamSteerMemberToolName, '1', { ...input, reason: 'extra' })).toBe(false);
  await expect(handler.invoke(input, dummyContext)).resolves.toMatchObject({
    effect: 'applied',
    outcome: { data: { status: 'accepted', memberId: 'worker' } },
  });
  await expect(handler.invoke({ ...input, memberId: 'main' }, dummyContext)).resolves.toMatchObject({
    effect: 'none',
    outcome: { status: 'error', error: { code: 'INVALID_INPUT' } },
  });
});

describe('spawn_team tool', () => {
  it('accepts long assignments without a reason and preserves the frozen schema', async () => {
    const registry = new Registry('1');
    const current = createSpawnTeamTool({ includeWorkSubpath: true });
    const frozen = createSpawnTeamTool({ includeWorkSubpath: true, legacyTaskSchema: true });
    for (const { definition, handler } of [current, frozen]) registry.register(definition, handler);
    const task = 'Review '.repeat(1500) + 'end';
    const input = { members: [{ id: 'review', task }] };
    expect(registry.validateInput(spawnTeamToolName, '5', { ...input, reason: 'Review' })).toBe(false);
    expect(registry.validateInput(spawnTeamToolName, '9', input)).toBe(true);
    await expect(current.handler.invoke(input, dummyContext)).resolves.toMatchObject({
      outcome: {
        status: 'success',
        data: {
          reason: 'Delegate to 1 worker(s) from main',
          team: { members: [{ id: 'review', parent: 'main', task }] },
        },
      },
    });
  });

  it('accepts v1 schema input without workSubpath for a coordinator', async () => {
    const { definition, handler } = createSpawnTeamTool({
      legacyLimits: true,
      resolveCaller: async () => ({ memberId: 'main', depth: 0, maxDepth: 2, modeRef: 'review@1' }),
    });
    const registry = new Registry('1');
    registry.register(definition, handler);
    const input = { reason: 'Delegate a task', members: [{ id: 'worker', parent: 'main', task: 'Work' }] };

    expect(registry.validateInput(spawnTeamToolName, '1', input)).toBe(true);
    expect(await handler.invoke(input, dummyContext)).toMatchObject({ outcome: { status: 'success' } });
  });

  it.each([
    { version: '1', memberId: 'main', depth: 0, includeWorkSubpath: false },
    { version: '2', memberId: 'delegate', depth: 1, includeWorkSubpath: true },
  ])(
    'returns recoverable Run admission errors for v$version',
    async ({ version, memberId, depth, includeWorkSubpath }) => {
      const { definition, handler } = createSpawnTeamTool({
        legacyLimits: true,
        includeWorkSubpath,
        resolveCaller: async () => ({
          memberId,
          depth,
          maxDepth: 2,
          historicalMemberIds: new Set(['finished', 'delegate']),
          maxRunWorkers: 3,
        }),
      });
      expect(definition.version).toBe(version);
      const spawn = (...ids: string[]) =>
        handler.invoke(
          { reason: 'Delegate work', members: ids.map((id) => ({ id, parent: memberId, task: 'Review' })) },
          dummyContext,
        );
      const invalid = (message: string) => ({
        effect: 'none',
        outcome: {
          status: 'error',
          error: { code: 'INVALID_TEAM_CONFIG', message, retryable: false },
        },
      });

      for (const ids of [['finished'], ['finished', 'new-worker']]) {
        await expect(spawn(...ids)).resolves.toEqual(
          invalid('spawn_team reused member ID "finished". Choose an unused member ID.'),
        );
      }
      await expect(spawn('new-worker', 'extra-worker')).resolves.toEqual(
        invalid('spawn_team exceeded the Run limit of 3 workers. Remaining worker slots: 1.'),
      );
      await expect(spawn('new-worker')).resolves.toMatchObject({ outcome: { status: 'success' } });
    },
  );

  it('registers with strict JSON schema, expected definition metadata, and spawns valid teams', async () => {
    const binding = createSpawnTeamTool({ legacyLimits: true });
    expect(binding.definition).toMatchObject({
      name: spawnTeamToolName,
      version: '1',
      effects: 'read',
      concurrency: 'serial_per_run',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      timeoutMs: 10000,
    });
    expect(binding.definition.description).toContain('single-file, single-binary');
    expect(binding.definition.description).toContain('2+ time-consuming, independent modules or subsystems');
    expect(binding.definition.description).toContain('End your turn immediately');

    const registry = new Registry('4', ['4']);
    registry.register(binding.definition, binding.handler, ['4']);

    expect(
      registry.validateInput(spawnTeamToolName, '1', {
        reason: 'Parallelizable modules',
        concurrency: 2,
        members: [
          { id: 'worker-a', parent: 'main', task: 'Do A' },
          { id: 'worker-b', parent: 'main', task: 'Do B' },
        ],
      }),
    ).toBe(true);
    expect(
      registry.validateInput(spawnTeamToolName, '1', {
        reason: 'Missing members',
        members: [],
      }),
    ).toBe(false);
    expect(
      registry.validateInput(spawnTeamToolName, '1', {
        reason: 'Extra field',
        members: [{ id: 'a', parent: 'main', task: 'Do A' }],
        extra: true,
      }),
    ).toBe(false);
    expect(
      registry.validateInput(spawnTeamToolName, '1', {
        reason: 'Invalid concurrency',
        concurrency: 17,
        members: [{ id: 'a', parent: 'main', task: 'Do A' }],
      }),
    ).toBe(false);

    const withConcurrency = await binding.handler.invoke(
      {
        reason: '  Independent backend and frontend fixes  ',
        concurrency: 2,
        members: [
          { id: 'backend', parent: 'main', task: 'Fix API handler' },
          { id: 'frontend', parent: 'main', task: 'Fix UI form' },
        ],
      },
      dummyContext,
    );
    expect(withConcurrency).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        data: {
          kind: 'spawn_team',
          reason: 'Independent backend and frontend fixes',
          team: {
            concurrency: 2,
            members: [
              { id: 'backend', parent: 'main', task: 'Fix API handler' },
              { id: 'frontend', parent: 'main', task: 'Fix UI form' },
            ],
          },
        },
      },
    });

    const withoutConcurrency = await binding.handler.invoke(
      {
        reason: 'Two investigators',
        members: [
          { id: 'inv-1', parent: 'main', task: 'Check logs' },
          { id: 'inv-2', parent: 'main', task: 'Check binary' },
        ],
      },
      dummyContext,
    );
    expect(withoutConcurrency.outcome).toMatchObject({
      status: 'success',
      data: {
        kind: 'spawn_team',
        reason: 'Two investigators',
        team: {
          members: [
            { id: 'inv-1', parent: 'main', task: 'Check logs' },
            { id: 'inv-2', parent: 'main', task: 'Check binary' },
          ],
        },
      },
    });
    if (withoutConcurrency.outcome.status === 'success') {
      const data = withoutConcurrency.outcome.data as { team: Record<string, unknown> };
      expect('concurrency' in data.team).toBe(false);
    }
  });

  it('returns RuntimeError codes as non-retryable tool errors on invalid team configs', async () => {
    const { handler } = createSpawnTeamTool();

    const emptyReason = await handler.invoke(
      {
        reason: '   ',
        members: [{ id: 'a', parent: 'main', task: 'Do A' }],
      },
      dummyContext,
    );
    expect(emptyReason).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: { code: 'INVALID_TEAM_CONFIG', message: expect.any(String), retryable: false },
      },
    });

    const emptyMembers = await handler.invoke({ reason: 'ok', members: [] }, dummyContext);
    expect(emptyMembers).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: { code: 'INVALID_TEAM_CONFIG', message: expect.any(String), retryable: false },
      },
    });

    const unknownParent = await handler.invoke(
      {
        reason: 'ok',
        members: [{ id: 'a', parent: 'missing', task: 'Do A' }],
      },
      dummyContext,
    );
    expect(unknownParent).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: {
          code: 'INVALID_TEAM_CONFIG',
          message: expect.stringContaining('unknown parent'),
          retryable: false,
        },
      },
    });

    const duplicateMember = await handler.invoke(
      {
        reason: 'ok',
        members: [
          { id: 'dup', parent: 'main', task: 'Task 1' },
          { id: 'dup', parent: 'main', task: 'Task 2' },
        ],
      },
      dummyContext,
    );
    expect(duplicateMember).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: {
          code: 'INVALID_TEAM_CONFIG',
          message: expect.stringContaining('duplicate'),
          retryable: false,
        },
      },
    });
  });

  it('supports workSubpath in v2 and enforces maxDepth / caller rootId resolution', async () => {
    const v2 = createSpawnTeamTool({
      legacyLimits: true,
      includeSandboxProfile: true,
      includeWorkSubpath: true,
      resolveCaller: async (ctx) =>
        ctx.agentSessionId === 'as_worker_1'
          ? { memberId: 'w1', depth: 1, maxDepth: 2 }
          : ctx.agentSessionId === 'as_leaf_1'
            ? { memberId: 'leaf1', depth: 2, maxDepth: 2 }
            : { memberId: 'main', depth: 0, maxDepth: 2 },
    });

    expect(v2.definition.version).toBe('2');
    const props = v2.definition.inputSchema as {
      properties: { members: { items: { properties: Record<string, unknown> } } };
    };
    expect(props.properties.members.items.properties).toHaveProperty('workSubpath');

    const okSubpath = await v2.handler.invoke(
      {
        reason: 'subpath split',
        members: [{ id: 'w1', parent: 'main', task: 'Handle svc-a', workSubpath: 'services/svc-a/' }],
      },
      { ...dummyContext, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(okSubpath).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        data: {
          kind: 'spawn_team',
          team: {
            members: [{ id: 'w1', parent: 'main', task: 'Handle svc-a', workSubpath: 'services/svc-a/' }],
          },
        },
      },
    });

    const badSubpath = await v2.handler.invoke(
      {
        reason: 'escape attempt',
        members: [{ id: 'w1', parent: 'main', task: 'Escape', workSubpath: '../secrets' }],
      },
      dummyContext,
    );
    expect(badSubpath.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG' },
    });

    const depth1Spawn = await v2.handler.invoke(
      {
        reason: 'delegate leaf task',
        members: [{ id: 'leaf1', parent: 'w1', task: 'Verify leaf1', workSubpath: 'sub' }],
      },
      { ...dummyContext, agentSessionId: 'as_worker_1' as ToolContext['agentSessionId'] },
    );
    expect(depth1Spawn).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        data: {
          kind: 'spawn_team',
          team: {
            rootId: 'w1',
            members: [{ id: 'leaf1', parent: 'w1', task: 'Verify leaf1', workSubpath: 'sub' }],
          },
        },
      },
    });

    const nestedTooDeep = await v2.handler.invoke(
      {
        reason: 'nested grandchild rejected',
        members: [
          { id: 'c1', parent: 'w1', task: 'Child' },
          { id: 'g1', parent: 'c1', task: 'Grandchild' },
        ],
      },
      { ...dummyContext, agentSessionId: 'as_worker_1' as ToolContext['agentSessionId'] },
    );
    expect(nestedTooDeep.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', message: expect.stringContaining('depth') },
    });

    const leafBlocked = await v2.handler.invoke(
      {
        reason: 'leaf cannot spawn',
        members: [{ id: 'x1', parent: 'leaf1', task: 'Too deep' }],
      },
      { ...dummyContext, agentSessionId: 'as_leaf_1' as ToolContext['agentSessionId'] },
    );
    expect(leafBlocked.outcome).toMatchObject({
      status: 'error',
      error: { code: 'TEAM_MAX_DEPTH_EXCEEDED' },
    });
  });

  it('defaults omitted parent to caller and normalizes main aliases', async () => {
    const teamTool = createSpawnTeamTool({
      includeSandboxProfile: true,
      includeWorkSubpath: true,
      resolveCaller: async (ctx) =>
        ctx.agentSessionId === 'as_worker_1'
          ? { memberId: 'w1', depth: 1, maxDepth: 2, modeRef: 'review@1' }
          : { memberId: 'main', depth: 0, maxDepth: 2, modeRef: 'review@1' },
    });

    const registry = new Registry('8', ['8']);
    registry.register(teamTool.definition, teamTool.handler, ['8']);
    expect(
      registry.validateInput(spawnTeamToolName, teamTool.definition.version, {
        reason: 'omitted parent is valid in schema',
        members: [{ id: 'w1', task: 'Solve task_01', workSubpath: 'task_01' }],
      }),
    ).toBe(true);

    // Main omits parent or uses coordinator/root/self aliases -> normalized to 'main'
    const normalizedMain = await teamTool.handler.invoke(
      {
        reason: 'dispatch project tasks',
        members: [
          { id: 'w1', task: 'Solve 1', workSubpath: 'task_01' },
          { id: 'w2', parent: 'coordinator', task: 'Solve 2', workSubpath: 'task_02' },
          { id: 'w3', parent: 'root', task: 'Solve 3', workSubpath: 'task_03' },
          { id: 'w4', parent: 'self', task: 'Solve 4', workSubpath: 'task_04' },
        ],
      },
      { ...dummyContext, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(normalizedMain.outcome).toMatchObject({
      status: 'success',
      data: {
        team: {
          members: [
            { id: 'w1', parent: 'main', workSubpath: 'task_01' },
            { id: 'w2', parent: 'main', workSubpath: 'task_02' },
            { id: 'w3', parent: 'main', workSubpath: 'task_03' },
            { id: 'w4', parent: 'main', workSubpath: 'task_04' },
          ],
        },
      },
    });

    // Depth-1 worker omits both parent and workSubpath -> succeeds and defaults parent to 'w1'
    const helperSpawn = await teamTool.handler.invoke(
      {
        reason: 'spawn helper',
        members: [{ id: 'h1', task: 'Assist w1' }],
      },
      { ...dummyContext, agentSessionId: 'as_worker_1' as ToolContext['agentSessionId'] },
    );
    expect(helperSpawn.outcome).toMatchObject({
      status: 'success',
      data: {
        team: {
          rootId: 'w1',
          members: [{ id: 'h1', parent: 'w1', task: 'Assist w1' }],
        },
      },
    });
  });

  it('allows Depth-1 workers to send team_notify_parent updates and rejects main or Depth-2 helpers', async () => {
    const delivered: unknown[] = [];
    const notifyTool = createTeamNotifyParentTool({
      resolveCaller: async (ctx) => {
        if (ctx.agentSessionId === 'as_main') return { memberId: 'main', parentId: null, depth: 0 };
        if (ctx.agentSessionId === 'as_d2') return { memberId: 'h1', parentId: 'w1', depth: 2 };
        return { memberId: 'w1', parentId: 'main', depth: 1 };
      },
      notifyParent: async (delivery) => {
        delivered.push(delivery);
      },
    });
    expect(notifyTool.definition.name).toBe(teamNotifyParentToolName);

    const registry = new Registry('4', ['4']);
    registry.register(notifyTool.definition, notifyTool.handler, ['4']);
    expect(registry.validateInput(teamNotifyParentToolName, '1', { message: 'Found libc leak' })).toBe(true);
    expect(
      registry.validateInput(teamNotifyParentToolName, '1', { message: 'Quota hit', kind: 'quota' }),
    ).toBe(true);
    expect(registry.validateInput(teamNotifyParentToolName, '1', { message: '' })).toBe(false);

    const workerCtx = {
      runId: 'run-1',
      agentSessionId: 'as_d1',
      executionKey: 'exec-1',
      attemptId: 'att-1',
    } as unknown as ToolContext;
    const ok = await notifyTool.handler.invoke(
      { message: 'Found offset 0x48', kind: 'milestone' },
      workerCtx,
    );
    expect(ok).toMatchObject({
      effect: 'applied',
      outcome: {
        status: 'success',
        data: {
          kind: 'team_notify_parent',
          from: 'w1',
          to: 'main',
          messageId: 'notify:exec-1',
          notificationKind: 'milestone',
        },
      },
    });
    expect(delivered).toEqual([
      {
        runId: 'run-1',
        from: 'w1',
        to: 'main',
        messageId: 'notify:exec-1',
        text: '[milestone] Found offset 0x48',
        kind: 'milestone',
      },
    ]);

    const mainRes = await notifyTool.handler.invoke(
      { message: 'Should fail' },
      { ...workerCtx, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(mainRes.outcome).toMatchObject({ status: 'error', error: { code: 'TEAM_NOTIFY_FORBIDDEN' } });

    const helperRes = await notifyTool.handler.invoke(
      { message: 'Should fail too' },
      { ...workerCtx, agentSessionId: 'as_d2' as ToolContext['agentSessionId'] },
    );
    expect(helperRes.outcome).toMatchObject({ status: 'error', error: { code: 'TEAM_NOTIFY_FORBIDDEN' } });
  });

  it('enforces maxActiveDepth1 slots and clamps concurrency to maxConcurrentWorkers', async () => {
    let activeDepth1Count = 1;
    const boundedTool = createSpawnTeamTool({
      includeWorkSubpath: true,
      resolveCaller: async () => ({
        memberId: 'main',
        depth: 0,
        maxDepth: 2,
        modeRef: 'review@1',
        maxActiveDepth1: 3,
        activeDepth1Count,
        maxConcurrentWorkers: 4,
      }),
    });

    // 1 active + 3 requested = 4 > maxActiveDepth1 (3) -> rejected
    const overSlot = await boundedTool.handler.invoke(
      {
        reason: 'Too many active challenges',
        members: [
          { id: 'c2', task: 'Solve c2', workSubpath: 'c2' },
          { id: 'c3', task: 'Solve c3', workSubpath: 'c3' },
          { id: 'c4', task: 'Solve c4', workSubpath: 'c4' },
        ],
      },
      { ...dummyContext, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(overSlot.outcome).toMatchObject({
      status: 'error',
      error: {
        code: 'INVALID_TEAM_CONFIG',
        message: expect.stringContaining('2 slot(s) available'),
      },
    });

    // 1 active + 2 requested = 3 <= maxActiveDepth1 (3) -> allowed, and concurrency clamped to 4
    const withinSlot = await boundedTool.handler.invoke(
      {
        reason: 'Two challenges fit remaining slots',
        concurrency: 9,
        members: [
          { id: 'c2', task: 'Solve c2', workSubpath: 'c2' },
          { id: 'c3', task: 'Solve c3', workSubpath: 'c3' },
        ],
      },
      { ...dummyContext, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(withinSlot.outcome).toMatchObject({
      status: 'success',
      data: {
        team: {
          concurrency: 4,
          members: [
            { id: 'c2', parent: 'main', workSubpath: 'c2' },
            { id: 'c3', parent: 'main', workSubpath: 'c3' },
          ],
        },
      },
    });

    activeDepth1Count = 3;
    const fullSlots = await boundedTool.handler.invoke(
      {
        reason: 'Zero slots left',
        members: [{ id: 'c5', task: 'Solve c5', workSubpath: 'c5' }],
      },
      { ...dummyContext, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(fullSlots.outcome).toMatchObject({
      status: 'error',
      error: {
        code: 'INVALID_TEAM_CONFIG',
        message: expect.stringContaining('0 slot(s) available'),
      },
    });
  });

  it('admits large spawns under Mode limits and caps unconfigured concurrency at four', async () => {
    const input = {
      reason: 'Run a worker for each independent unit',
      concurrency: 32,
      members: Array.from({ length: 64 }, (_, index) => ({
        id: `worker-${index}`,
        parent: 'main',
        task: 'Check the assigned unit',
      })),
    };
    const bounded = createSpawnTeamTool({
      resolveCaller: async () => ({
        memberId: 'main',
        depth: 0,
        maxDepth: 2,
        maxActiveDepth1: 64,
        maxConcurrentWorkers: 64,
      }),
    });
    const registry = new Registry('1');
    registry.register(bounded.definition, bounded.handler);
    expect(registry.validateInput(spawnTeamToolName, bounded.definition.version, input)).toBe(true);
    expect(
      registry.validateInput(spawnTeamToolName, bounded.definition.version, { ...input, concurrency: 1.5 }),
    ).toBe(false);
    await expect(bounded.handler.invoke(input, dummyContext)).resolves.toMatchObject({
      outcome: { status: 'success', data: { team: { concurrency: 32, members: input.members } } },
    });
    const unconfigured = createSpawnTeamTool();
    await expect(unconfigured.handler.invoke(input, dummyContext)).resolves.toMatchObject({
      outcome: { status: 'success', data: { team: { concurrency: 4, members: input.members } } },
    });
  });

  it('leaves omitted concurrency for the scheduler to resolve', async () => {
    const backfillTool = createSpawnTeamTool({
      includeWorkSubpath: true,
      resolveCaller: async () => ({
        memberId: 'main',
        depth: 0,
        maxDepth: 2,
        modeRef: 'review@1',
        maxActiveDepth1: 5,
        activeDepth1Count: 4,
        maxConcurrentWorkers: 9,
      }),
    });

    const res = await backfillTool.handler.invoke(
      {
        reason: 'Backfill one slot',
        members: [{ id: 'w2-re-maze', task: 'Solve maze', workSubpath: 'project-20' }],
      },
      { ...dummyContext, agentSessionId: 'as_main' as ToolContext['agentSessionId'] },
    );
    expect(res.outcome).not.toHaveProperty('data.team.concurrency');
    expect(res.outcome).toMatchObject({
      status: 'success',
      data: {
        team: {
          members: [{ id: 'w2-re-maze', parent: 'main', workSubpath: 'project-20' }],
        },
      },
    });
  });
});

it.each([
  ['missing', 'container', undefined, undefined, false],
  ['empty', 'container', '  ', undefined, false],
  ['escape', 'container', '../other', undefined, false],
  ['inherited', 'container', undefined, 'tasks', true],
  ['host', 'host', undefined, undefined, true],
] as const)(
  'checks the resolved worker workspace before child dispatch (%s)',
  async (_label, modeRef, workSubpath, parentPath, allowed) => {
    let dispatches = 0;
    const tool = createSpawnTeamTool({
      includeWorkSubpath: true,
      resolveCaller: async () => ({
        memberId: 'parent',
        depth: 1,
        maxDepth: 2,
        modeRef,
        workSubpath: parentPath,
        requiresWorkspace: (mode) => mode === 'container',
      }),
      spawnWorkerChildren: async () => {
        dispatches++;
        return { status: 'admitted' };
      },
    });
    const result = await tool.handler.invoke(
      {
        reason: 'task',
        members: [
          { id: 'valid', task: 'first', workSubpath: 'tasks/a' },
          { id: 'second', task: 'next', ...(workSubpath === undefined ? {} : { workSubpath }) },
        ],
      },
      dummyContext,
    );
    expect(dispatches).toBe(allowed ? 1 : 0);
    if (!allowed)
      expect(result).toMatchObject({
        effect: 'none',
        outcome: { status: 'error', error: { message: expect.stringContaining('second') } },
      });
  },
);
