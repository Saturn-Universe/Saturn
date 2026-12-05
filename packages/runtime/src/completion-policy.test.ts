import { describe, expect, it } from 'vitest';
import type {
  AgentResult,
  AgentSessionId,
  EventId,
  EventPosition,
  JsonValue,
  MessageId,
  RunCompletionContext,
  RunConfig,
  RunId,
  RunState,
  SessionSurface,
  ToolCallId,
  TurnId,
} from '@saturn-universe/core';
import { createContinuationCompletionPolicy } from './completion-policy.js';

const runId = 'r-1' as RunId;
const agentSessionId = 'as-main' as AgentSessionId;
const turn1 = 't-1' as TurnId;
const turn2 = 't-2' as TurnId;
const turn3 = 't-3' as TurnId;

function makeConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    modeRef: 'm1',
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
    limits: {
      maxModelAttempts: 20,
      maxToolCalls: 20,
      maxSteps: 20,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
    ...overrides,
  };
}

function makeState(overrides: Partial<RunState> = {}): RunState {
  return {
    runId,
    status: 'running',
    lastRunSeq: 5,
    throughPosition: '5' as EventPosition,
    activeTurnIds: [],
    blockedTurnIds: [],
    unresolvedCallIds: [],
    modelAttempts: 2,
    toolCallsStarted: 1,
    stepsStarted: 2,
    chargedUsage: { inputTokens: 1000, outputTokens: 200, accuracy: 'reported' },
    reservedTokens: 0,
    deadlineAt: new Date(100_000 + 60_000).toISOString(),
    ...overrides,
  };
}

function makeResult(turnId: TurnId): AgentResult {
  return {
    status: 'completed',
    turnId,
    finalMessageId: `msg-${turnId}` as MessageId,
    usage: { inputTokens: 1000, outputTokens: 200, accuracy: 'reported' },
  };
}

function makeSurface(items: SessionSurface['items']): SessionSurface {
  return {
    agentSessionId,
    projectionVersion: 2,
    lastStreamSeq: items.length,
    throughPosition: String(items.length) as EventPosition,
    generation: 1,
    groups: [],
    continuations: [],
    pendingRequestIds: [],
    items,
  };
}

function toolExchange(
  turnId: TurnId,
  seq: number,
  toolName: string,
  args: Record<string, unknown>,
  status: 'success' | 'error' | 'denied' = 'success',
  assistantText = '',
  data?: JsonValue,
  toolText = 'ok',
): SessionSurface['items'] {
  const callId = `tc-${turnId}-${seq}` as ToolCallId;
  const asstId = `m-a-${turnId}-${seq}` as MessageId;
  const toolMsgId = `m-t-${turnId}-${seq}` as MessageId;
  return [
    {
      sourceEventId: `ev-a-${seq}` as EventId,
      orderSeq: seq,
      orderPart: 0,
      active: true,
      message: {
        id: asstId,
        agentSessionId,
        runId,
        turnId,
        role: 'assistant',
        content: assistantText ? [{ type: 'text', text: assistantText }] : [],
        toolCalls: [
          {
            id: callId,
            assistantMessageId: asstId,
            providerCallId: `pc-${seq}`,
            callIndex: 0,
            toolName,
            toolVersion: '1',
            arguments: { kind: 'json', value: args as never },
          },
        ],
      },
    },
    {
      sourceEventId: `ev-t-${seq}` as EventId,
      orderSeq: seq,
      orderPart: 1,
      active: true,
      message: {
        id: toolMsgId,
        agentSessionId,
        runId,
        turnId,
        role: 'tool',
        result: {
          toolCallId: callId,
          effect:
            status === 'success' && (toolName === 'edit_file' || toolName === 'write_file')
              ? 'applied'
              : 'none',
          outcome:
            status === 'success'
              ? {
                  status: 'success',
                  content: [{ type: 'text', text: toolText }],
                  ...(data === undefined ? {} : { data }),
                }
              : { status, error: { code: 'ERR', message: 'failed', retryable: false } },
        },
      },
    },
  ];
}

function finalTextItem(turnId: TurnId, seq: number, text: string): SessionSurface['items'][number] {
  return {
    sourceEventId: `ev-f-${seq}` as EventId,
    orderSeq: seq,
    orderPart: 0,
    active: true,
    message: {
      id: `m-f-${turnId}-${seq}` as MessageId,
      agentSessionId,
      runId,
      turnId,
      role: 'assistant',
      content: [{ type: 'text', text }],
      toolCalls: [],
    },
  };
}

function userItem(turnId: TurnId, seq: number, text: string): SessionSurface['items'][number] {
  return {
    sourceEventId: `ev-u-${seq}` as EventId,
    orderSeq: seq,
    orderPart: 0,
    active: true,
    message: {
      id: `m-u-${turnId}-${seq}` as MessageId,
      agentSessionId,
      runId,
      turnId,
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}

describe('createContinuationCompletionPolicy', () => {
  it.each([
    ['read_process', 'exited'],
    ['read_process', 'running'],
    ['read_process', 'starting'],
    ['read_process', 'unknown'],
    ['shell', 'exited'],
    ['shell', 'running'],
  ] as const)(
    'counts %s as managed-process verification only after exit (%s)',
    async (toolName, processStatus) => {
      const surface = makeSurface([
        userItem(turn1, 1, 'Fix src/app.ts'),
        ...toolExchange(turn1, 2, 'edit_file', { path: 'src/app.ts' }),
        ...toolExchange(turn1, 3, 'start_process', {}, 'success', '', { status: 'running' }),
        ...toolExchange(turn1, 4, toolName, { process_id: 'existing' }, 'success', '', {
          process_id: 'existing',
          status: processStatus,
          exit_code: processStatus === 'exited' ? 0 : null,
        }),
        finalTextItem(turn1, 5, 'Observed verification output.'),
      ]);
      const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface));
      if (processStatus === 'exited') expect(decision).toBe('complete');
      else {
        expect(decision).toMatchObject({ kind: 'continue', reason: 'unverified_edits' });
        if (typeof decision === 'object' && decision.kind === 'continue') {
          expect(decision.input).toContain('read_process');
          expect(decision.input).toContain('do not start a duplicate process');
        }
      }
    },
  );

  it('does not mistake start_process alone for verification', async () => {
    const surface = makeSurface([
      ...toolExchange(turn1, 1, 'write_file', { path: 'src/app.ts' }),
      ...toolExchange(turn1, 2, 'start_process', {}, 'success', '', { status: 'running', exit_code: 0 }),
    ]);
    expect(await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).toMatchObject({
      kind: 'continue',
      reason: 'unverified_edits',
    });
  });

  it('branches on repeated failed verification despite successful inspection between failures', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Fix failing tests'),
      ...toolExchange(turn1, 2, 'read_process', { process_id: 'one' }, 'success', '', {
        status: 'exited',
        exit_code: 1,
      }),
      ...toolExchange(turn1, 3, 'read_file', { path: 'src/app.ts' }),
      ...toolExchange(turn1, 4, 'read_process', { process_id: 'two' }, 'success', '', {
        status: 'exited',
        exit_code: 2,
      }),
    ]);
    await expect(
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, surface, {
          config: makeConfig({ search: { mode: 'selective', triggers: ['consecutive_failures'] } }),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'branch', trigger: 'consecutive_failures', goal: 'Fix failing tests' });
  });
  const policy = createContinuationCompletionPolicy({ now: () => 100_000 });

  const baseContext = (
    turnId: TurnId,
    surface: SessionSurface,
    extra: Partial<RunCompletionContext> = {},
  ): RunCompletionContext => ({
    runId,
    agentSessionId,
    turnId,
    continuationTurnsUsed: 0,
    maxContinuationTurns: 3,
    config: makeConfig(),
    surface,
    ...extra,
  });

  it.each([
    { name: 'pending todos', todoStatus: 'pending', reason: 'incomplete_todos', text: 'Checked the parser.' },
    {
      name: 'cancelled todos',
      todoStatus: 'cancelled',
      reason: 'incomplete_todos',
      text: 'Checked the parser.',
    },
    { name: 'a partial result', reason: 'premature_bailout', text: 'This is a partial result only.' },
    {
      name: 'premature bailout',
      reason: 'premature_bailout',
      text: 'I still need to verify escaped delimiters.',
    },
    {
      name: 'an incomplete judge verdict',
      reason: 'premature_bailout',
      text: 'Checked the parser.',
      judged: true,
    },
  ])(
    'branches on $name after a continuation with successful, distinct tool calls',
    async ({ todoStatus, reason, text, judged }) => {
      const goal = 'Verify the parser handles escaped delimiters';
      const search = { mode: 'selective', triggers: ['stagnation'] } as const;
      const probe = (turn: TurnId, seq: number, filename: string) =>
        toolExchange(turn, seq, 'run_process', { program: 'node', args: [filename] }, 'success', '', {
          exitCode: 0,
        });
      const todos = todoStatus
        ? [{ id: 'verify', content: 'Test escaped delimiters', status: todoStatus }]
        : [];
      const checklist = (turn: TurnId, seq: number) =>
        todos.length ? toolExchange(turn, seq, 'todo_write', { todos }) : [];
      const first = [
        userItem(turn1, 1, goal),
        ...probe(turn1, 2, 'check-header.mjs'),
        ...checklist(turn1, 3),
        finalTextItem(turn1, 4, text),
      ];
      const surface = makeSurface([
        ...first,
        userItem(turn2, 5, 'Continue verification'),
        ...probe(turn2, 6, 'check-delimiter.mjs'),
        ...checklist(turn2, 7),
        finalTextItem(turn2, 8, text),
      ]);
      const completion = judged
        ? createContinuationCompletionPolicy({
            now: () => 100_000,
            semanticJudgeMinToolCalls: 1,
            semanticJudge: async () => ({
              goalAchieved: false,
              isGenuineExternalBlocker: false,
              missingCriteria: ['Escaped delimiters are untested'],
              nextConcreteAction: 'Verify parsing with an escaped delimiter',
            }),
          })
        : policy;
      const config = makeConfig({ search });
      await expect(
        completion.decide(makeState(), makeResult(turn1), baseContext(turn1, makeSurface(first), { config })),
      ).resolves.toMatchObject({ kind: 'continue', reason });

      const context = baseContext(turn2, surface, { config, continuationTurnsUsed: 1 });
      const decide = (overrides: Partial<RunCompletionContext> = {}) =>
        completion.decide(makeState(), makeResult(turn2), { ...context, ...overrides });
      const linear = await decide({ config: makeConfig({ search: { mode: 'off' } }) });
      if (typeof linear !== 'object' || linear.kind !== 'continue') throw new Error('Expected continuation');
      expect(linear).toMatchObject({ reason, input: expect.stringContaining('Pivot protocol') });
      await expect(decide()).resolves.toEqual({ ...linear, kind: 'branch', trigger: 'stagnation', goal });
      await expect(decide({ searchesUsed: 1 })).resolves.toEqual(linear);
      await expect(
        decide({ config: makeConfig({ search: { mode: 'selective', triggers: ['consecutive_failures'] } }) }),
      ).resolves.toEqual(linear);
    },
  );

  it('completes without continuing for conversational Q&A with no tools or plan criteria', async () => {
    const surface = makeSurface([userItem(turn1, 1, 'What is 2+2?'), finalTextItem(turn1, 2, '4.')]);
    await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
      'complete',
    );
  });

  it('continues on premature mid-task bail-out (Case A) in Chinese or English when tools were used', async () => {
    for (const bailText of [
      '我已经反编译了部分函数，还需要继续确定真正的校验逻辑。',
      '目前还不能给出最终结论，下一步需要检查 check_flag。',
      '我确认了漏洞：程序存在格式化字符串漏洞。仅凭本地空输入运行，无法验证远程利用或取得 flag。要继续完成挑战，需要提供远程连接信息（如 host:port）。',
      '仅凭目前的信息，我还不能确认漏洞利用方式，也无法验证是否能读出真实 flag。请提供题目的连接地址和端口，或补充挑战源代码。',
      'I read part of the file, but need to further investigate the parser.',
      "I haven't verified yet whether the handler rejects empty input.",
      'Please provide the remote host:port or source code so I can continue.',
    ]) {
      const surface = makeSurface([
        userItem(turn1, 1, 'Analyze challenge.bin'),
        ...toolExchange(turn1, 2, 'read_file', { path: 'notes.txt' }),
        finalTextItem(turn1, 3, bailText),
      ]);
      const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface));
      expect(decision).toMatchObject({ kind: 'continue', reason: 'premature_bailout' });
      if (typeof decision === 'object' && decision.kind === 'continue') {
        expect(decision.input).toContain('read-only reconnaissance');
      }
    }
  });

  it('continues when todo_write still has pending or in_progress items, and completes once all todos finish', async () => {
    const pendingSurface = makeSurface([
      userItem(turn1, 1, '实现并验证所有数据导出格式'),
      ...toolExchange(
        turn1,
        2,
        'todo_write',
        {
          todos: [
            { id: 'inspect', content: '检查二进制', status: 'in_progress' },
            { id: 'solve', content: '编写并验证利用', status: 'pending' },
          ],
        },
        'success',
        '',
        {
          kind: 'todo_write',
          todos: [
            { id: 'inspect', content: '检查二进制', status: 'in_progress' },
            { id: 'solve', content: '编写并验证利用', status: 'pending' },
          ],
        },
      ),
      finalTextItem(turn1, 3, '检查完了工作区文件。'),
    ]);
    const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, pendingSurface));
    expect(decision).toMatchObject({ kind: 'continue', reason: 'incomplete_todos' });
    if (typeof decision === 'object' && decision.kind === 'continue') {
      expect(decision.input).toContain('inspect');
      expect(decision.input).toContain('solve');
    }

    const doneSurface = makeSurface([
      userItem(turn1, 1, '实现并验证所有数据导出格式'),
      ...toolExchange(
        turn1,
        2,
        'todo_write',
        {
          todos: [
            { id: 'inspect', content: '检查二进制', status: 'completed' },
            { id: 'solve', content: '编写并验证利用', status: 'completed' },
          ],
        },
        'success',
        '',
        {
          kind: 'todo_write',
          todos: [
            { id: 'inspect', content: '检查二进制', status: 'completed' },
            { id: 'solve', content: '编写并验证利用', status: 'completed' },
          ],
        },
      ),
      finalTextItem(turn1, 3, '本地漏洞利用已验证成功。'),
    ]);
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, doneSurface)),
    ).resolves.toBe('complete');
  });

  it('does NOT treat unverified prose excuses about remote host as an external blocker when no tool failed', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, '实现并验证所有数据导出格式'),
      ...toolExchange(turn1, 2, 'run_readonly_command', {
        program: 'objdump',
        args: ['-d', 'chal'],
        cwd: '.',
      }),
      finalTextItem(turn1, 3, '没有 remote host 信息，无法验证利用，请提供连接地址。'),
    ]);
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toMatchObject({
      kind: 'continue',
      reason: 'premature_bailout',
    });
  });

  it('continues when assistant surrenders with a partial deliverable even after running a script and closing todos', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, '实现并验证所有数据导出格式'),
      ...toolExchange(turn1, 2, 'write_file', { path: 'solve.py' }),
      ...toolExchange(turn1, 3, 'run_process', { program: 'python3', args: ['solve.py'], cwd: '.' }),
      ...toolExchange(
        turn1,
        4,
        'todo_write',
        {
          todos: [
            { id: 'analyze', content: '分析目标', status: 'completed' },
            { id: 'verify', content: '端到端运行并总结结果与限制', status: 'completed' },
          ],
        },
        'success',
        '',
        {
          kind: 'todo_write',
          todos: [
            { id: 'analyze', content: '分析目标', status: 'completed' },
            { id: 'verify', content: '端到端运行并总结结果与限制', status: 'completed' },
          ],
        },
      ),
      finalTextItem(
        turn1,
        5,
        '已运行本地脚本并验证了 CSV 导出，目前仅完成了部分要求，尚未实现完整的导出功能。',
      ),
    ]);
    const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface));
    expect(decision).toMatchObject({ kind: 'continue', reason: 'premature_bailout' });
    if (typeof decision === 'object' && decision.kind === 'continue') {
      expect(decision.input).toContain('Continue using the available tools');
      expect(decision.input).toContain('verify the complete outcome');
    }
  });

  it('does NOT treat WORKSPACE_PATH_INVALID denied tool errors as external permission blockers', async () => {
    const callId = 'tc-invalid-path' as ToolCallId;
    const asstId = 'm-a-invalid-path' as MessageId;
    const toolMsgId = 'm-t-invalid-path' as MessageId;
    const surface = makeSurface([
      userItem(turn1, 1, '实现并验证所有数据导出格式'),
      {
        sourceEventId: 'ev-a-2' as EventId,
        orderSeq: 2,
        orderPart: 0,
        active: true,
        message: {
          id: asstId,
          agentSessionId,
          runId,
          turnId: turn1,
          role: 'assistant',
          content: [],
          toolCalls: [
            {
              id: callId,
              assistantMessageId: asstId,
              providerCallId: 'pc-2',
              callIndex: 0,
              toolName: 'list_dir',
              toolVersion: '1',
              arguments: { kind: 'json', value: { path: '/outside' } as never },
            },
          ],
        },
      },
      {
        sourceEventId: 'ev-t-2' as EventId,
        orderSeq: 2,
        orderPart: 1,
        active: true,
        message: {
          id: toolMsgId,
          agentSessionId,
          runId,
          turnId: turn1,
          role: 'tool',
          result: {
            toolCallId: callId,
            effect: 'none',
            outcome: {
              status: 'denied',
              error: {
                code: 'WORKSPACE_PATH_INVALID',
                message: 'Path escapes workspace root',
                retryable: false,
              },
            },
          },
        },
      },
      finalTextItem(
        turn1,
        3,
        '受限于工作区权限路径检查，现有证据不足以证明可实现代码执行，仅完成信息泄露验证。',
      ),
    ]);
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toMatchObject({
      kind: 'continue',
      reason: 'premature_bailout',
    });
  });

  it('does NOT continue when assistant reports an unresolvable external blocker', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Deploy to remote host'),
      ...toolExchange(turn1, 2, 'run_process', { program: 'ssh' }, 'denied'),
      finalTextItem(
        turn1,
        3,
        'Permission denied and missing credentials for remote host; need to further investigate once credentials are configured.',
      ),
    ]);
    await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
      'complete',
    );
  });

  it('continues when edits were made without subsequent verification tool (Case B), and completes once verified', async () => {
    const unverifiedSurface = makeSurface([
      userItem(turn1, 1, 'Fix bug in src/app.ts'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'src/app.ts' }),
      finalTextItem(turn1, 3, 'Updated src/app.ts.'),
    ]);
    const decision = await policy.decide(
      makeState(),
      makeResult(turn1),
      baseContext(turn1, unverifiedSurface),
    );
    expect(decision).toMatchObject({ kind: 'continue', reason: 'unverified_edits' });
    if (typeof decision === 'object' && decision.kind === 'continue') {
      expect(decision.input).toContain('src/app.ts');
    }
    await expect(
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, unverifiedSurface, {
          continuationTurnsUsed: 1,
          config: makeConfig({ search: { mode: 'selective', triggers: ['stagnation'] } }),
        }),
      ),
    ).resolves.toEqual(decision);

    const verifiedSurface = makeSurface([
      userItem(turn1, 1, 'Fix bug in src/app.ts'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'src/app.ts' }),
      ...toolExchange(turn1, 3, 'run_process', { program: 'pnpm', args: ['test'], cwd: '.' }),
      finalTextItem(turn1, 4, 'Updated src/app.ts and all tests pass.'),
    ]);
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, verifiedSurface)),
    ).resolves.toBe('complete');
  });

  it('completes cleanly when edits were followed by verification even if legacy plan exists', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Check build'),
      ...toolExchange(turn1, 2, 'read_file', { path: 'package.json' }),
      finalTextItem(turn1, 3, 'Looks good.'),
    ]);
    await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
      'complete',
    );
  });

  it('respects config.continuation.enabled=false, maxTurns, and 20% budget thresholds', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Fix src/a.ts'),
      ...toolExchange(turn1, 2, 'write_file', { path: 'src/a.ts' }),
      finalTextItem(turn1, 3, 'Wrote src/a.ts.'),
    ]);

    await expect(
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, surface, { config: makeConfig({ continuation: { enabled: false } }) }),
      ),
    ).resolves.toBe('complete');

    await expect(
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, surface, {
          continuationTurnsUsed: 2,
          config: makeConfig({ continuation: { maxTurns: 2 } }),
        }),
      ),
    ).resolves.toBe('complete');

    // < 20% token budget remaining
    await expect(
      policy.decide(
        makeState({ chargedUsage: { inputTokens: 8200, outputTokens: 0, accuracy: 'reported' } }),
        makeResult(turn1),
        baseContext(turn1, surface),
      ),
    ).resolves.toBe('complete');

    // < 20% step budget remaining
    await expect(
      policy.decide(makeState({ stepsStarted: 17 }), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toBe('complete');

    // < 20% model attempt budget remaining
    await expect(
      policy.decide(makeState({ modelAttempts: 17 }), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toBe('complete');

    // < 20% wall time remaining (60000ms total, 10000ms remaining at now=100000)
    await expect(
      policy.decide(
        makeState({ deadlineAt: new Date(100_000 + 10_000).toISOString() }),
        makeResult(turn1),
        baseContext(turn1, surface),
      ),
    ).resolves.toBe('complete');
  });

  it('stops on anti-loop stagnation when continuation turn makes zero or duplicate tool progress', async () => {
    const noToolContSurface = makeSurface([
      userItem(turn1, 1, 'Fix src/a.ts'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'src/a.ts' }),
      finalTextItem(turn1, 3, 'Done editing.'),
      userItem(turn2, 4, 'Verify your changes.'),
      finalTextItem(turn2, 5, 'I still need to further investigate.'),
    ]);
    await expect(
      policy.decide(
        makeState(),
        makeResult(turn2),
        baseContext(turn2, noToolContSurface, { continuationTurnsUsed: 1 }),
      ),
    ).resolves.toBe('complete');

    const dupContSurface = makeSurface([
      userItem(turn1, 1, 'Analyze'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'src/a.ts' }),
      finalTextItem(turn1, 3, 'Edited.'),
      userItem(turn2, 4, 'Verify.'),
      ...toolExchange(turn2, 5, 'read_file', { path: 'src/a.ts' }),
      finalTextItem(turn2, 6, 'Need to further investigate.'),
      userItem(turn3, 7, 'Continue.'),
      ...toolExchange(turn3, 8, 'read_file', { path: 'src/a.ts' }),
      finalTextItem(turn3, 9, 'Need to further investigate.'),
    ]);
    await expect(
      policy.decide(
        makeState(),
        makeResult(turn3),
        baseContext(turn3, dupContSurface, { continuationTurnsUsed: 2 }),
      ),
    ).resolves.toBe('complete');
  });

  it('does not branch again after the Run has used its execution search', async () => {
    const failSurface = makeSurface([
      userItem(turn1, 1, 'Fix build failure'),
      ...toolExchange(turn1, 2, 'run_process', { program: 'pnpm', args: ['test'], cwd: '.' }, 'error'),
      ...toolExchange(turn1, 3, 'run_process', { program: 'pnpm', args: ['test'], cwd: '.' }, 'error'),
      finalTextItem(turn1, 4, 'Both attempts failed.'),
    ]);
    const selectiveConfig = makeConfig({
      search: { mode: 'selective', triggers: ['consecutive_failures', 'stagnation', 'model_fork'] },
    });

    await expect(
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, failSurface, { config: selectiveConfig, searchesUsed: 1 }),
      ),
    ).resolves.toBe('complete');
  });

  it('intercepts self-cancelled core todos when no verified external blocker exists', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, '完成数据导出并验证所有格式'),
      ...toolExchange(turn1, 2, 'run_process', { program: 'gdb', args: ['-batch'], cwd: '.' }),
      ...toolExchange(
        turn1,
        3,
        'todo_write',
        {
          todos: [
            { id: 'inspect', content: '检查目标', status: 'completed' },
            { id: 'exploit', content: '实现端到端利用', status: 'cancelled' },
          ],
        },
        'success',
        '',
        {
          kind: 'todo_write',
          todos: [
            { id: 'inspect', content: '检查目标', status: 'completed' },
            { id: 'exploit', content: '实现端到端利用', status: 'cancelled' },
          ],
        },
      ),
      finalTextItem(turn1, 4, '本地已复现漏洞，分析完毕。'),
    ]);
    const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface));
    expect(decision).toMatchObject({ kind: 'continue', reason: 'incomplete_todos' });
    if (typeof decision === 'object' && decision.kind === 'continue') {
      expect(decision.input).toContain('Self-cancelling unfinished user objectives is not permitted');
      expect(decision.input).toContain('exploit');
    }
  });

  it('intercepts rephrased partial-goal surrender', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, '完成数据导出并验证所有格式'),
      ...toolExchange(turn1, 2, 'write_file', { path: 'solve.py' }),
      ...toolExchange(turn1, 3, 'run_process', { program: 'python3', args: ['solve.py'], cwd: '.' }),
      finalTextItem(turn1, 4, '已在本地验证了 CSV 导出，但还没有完成完整的数据导出功能。'),
    ]);
    const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface));
    expect(decision).toMatchObject({ kind: 'continue', reason: 'premature_bailout' });
  });

  it('uses the semantic completion judge as a final stop-gate and fails open on error', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Implement feature X and verify tests pass'),
      ...toolExchange(turn1, 2, 'list_dir', { path: '.' }),
      ...toolExchange(turn1, 3, 'read_file', { path: 'package.json' }),
      ...toolExchange(turn1, 4, 'write_file', { path: 'x.ts' }),
      ...toolExchange(turn1, 5, 'run_process', { program: 'node', args: ['x.ts'], cwd: '.' }),
      finalTextItem(turn1, 6, 'Created a stub file x.ts as a starting point.'),
    ]);

    const incompletePolicy = createContinuationCompletionPolicy({
      now: () => 100_000,
      semanticJudge: async () => ({
        goalAchieved: false,
        isGenuineExternalBlocker: false,
        missingCriteria: ['Feature X logic is stubbed and tests were not run'],
        nextConcreteAction: 'Implement feature X and run the test suite',
      }),
    });
    const contDecision = await incompletePolicy.decide(
      makeState(),
      makeResult(turn1),
      baseContext(turn1, surface, { continuationTurnsUsed: 1 }),
    );
    expect(contDecision).toMatchObject({ kind: 'continue', reason: 'premature_bailout' });
    if (typeof contDecision === 'object' && contDecision.kind === 'continue') {
      expect(contDecision.input).toContain('Feature X logic is stubbed');
      expect(contDecision.input).toContain('Pivot protocol');
    }

    const completePolicy = createContinuationCompletionPolicy({
      now: () => 100_000,
      semanticJudge: async () => ({
        goalAchieved: true,
        isGenuineExternalBlocker: false,
        missingCriteria: [],
        nextConcreteAction: '',
      }),
    });
    await expect(
      completePolicy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toBe('complete');

    const failOpenPolicy = createContinuationCompletionPolicy({
      now: () => 100_000,
      semanticJudge: async () => {
        throw new Error('judge timeout');
      },
    });
    await expect(
      failOpenPolicy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toBe('complete');
  });

  it('treats zero run limits (maxTotalTokens/maxSteps/maxModelAttempts = 0) as unlimited in hasSufficientBudget', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Edit and verify'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'src/a.ts' }),
      finalTextItem(turn1, 3, 'Edited src/a.ts.'),
    ]);
    const base = baseContext(turn1, surface);
    const unlimitedContext: RunCompletionContext = {
      ...base,
      config: {
        ...base.config,
        limits: {
          ...base.config.limits,
          maxModelAttempts: 0,
          maxToolCalls: 0,
          maxSteps: 0,
          maxTotalTokens: 0,
        },
      },
    };
    const highUsageState = makeState({
      modelAttempts: 200,
      toolCallsStarted: 300,
      stepsStarted: 500,
      chargedUsage: { inputTokens: 5_000_000, outputTokens: 1_000_000, accuracy: 'reported' },
    });
    const decision = await policy.decide(highUsageState, makeResult(turn1), unlimitedContext);
    expect(decision).toMatchObject({ kind: 'continue', reason: 'unverified_edits' });
  });

  it('treats shell as both verification and active execution tool in security@1-style toolsets', async () => {
    const securityToolConfig = makeConfig({
      contextExtensions: {
        mode: {
          ref: 'security@1',
          instructions: '',
          allowedTools: ['write_file', 'edit_file', 'shell', 'start_process', 'read_process', 'stop_process'],
        },
        skills: [],
      },
      toolSnapshot: {
        version: '4',
        definitions: [
          { name: 'write_file', version: '1' },
          { name: 'edit_file', version: '1' },
          { name: 'shell', version: '1' },
          { name: 'start_process', version: '1' },
          { name: 'read_process', version: '1' },
          { name: 'stop_process', version: '1' },
        ] as never,
      },
    });

    for (const exitCode of [0, 1]) {
      const verifiedWithShell = makeSurface([
        userItem(turn1, 1, 'Write and run exploit.py'),
        ...toolExchange(turn1, 2, 'write_file', { path: 'exploit.py' }),
        ...toolExchange(turn1, 3, 'shell', { command: 'python3 exploit.py' }, 'success', '', { exitCode }),
        finalTextItem(turn1, 4, 'Executed exploit.py and recorded the observed result.'),
      ]);
      await expect(
        policy.decide(
          makeState(),
          makeResult(turn1),
          baseContext(turn1, verifiedWithShell, { config: securityToolConfig }),
        ),
      ).resolves.toBe('complete');
    }

    const unverifiedWrite = makeSurface([
      userItem(turn1, 1, 'Write exploit.py'),
      ...toolExchange(turn1, 2, 'write_file', { path: 'exploit.py' }),
      finalTextItem(turn1, 3, 'Wrote exploit.py.'),
    ]);
    const unverifiedDecision = await policy.decide(
      makeState(),
      makeResult(turn1),
      baseContext(turn1, unverifiedWrite, { config: securityToolConfig }),
    );
    expect(unverifiedDecision).toMatchObject({ kind: 'continue', reason: 'unverified_edits' });
    if (typeof unverifiedDecision === 'object' && unverifiedDecision.kind === 'continue') {
      expect(unverifiedDecision.input).toContain('shell');
    }

    const shellBailout = makeSurface([
      userItem(turn1, 1, 'Analyze challenge.bin'),
      ...toolExchange(turn1, 2, 'shell', { command: 'file challenge.bin' }, 'success', '', { exitCode: 0 }),
      finalTextItem(turn1, 3, 'I still need to further investigate the binary.'),
    ]);
    const bailoutDecision = await policy.decide(
      makeState(),
      makeResult(turn1),
      baseContext(turn1, shellBailout, { config: securityToolConfig }),
    );
    expect(bailoutDecision).toMatchObject({ kind: 'continue', reason: 'premature_bailout' });
    if (typeof bailoutDecision === 'object' && bailoutDecision.kind === 'continue') {
      expect(bailoutDecision.input).not.toContain('read-only reconnaissance');
    }
  });

  it('does NOT continue when exit-0 shell reports AUTH_REQUIRED or tool fails with SANDBOX_DISK_LIMIT_EXCEEDED', async () => {
    const authSurface = makeSurface([
      userItem(turn1, 1, 'Check ctfpc9n-cli session and ask me for token if unauthenticated'),
      ...toolExchange(
        turn1,
        2,
        'shell',
        { command: './ctfpc9n-cli evaluation runs' },
        'success',
        '',
        { exitCode: 0 },
        'Process exit: 0\nstdout:\n{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"authentication required"}}',
      ),
      finalTextItem(turn1, 3, '当前因缺少 AI 凭证而阻塞（AUTH_REQUIRED），请提供评价凭证后我将继续执行。'),
    ]);
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, authSurface)),
    ).resolves.toBe('complete');

    const diskCallId = 'tc-disk' as ToolCallId;
    const diskAsstId = 'm-a-disk' as MessageId;
    const diskSurface = makeSurface([
      userItem(turn1, 1, 'Run evaluation'),
      {
        sourceEventId: 'ev-a-disk' as EventId,
        orderSeq: 2,
        orderPart: 0,
        active: true,
        message: {
          id: diskAsstId,
          agentSessionId,
          runId,
          turnId: turn1,
          role: 'assistant',
          content: [],
          toolCalls: [
            {
              id: diskCallId,
              assistantMessageId: diskAsstId,
              providerCallId: 'pc-disk',
              callIndex: 0,
              toolName: 'shell',
              toolVersion: '1',
              arguments: { kind: 'json', value: { command: 'python3 sweep.py' } as never },
            },
          ],
        },
      },
      {
        sourceEventId: 'ev-t-disk' as EventId,
        orderSeq: 2,
        orderPart: 1,
        active: true,
        message: {
          id: 'm-t-disk' as MessageId,
          agentSessionId,
          runId,
          turnId: turn1,
          role: 'tool',
          result: {
            toolCallId: diskCallId,
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'SANDBOX_DISK_LIMIT_EXCEEDED',
                message: 'Sandbox disk soft limit exceeded',
                retryable: false,
              },
            },
          },
        },
      },
      finalTextItem(
        turn1,
        3,
        '遭遇不可恢复的基础设施故障：沙箱磁盘超限且无法继续，需要进一步调整配额后再试。',
      ),
    ]);
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, diskSurface)),
    ).resolves.toBe('complete');
  });
});
