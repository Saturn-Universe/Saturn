import { describe, expect, it, vi } from 'vitest';
import { COMPACTION_SUMMARY_MARKER } from '@saturn-universe/core';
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
  errorCode = 'ERR',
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
              : { status, error: { code: errorCode, message: 'failed', retryable: false } },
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

  it.each(['pending', 'in_progress', 'cancelled'])(
    'honors the frozen policy for %s TODOs',
    async (status) => {
      const surface = makeSurface([
        userItem(turn1, 1, '先分析，不要改文件'),
        ...toolExchange(turn1, 2, 'read_file', { path: 'parser.ts' }),
        ...toolExchange(turn1, 3, 'todo_write', { todos: [{ id: 'later', content: 'Edit', status }] }),
        finalTextItem(turn1, 4, '下一步可以修改解析器。'),
      ]);
      const legacy = makeConfig({ modeRef: 'default@1' });
      const decide = (config: RunConfig) =>
        policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface, { config }));
      await expect(decide(legacy)).resolves.toMatchObject({ kind: 'continue', reason: 'incomplete_todos' });
      await expect(decide({ ...legacy, executionPolicy: 'standard' })).resolves.toBe('complete');
    },
  );

  it.each(['node test.cjs; echo "exit:$?"', 'npm test || true', 'pnpm test; echo $LASTEXITCODE'])(
    'does not accept a wrapper exit code as proof of verification: %s',
    async (command) => {
      const surface = makeSurface([
        userItem(turn1, 1, 'Run the test'),
        ...toolExchange(turn1, 2, 'shell', { command }, 'success', '', { exitCode: 0 }),
        finalTextItem(turn1, 3, 'Done.'),
      ]);
      const config = makeConfig({ executionPolicy: 'standard' });
      await expect(
        policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface, { config })),
      ).resolves.toEqual({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'verification_unconfirmed' });
      await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
        'complete',
      );
    },
  );

  it('tracks a masked verification through deferred process completion', async () => {
    const process = { process_id: 'test-1' };
    const surface = makeSurface([
      userItem(turn1, 1, 'Fix the parser'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'parser.ts' }),
      ...toolExchange(turn1, 3, 'shell', { command: 'npm test || true' }, 'success', '', {
        ...process,
        status: 'running',
      }),
      ...toolExchange(turn1, 4, 'read_process', process, 'success', '', {
        ...process,
        status: 'exited',
        exit_code: 0,
      }),
      finalTextItem(turn1, 5, 'Done.'),
    ]);
    const config = makeConfig({ executionPolicy: 'standard' });
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface, { config })),
    ).resolves.toEqual({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });
  });

  it('never branches or pivots on failed checks in standard execution', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Fix the parser'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'parser.ts' }),
      ...toolExchange(turn1, 3, 'shell', { command: 'npm test' }, 'success', '', { exitCode: 1 }),
      ...toolExchange(turn1, 4, 'shell', { command: 'npm test' }, 'success', '', { exitCode: 1 }),
      finalTextItem(turn1, 5, 'Tests failed.'),
    ]);
    const config = makeConfig({ executionPolicy: 'standard', search: { mode: 'selective' } });
    await expect(
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface, { config })),
    ).resolves.toEqual({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'edited_verification_failed' });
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
    'continues on $name despite successful, distinct tool calls',
    async ({ todoStatus, reason, text, judged }) => {
      const goal = 'Verify the parser handles escaped delimiters';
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
            semanticJudge: async () => ({
              goalAchieved: false,
              isGenuineExternalBlocker: false,
              missingCriteria: ['Escaped delimiters are untested'],
              nextConcreteAction: 'Verify parsing with an escaped delimiter',
            }),
          })
        : policy;
      await expect(
        completion.decide(makeState(), makeResult(turn1), baseContext(turn1, makeSurface(first))),
      ).resolves.toMatchObject({ kind: 'continue', reason });

      await expect(
        completion.decide(
          makeState(),
          makeResult(turn2),
          baseContext(turn2, surface, { continuationTurnsUsed: 1 }),
        ),
      ).resolves.toMatchObject({
        kind: 'continue',
        reason,
        input: expect.stringContaining('Pivot protocol'),
      });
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
      ...toolExchange(
        turn1,
        3,
        'run_process',
        { program: 'python3', args: ['solve.py'], cwd: '.' },
        'success',
        '',
        { exitCode: 0 },
      ),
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

  it('does not attribute a later missing document to a rejected assignment with invalid arguments', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Check the document archive'),
      ...toolExchange(turn1, 2, 'spawn_team', {}, 'denied', '', undefined, '', 'INVALID_ARGUMENTS'),
      ...toolExchange(turn2, 3, 'list_dir', { path: '.' }),
      finalTextItem(turn2, 4, 'The import is blocked by a missing document.'),
    ]);
    for (const history of [surface, structuredClone(surface)]) {
      await expect(
        policy.decide(makeState(), makeResult(turn2), baseContext(turn2, history)),
      ).resolves.not.toMatchObject({
        reason: 'PERMISSION_DENIED from spawn_team',
      });
    }
  });

  it('fails as blocked when approval was denied', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Deploy to remote host'),
      ...toolExchange(
        turn1,
        2,
        'run_process',
        { program: 'ssh' },
        'denied',
        '',
        undefined,
        '',
        'APPROVAL_DENIED',
      ),
      finalTextItem(
        turn1,
        3,
        'Permission denied and missing credentials for remote host; need to further investigate once credentials are configured.',
      ),
    ]);
    await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toEqual(
      {
        kind: 'fail',
        code: 'COMPLETION_BLOCKED',
        reason: 'APPROVAL_DENIED from run_process',
      },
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
        baseContext(turn1, unverifiedSurface, { continuationTurnsUsed: 1 }),
      ),
    ).resolves.toEqual(decision);

    const verifiedSurface = makeSurface([
      userItem(turn1, 1, 'Fix bug in src/app.ts'),
      ...toolExchange(turn1, 2, 'edit_file', { path: 'src/app.ts' }),
      ...toolExchange(turn1, 3, 'run_process', { program: 'pnpm', args: ['test'], cwd: '.' }, 'success', '', {
        exitCode: 0,
      }),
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

  it('reports unverified changes when continuation is disabled, exhausted, or over budget', async () => {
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
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });

    await expect(
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, surface, {
          continuationTurnsUsed: 2,
          config: makeConfig({ continuation: { maxTurns: 2 } }),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });

    // < 20% token budget remaining
    await expect(
      policy.decide(
        makeState({ chargedUsage: { inputTokens: 8200, outputTokens: 0, accuracy: 'reported' } }),
        makeResult(turn1),
        baseContext(turn1, surface),
      ),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });

    // < 20% step budget remaining
    await expect(
      policy.decide(makeState({ stepsStarted: 17 }), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });

    // < 20% model attempt budget remaining
    await expect(
      policy.decide(makeState({ modelAttempts: 17 }), makeResult(turn1), baseContext(turn1, surface)),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });

    // < 20% wall time remaining (60000ms total, 10000ms remaining at now=100000)
    await expect(
      policy.decide(
        makeState({ deadlineAt: new Date(100_000 + 10_000).toISOString() }),
        makeResult(turn1),
        baseContext(turn1, surface),
      ),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });
  });

  it('allows file-only Mode changes and still blocks an observed failed verification', async () => {
    const wikiConfig = makeConfig({
      continuation: { enabled: false },
      contextExtensions: {
        mode: { ref: 'knowledge-wiki@1', instructions: '', allowedTools: ['write_file', 'read_file'] },
        skills: [],
      },
      toolSnapshot: {
        version: '4',
        definitions: [
          { name: 'write_file', version: '1' },
          { name: 'read_file', version: '1' },
          { name: 'shell', version: '1' },
        ] as never,
      },
    });
    const write = toolExchange(turn1, 3, 'write_file', { path: 'wiki.md' });
    const failure = (seq: number) =>
      toolExchange(turn1, seq, 'shell', { command: 'npm test' }, 'success', '', { exitCode: 1 });
    const verdict = (items: SessionSurface['items']) =>
      policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(
          turn1,
          makeSurface([
            userItem(turn1, 1, 'Update the wiki'),
            ...items,
            finalTextItem(turn1, 5, 'Updated the wiki.'),
          ]),
          { config: wikiConfig },
        ),
      );
    await expect(verdict(write)).resolves.toBe('complete');
    await expect(verdict([...write, ...failure(4)])).resolves.toMatchObject({
      kind: 'fail',
      code: 'COMPLETION_UNVERIFIED',
    });
    await expect(verdict([...failure(2), ...write])).resolves.toMatchObject({
      kind: 'fail',
      code: 'COMPLETION_UNVERIFIED',
    });
  });

  it('requires evidence after a quiet continuation and fails on a second quiet continuation', async () => {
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
    ).resolves.toMatchObject({ kind: 'continue', reason: 'unverified_edits' });

    const secondQuietTurn = makeSurface([
      ...noToolContSurface.items,
      userItem(turn3, 6, 'Run a check to verify your changes.'),
      finalTextItem(turn3, 7, 'Finished.'),
    ]);
    await expect(
      policy.decide(
        makeState(),
        makeResult(turn3),
        baseContext(turn3, secondQuietTurn, { continuationTurnsUsed: 2, completionContinuation: true }),
      ),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason: 'unverified_edits' });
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
      ...toolExchange(
        turn1,
        3,
        'run_process',
        { program: 'python3', args: ['solve.py'], cwd: '.' },
        'success',
        '',
        { exitCode: 0 },
      ),
      finalTextItem(turn1, 4, '已在本地验证了 CSV 导出，但还没有完成完整的数据导出功能。'),
    ]);
    const decision = await policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface));
    expect(decision).toMatchObject({ kind: 'continue', reason: 'premature_bailout' });
  });

  it('uses the semantic completion judge and warns when its verdict cannot be obtained', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Implement feature X and verify tests pass'),
      ...toolExchange(turn1, 2, 'list_dir', { path: '.' }),
      ...toolExchange(turn1, 3, 'read_file', { path: 'package.json' }),
      ...toolExchange(turn1, 4, 'write_file', { path: 'x.ts' }),
      ...toolExchange(turn1, 5, 'run_process', { program: 'node', args: ['x.ts'], cwd: '.' }, 'success', '', {
        exitCode: 0,
      }),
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
    ).resolves.toMatchObject({ kind: 'complete', warning: { code: 'judge_unavailable' } });

    await expect(
      incompletePolicy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, surface, { continuationTurnsUsed: 3 }),
      ),
    ).resolves.toMatchObject({ kind: 'complete', warning: { code: 'judge_incomplete' } });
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
      const decision = await policy.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, verifiedWithShell, { config: securityToolConfig }),
      );
      if (exitCode === 0) expect(decision).toBe('complete');
      else expect(decision).toMatchObject({ kind: 'continue', reason: 'unverified_edits' });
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

  it('fails as blocked for structured service authentication and sandbox quota errors', async () => {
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
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_BLOCKED' });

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
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_BLOCKED' });
  });

  it('keeps original goals and failed verification across compaction', async () => {
    const goal = 'Fix and verify the parser';
    const summary = {
      ...userItem(turn1, 1, COMPACTION_SUMMARY_MARKER + ' earlier work'),
      sourceEventId: 'ev-compaction' as EventId,
    };
    const superseded = [
      userItem(turn1, 1, goal),
      ...toolExchange(turn1, 2, 'write_file', { path: 'parser.ts' }),
      ...toolExchange(turn1, 3, 'shell', { command: 'pnpm test' }, 'success', '', { exitCode: 1 }),
    ].map((item) => ({ ...item, active: false, supersededBy: summary.sourceEventId }));
    const current = finalTextItem(turn2, 4, 'The change is done.');
    await expect(
      policy.decide(
        makeState(),
        makeResult(turn2),
        baseContext(turn2, makeSurface([...superseded, summary, current])),
      ),
    ).resolves.toMatchObject({ kind: 'continue', reason: 'unverified_edits' });

    const judge = vi.fn(async () => undefined);
    const reviewing = createContinuationCompletionPolicy({ now: () => 100_000, semanticJudge: judge });
    const verified = makeSurface([
      ...superseded,
      summary,
      ...toolExchange(turn2, 4, 'shell', { command: 'pnpm test' }, 'success', '', { exitCode: 0 }),
      finalTextItem(turn2, 5, 'The parser change and tests are complete.'),
    ]);
    await expect(
      reviewing.decide(makeState(), makeResult(turn2), baseContext(turn2, verified)),
    ).resolves.toMatchObject({
      kind: 'complete',
      warning: { code: 'judge_unavailable' },
    });
    expect(judge).toHaveBeenCalledWith(expect.objectContaining({ userGoal: goal }));
  });

  it.each([
    { outcome: 'success', data: { exitCode: 7 }, errorCode: 'ERR' },
    { outcome: 'error', data: undefined, errorCode: 'TIMEOUT' },
  ] as const)(
    'reports the outcome of a diagnostic without requiring a passing verification ($errorCode)',
    async ({ outcome, data, errorCode }) => {
      const surface = makeSurface([
        userItem(turn1, 1, 'Run the diagnostic once and report the observed outcome.'),
        ...toolExchange(
          turn1,
          2,
          'shell',
          { command: 'node diagnostic.cjs' },
          outcome,
          '',
          data,
          '',
          errorCode,
        ),
        finalTextItem(turn1, 3, 'Here is the observed outcome.'),
      ]);
      await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
        'complete',
      );
    },
  );

  it('recognizes equivalent successful approval and final acknowledgement of an optional denial', async () => {
    const externalRead = { path: '../sample.txt' };
    const approved = toolExchange(turn1, 2, 'read_file', externalRead);
    const denied = toolExchange(
      turn1,
      3,
      'read_file',
      externalRead,
      'denied',
      '',
      undefined,
      '',
      'APPROVAL_DENIED',
    );
    const run = (items: SessionSurface['items']) =>
      policy.decide(makeState(), makeResult(turn1), baseContext(turn1, makeSurface(items)));
    await expect(
      run([
        userItem(turn1, 1, 'Check a file outside the workspace.'),
        ...approved,
        ...denied,
        finalTextItem(turn1, 4, 'The duplicate was blocked by approval. The file was already read.'),
      ]),
    ).resolves.toBe('complete');
    await expect(
      run([
        userItem(turn1, 1, 'Check which access is denied.'),
        ...denied,
        finalTextItem(turn1, 4, 'Denied tool acknowledged as expected.'),
      ]),
    ).resolves.toBe('complete');
    await expect(
      run([
        userItem(turn1, 1, 'Read a required file.'),
        ...denied,
        finalTextItem(turn1, 4, 'I cannot read the required file without approval.'),
      ]),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_BLOCKED' });
  });

  it('does not treat a successful patch with no persisted change as a workspace edit', async () => {
    const review = vi.fn(async () => undefined);
    const reviewing = createContinuationCompletionPolicy({ now: () => 100_000, semanticJudge: review });
    const surface = makeSurface([
      userItem(turn1, 1, 'Check whether the patch is needed.'),
      ...toolExchange(turn1, 2, 'apply_patch', { path: 'parser.ts' }, 'success', '', {
        written: [],
        unchanged: ['parser.ts'],
      }),
      finalTextItem(turn1, 3, 'The file already had the requested content.'),
    ]);
    await expect(reviewing.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
      'complete',
    );
    expect(review).not.toHaveBeenCalled();
  });

  it('allows a completed diagnostic to report a historical recoverable sandbox quota error', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Report whether the sandbox quota protects the workspace.'),
      ...toolExchange(
        turn1,
        2,
        'shell',
        { command: 'node allocate.cjs' },
        'error',
        '',
        undefined,
        '',
        'SANDBOX_DISK_LIMIT_EXCEEDED',
      ),
      finalTextItem(turn1, 3, 'The quota stopped the allocation and the workspace is intact.'),
    ]);
    await expect(policy.decide(makeState(), makeResult(turn1), baseContext(turn1, surface))).resolves.toBe(
      'complete',
    );
  });

  it('requires the latest command verification to exit zero, regardless of earlier successful checks', async () => {
    const surface = makeSurface([
      userItem(turn1, 1, 'Verify and fix the parser'),
      ...toolExchange(turn1, 2, 'write_file', { path: 'parser.ts' }),
      ...toolExchange(turn1, 3, 'shell', { command: 'pnpm test' }, 'success', '', { exitCode: 0 }),
      ...toolExchange(turn1, 4, 'shell', { command: 'pnpm test' }, 'error', '', undefined, '', 'TIMEOUT'),
      finalTextItem(turn1, 5, 'First verification passed, the second timed out.'),
    ]);
    const judge = vi.fn(async () => undefined);
    const reviewing = createContinuationCompletionPolicy({ now: () => 100_000, semanticJudge: judge });
    await expect(
      reviewing.decide(
        makeState(),
        makeResult(turn1),
        baseContext(turn1, surface, { continuationTurnsUsed: 3 }),
      ),
    ).resolves.toMatchObject({ kind: 'fail', code: 'COMPLETION_UNVERIFIED' });
    expect(judge).not.toHaveBeenCalled();
  });

  it.each([
    { toolName: 'mcp__files__write', source: 'mcp', effects: 'idempotent_write', judgeRequired: true },
    { toolName: 'plugin_publish', source: 'plugin', effects: 'non_idempotent_write', judgeRequired: true },
    { toolName: 'spawn_team', source: 'builtin', effects: 'read', judgeRequired: true },
    { toolName: 'mcp__files__read', source: 'mcp', effects: 'read', judgeRequired: false },
    { toolName: 'plugin_inspect', source: 'plugin', effects: 'read', judgeRequired: false },
  ])(
    'uses declared effects and team dispatch for review eligibility ($toolName)',
    async ({ toolName, source, effects, judgeRequired }) => {
      const judge = vi.fn(async () => ({
        goalAchieved: true,
        isGenuineExternalBlocker: false,
        missingCriteria: [],
        nextConcreteAction: '',
      }));
      const reviewing = createContinuationCompletionPolicy({ now: () => 100_000, semanticJudge: judge });
      const toolSnapshot = {
        version: '4',
        definitions: [{ name: toolName, version: '1', source: { kind: source }, effects }] as never,
      };
      const surface = makeSurface([
        userItem(turn1, 1, 'Complete the requested task'),
        ...toolExchange(turn1, 2, toolName, {}),
        finalTextItem(turn1, 3, 'Task finished.'),
      ]);
      const teamReport = toolName === 'spawn_team' ? 'Worker verified the deliverable' : undefined;
      await expect(
        reviewing.decide(
          makeState(),
          makeResult(turn1),
          baseContext(turn1, surface, {
            config: makeConfig({ toolSnapshot }),
            ...(teamReport ? { teamReport } : {}),
          }),
        ),
      ).resolves.toBe('complete');
      expect(judge).toHaveBeenCalledTimes(judgeRequired ? 1 : 0);
      if (teamReport) expect(judge).toHaveBeenCalledWith(expect.objectContaining({ teamReport }));
    },
  );
});
