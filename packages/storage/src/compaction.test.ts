import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  COMPACTION_SUMMARY_MARKER,
  canonicalJson,
  eventPositionCodec,
  slimModelRequest,
} from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  AttemptId,
  CommandId,
  EventId,
  EventIntent,
  HistoryMessage,
  MessageId,
  ModelRequest,
  ModelResponse,
  ProviderBinding,
  RequestId,
  ResponsesInputItem,
  RunConfig,
  RunId,
  SessionId,
  StepId,
  ToolCallId,
  ToolDefinition,
  ToolSpec,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '../dist/index.js';
import { Sqlite } from './driver.js';
import { readCheckpoint } from './projection-checkpoint.js';

const time = '2026-11-24T00:00:00.000Z';
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

const binding: ProviderBinding = {
  profileId: 'openai',
  profileRevision: '1',
  endpointFingerprint: 'local',
  credentialScopeRef: 'env:TEST',
  modelId: 'gpt-5',
  codecId: 'saturn-responses',
  codecVersion: 1,
  compatibilityKey: 'openai:gpt-5',
  capabilityDigest: 'cap-1',
};

function makeToolCatalog(count: number): { specs: ToolSpec[]; definitions: ToolDefinition[] } {
  const specs: ToolSpec[] = [];
  const definitions: ToolDefinition[] = [];
  for (let i = 0; i < count; i++) {
    const name = `tool_${i}`;
    const inputSchema = {
      type: 'object',
      properties: {
        target: { type: 'string', description: `Target parameter for ${name}: ${'x'.repeat(250)}` },
        options: { type: 'string', description: `Options parameter for ${name}: ${'y'.repeat(250)}` },
      },
      required: ['target'],
      additionalProperties: false,
    } as const;
    specs.push({
      canonicalName: name,
      wireName: name,
      version: '1',
      description: `Detailed tool specification for ${name} ${'d'.repeat(300)}`,
      inputSchema,
    });
    definitions.push({
      name,
      version: '1',
      description: `Detailed tool specification for ${name} ${'d'.repeat(300)}`,
      inputSchema,
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: true,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 5000,
    });
  }
  return { specs, definitions };
}

function makeConfig(): RunConfig {
  return {
    modeRef: 'default',
    model: { providerId: 'openai', modelId: 'gpt-5', profileRef: 'openai@1' },
    providerBinding: binding,
    policyVersion: 'strict',
    toolSetVersion: '1',
    limits: {
      maxModelAttempts: 0,
      maxToolCalls: 0,
      maxSteps: 0,
      maxTotalTokens: 0,
      modelTimeoutMs: 120_000,
      toolTimeoutMs: 30_000,
      maxParallelTools: 4,
    },
    retry: { modelMaxAttemptsPerCall: 3, toolMaxAttemptsPerCall: 2, baseDelayMs: 10, maxDelayMs: 100 },
    responses: { storage: 'local_stateless' },
  };
}

describe('storage & projection compaction regression', () => {
  it('compresses a 40-step tool/continuation Run by >90% while preserving replay, reopen, history, and continuations', async () => {
    await mkdir(path.resolve('.tmp'), { recursive: true });
    const dir = await mkdtemp(path.resolve('.tmp/storage-compaction-40-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const workspaceId = 'ws-compact' as WorkspaceId;
    const sessionId = 'sess-compact' as SessionId;
    const agentId = 'agent-compact' as AgentId;
    const agentSessionId = 'as-compact' as AgentSessionId;
    const runId = 'run-compact' as RunId;
    const turnId = 'turn-compact' as TurnId;
    const userMessageId = 'msg-user-1' as MessageId;
    const { specs: toolSpecs, definitions: toolDefs } = makeToolCatalog(15);
    const systemPrompt = `System policy header\n${'S'.repeat(8192)}`;
    const backgroundText = `Background data\n${'B'.repeat(2048)}`;
    const configDigest = hash({ binding, systemPrompt, tools: toolSpecs });
    const backgroundMessages: Extract<HistoryMessage, { readonly sourceBackgroundId: string }>[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: backgroundText }],
        sourceBackgroundId: 'background:0',
      },
    ];
    const backgroundDigest = hash(backgroundMessages);
    const epochId = hash({ agentSessionId, turnId, configDigest });

    let store = await openSqliteStore({ filename, instanceId: 'compact-1', checkpointInterval: 1 });
    try {
      let wsSeq = 0;
      let sessSeq = 0;
      let runSeq = 0;
      let asSeq = 0;
      const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
      const agentScope = {
        kind: 'agent_session' as const,
        workspaceId,
        sessionId,
        runId,
        agentId,
        agentSessionId,
      };
      const ev = <T extends EventIntent['type']>(
        type: T,
        scope: Extract<EventIntent, { type: T }>['scope'],
        payload: Extract<EventIntent, { type: T }>['payload'],
        causationId: EventId | null = null,
      ): EventIntent =>
        ({
          id: randomUUID() as EventId,
          type,
          eventVersion: 1,
          scope,
          occurredAt: time,
          causationId,
          payload,
        }) as EventIntent;

      const commitBatch = async (
        events: readonly EventIntent[],
        streams: readonly {
          kind: 'workspace' | 'session' | 'run' | 'agent_session';
          id: string;
          lastSeq: number;
        }[],
      ) => {
        const receipt = await store.commit({
          commandId: randomUUID() as CommandId,
          commandHash: hash(events),
          correlationId: 'corr-compact',
          actor: { kind: 'runtime', id: 'test' },
          hostEpoch: store.epoch,
          expected: streams.map(({ kind, id, lastSeq }) => ({ stream: { kind, id }, lastSeq })),
          events,
        });
        for (const e of events) {
          if (e.scope.kind === 'workspace') wsSeq += 1;
          else if (e.scope.kind === 'session') sessSeq += 1;
          else if (e.scope.kind === 'run') runSeq += 1;
          else asSeq += 1;
        }
        return receipt;
      };

      // Bootstrap workspace, agent, session, run, turn
      await commitBatch(
        [
          ev(
            'workspace.created',
            { kind: 'workspace', workspaceId },
            {
              workspace: { id: workspaceId, rootUri: dir, status: 'open', createdAt: time },
            },
          ),
          ev(
            'agent.created',
            { kind: 'workspace', workspaceId },
            {
              agent: {
                id: agentId,
                workspaceId,
                role: 'main',
                defaultScope: 'session',
                modeRef: 'default',
                createdAt: time,
              },
            },
          ),
        ],
        [{ kind: 'workspace', id: workspaceId, lastSeq: wsSeq }],
      );

      await commitBatch(
        [
          ev(
            'session.created',
            { kind: 'session', workspaceId, sessionId },
            {
              session: {
                id: sessionId,
                workspaceId,
                title: 'Compaction test',
                status: 'open',
                createdAt: time,
              },
            },
          ),
          ev(
            'agent_session.created',
            { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
            {
              agentSession: {
                id: agentSessionId,
                workspaceId,
                agentId,
                owner: { scope: 'session', sessionId },
                status: 'open',
                createdAt: time,
              },
            },
          ),
          ev(
            'session.agent.bound',
            { kind: 'session', workspaceId, sessionId },
            {
              binding: { sessionId, agentId, agentSessionId, role: 'main' },
            },
          ),
        ],
        [
          { kind: 'session', id: sessionId, lastSeq: sessSeq },
          { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
        ],
      );

      await commitBatch(
        [
          ev('run.created', runScope, {
            runId,
            inputMessageId: userMessageId,
            workingDirectoryUri: dir,
          }),
          ev('run.agent.attached', runScope, {
            membership: { runId, agentSessionId, agentId, role: 'main', config: makeConfig() },
          }),
          ev('run.started', runScope, { startedAt: time }),
          ev('turn.queued', agentScope, { turnId, ordinal: 1, inputMessageId: userMessageId }),
          ev('message.user.added', agentScope, {
            message: {
              id: userMessageId,
              agentSessionId,
              runId,
              turnId,
              role: 'user',
              content: [{ type: 'text', text: 'Run a 40-step analysis task' }],
            },
          }),
          ev('turn.started', agentScope, { turnId, startedAt: time }),
        ],
        [
          { kind: 'run', id: runId, lastSeq: runSeq },
          { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
        ],
      );

      const steps = 40;
      const growingMessages: HistoryMessage[] = [
        { role: 'system', content: systemPrompt },
        ...backgroundMessages,
        {
          role: 'user',
          content: [{ type: 'text', text: 'Run a 40-step analysis task' }],
          sourceMessageId: userMessageId,
        },
      ];
      const growingFullInput: ResponsesInputItem[] = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: backgroundText }] },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Run a 40-step analysis task' }],
        },
      ];
      const selectedIds: MessageId[] = [userMessageId];
      const replaySources: ModelRequest['responses']['replaySources'][number][] = [];
      let previousResponseEventId: EventId | undefined;
      let stepOrdinal = 0;
      let fullWireRequestsTotalBytes = 0;
      let totalInputTokens = 0;
      let totalOutputTokens = 0;

      for (let i = 0; i < steps; i++) {
        const isFinal = i === steps - 1;
        const stepId = `step-model-${i}` as StepId;
        const requestId = `req-${i}` as RequestId;
        const surfaceSeq = asSeq;
        const fullInputDigest = hash(growingFullInput);
        const fullRequest: ModelRequest = {
          id: requestId,
          callGroupId: requestId,
          attempt: 1,
          agentSessionId,
          runId,
          turnId,
          model: { providerId: 'openai', modelId: 'gpt-5', profileRef: 'openai@1' },
          binding,
          messages: [...growingMessages],
          responses: {
            version: 1,
            binding,
            epochId,
            decision: previousResponseEventId ? { kind: 'append', previousResponseEventId } : { kind: 'new' },
            instructions: systemPrompt,
            fullInput: [...growingFullInput],
            fullInputDigest,
            configurationDigest: configDigest,
            backgroundDigest,
            replaySources: [...replaySources],
            transport: { kind: 'local_replay' },
          },
          responsesOptions: { storage: 'local_stateless' },
          tools: toolSpecs,
          output: { kind: 'text' },
          maxOutputTokens: 1024,
          budget: {
            estimatedInputTokens: 1000 + i * 200,
            reservedTotalTokens: 2024 + i * 200,
            accuracy: 'tokenizer',
          },
          context: {
            surfaceSeq,
            selectedMessageIds: [...selectedIds],
            assemblyHash: fullInputDigest,
            providerVersions: { core: '1', tools: '1', session: '1' },
          },
        };
        fullWireRequestsTotalBytes += Buffer.byteLength(JSON.stringify(fullRequest), 'utf8');

        if (i === 0) {
          await expect(
            commitBatch(
              [ev('model.requested', agentScope, { stepId, request: fullRequest })],
              [
                { kind: 'run', id: runId, lastSeq: runSeq },
                { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
              ],
            ),
          ).rejects.toMatchObject({ code: 'INVALID_COMMAND', message: 'invalid commit structure' });
        }
        stepOrdinal += 1;
        const reqReceipt = await commitBatch(
          [
            ev('step.started', agentScope, {
              step: { id: stepId, turnId, ordinal: stepOrdinal, kind: 'model', status: 'running' },
            }),
            ev('model.requested', agentScope, { stepId, request: slimModelRequest(fullRequest) }),
          ],
          [
            { kind: 'run', id: runId, lastSeq: runSeq },
            { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
          ],
        );
        const requestedEventId = reqReceipt.events[1]!.id;

        const assistantId = `msg-asst-${i}` as MessageId;
        const providerCallId = `call_${i}`;
        const toolCallId = `tc-${i}` as ToolCallId;
        const providerResponseId = `resp_${i}`;
        const toolArg = { target: `file_${i}.ts`, options: 'scan' };
        const outputItems: ModelResponse['continuation']['outputItems'] = isFinal
          ? [
              {
                kind: 'reasoning',
                value: {
                  type: 'reasoning',
                  id: `rs_${i}`,
                  summary: [{ type: 'summary_text', text: `Finished step ${i}` }],
                  encrypted_content: `enc_${i}_${'E'.repeat(512)}`,
                },
              },
              {
                kind: 'message',
                value: {
                  type: 'message',
                  role: 'assistant',
                  id: `m_${i}`,
                  content: [{ type: 'output_text', text: 'All 40 steps complete.' }],
                  phase: 'final_answer',
                },
              },
            ]
          : [
              {
                kind: 'reasoning',
                value: {
                  type: 'reasoning',
                  id: `rs_${i}`,
                  summary: [{ type: 'summary_text', text: `Inspecting step ${i}` }],
                  encrypted_content: `enc_${i}_${'E'.repeat(512)}`,
                },
              },
              {
                kind: 'function_call',
                value: {
                  type: 'function_call',
                  id: `fc_${i}`,
                  call_id: providerCallId,
                  name: 'tool_0',
                  arguments: JSON.stringify(toolArg),
                },
              },
            ];
        const outputDigest = hash(outputItems.map((item) => item.value));
        const stepUsage = { inputTokens: 1000 + i * 200, outputTokens: 200, accuracy: 'reported' as const };
        totalInputTokens += stepUsage.inputTokens;
        totalOutputTokens += stepUsage.outputTokens;
        const response: ModelResponse = {
          requestId,
          providerResponseId,
          content: isFinal ? [{ type: 'text', text: 'All 40 steps complete.' }] : [],
          toolCalls: isFinal
            ? []
            : [
                {
                  outputIndex: 1,
                  providerCallId,
                  toolName: 'tool_0',
                  arguments: { kind: 'json', value: toolArg },
                },
              ],
          continuation: {
            version: 1,
            protocol: 'openai-responses',
            binding,
            epochId,
            responseId: providerResponseId,
            sourceRequestId: requestId,
            requestInputDigest: fullInputDigest,
            configurationDigest: configDigest,
            outputItems,
            outputDigest,
            providerMetadata: {},
            capture: { source: 'wire_json', complete: true },
          },
          turnDisposition: isFinal ? 'final' : 'tool_calls',
          finishReason: isFinal ? 'stop' : 'tool_calls',
          usage: stepUsage,
        };

        const toolCalls = isFinal
          ? []
          : [
              {
                id: toolCallId,
                assistantMessageId: assistantId,
                providerCallId,
                callIndex: 0,
                toolName: 'tool_0',
                toolVersion: '1',
                arguments: { kind: 'json' as const, value: toolArg },
              },
            ];
        const respReceipt = await commitBatch(
          [
            ev('model.responded', agentScope, { stepId, response }, requestedEventId),
            ev('message.assistant.added', agentScope, {
              requestId,
              message: {
                id: assistantId,
                agentSessionId,
                runId,
                turnId,
                role: 'assistant',
                content: response.content,
                toolCalls,
              },
            }),
            ...toolCalls.map((call) =>
              ev('tool.call.requested', agentScope, {
                turnId,
                call,
                executionKey: `ek:${call.id}`,
                policyVersion: 'strict',
                definition: toolDefs[0]!,
              }),
            ),
            ev('step.completed', agentScope, { stepId }),
          ],
          [
            { kind: 'run', id: runId, lastSeq: runSeq },
            { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
          ],
        );
        const respondedEventId = respReceipt.events[0]!.id;
        replaySources.push({
          responseEventId: respondedEventId,
          outputDigest,
          inputStart: growingFullInput.length,
          inputCount: outputItems.length,
          removedOutputOnlyPaths: [],
        });
        for (const item of outputItems) {
          if (item.kind !== 'extension') growingFullInput.push(item.value);
        }
        growingMessages.push({
          role: 'assistant',
          content: response.content,
          calls: toolCalls,
          sourceMessageId: assistantId,
        });
        selectedIds.push(assistantId);
        previousResponseEventId = respondedEventId;

        if (!isFinal) {
          const toolStepId = `step-tool-${i}` as StepId;
          const attemptId = `att-${i}` as AttemptId;
          const toolMessageId = `msg-tool-${i}` as MessageId;
          const toolText = `Output payload for step ${i}: ${'T'.repeat(6144)}`;
          const toolResult = {
            toolCallId,
            outcome: { status: 'success' as const, content: [{ type: 'text' as const, text: toolText }] },
            effect: 'none' as const,
          };
          stepOrdinal += 1;
          await commitBatch(
            [
              ev('step.started', agentScope, {
                step: { id: toolStepId, turnId, ordinal: stepOrdinal, kind: 'tool', status: 'running' },
              }),
              ev('tool.call.started', agentScope, {
                attempt: {
                  id: attemptId,
                  toolCallId,
                  stepId: toolStepId,
                  number: 1,
                  executionKey: `ek:${toolCallId}`,
                  executorInstanceId: 'compact-1',
                  hostEpoch: store.epoch,
                  startedAt: time,
                },
              }),
            ],
            [
              { kind: 'run', id: runId, lastSeq: runSeq },
              { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
            ],
          );
          await commitBatch(
            [
              ev('tool.call.completed', agentScope, { attemptId, result: toolResult }),
              ev('tool.call.settled', agentScope, {
                message: {
                  id: toolMessageId,
                  agentSessionId,
                  runId,
                  turnId,
                  role: 'tool',
                  result: toolResult,
                },
              }),
              ev('step.completed', agentScope, { stepId: toolStepId }),
            ],
            [
              { kind: 'run', id: runId, lastSeq: runSeq },
              { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
            ],
          );
          growingMessages.push({
            role: 'tool',
            callId: toolCallId,
            providerCallId,
            outcome: toolResult.outcome,
            sourceMessageId: toolMessageId,
          });
          growingFullInput.push({
            type: 'function_call_output',
            call_id: providerCallId,
            output: canonicalJson(toolResult.outcome),
          });
          selectedIds.push(toolMessageId);
        } else {
          const totalUsage = {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            accuracy: 'reported' as const,
          };
          await commitBatch(
            [
              ev('turn.completed', agentScope, { turnId, finalMessageId: assistantId, usage: totalUsage }),
              ev('run.completed', runScope, { resultMessageId: assistantId, usage: totalUsage }),
            ],
            [
              { kind: 'run', id: runId, lastSeq: runSeq },
              { kind: 'agent_session', id: agentSessionId, lastSeq: asSeq },
            ],
          );
        }
      }

      const snapshotBeforeClose = await store.snapshot();
      await store.close();

      // Inspect raw SQLite storage footprint and invariants
      const fileBytes = (await stat(filename)).size;
      const db = new Sqlite(filename, { readonly: true });
      try {
        const checkpointRows = db
          .prepare("SELECT snapshot_json FROM checkpoints WHERE projection_name='core'")
          .all();
        expect(checkpointRows).toHaveLength(1);

        const snapshot = checkpointRows[0]!.snapshot_json;
        if (!Buffer.isBuffer(snapshot)) throw new Error('expected a BLOB checkpoint');
        const snapshotBytes = snapshot.length;
        const { state: parsedSnapshot } = readCheckpoint(
          db,
          snapshotBeforeClose.generation,
          snapshotBeforeClose.state.through,
        );
        expect(parsedSnapshot.through).toBe(snapshotBeforeClose.state.through);

        // Verify settled models, surface.requests, and continuations carry zero heavy O(N^2) fields
        expect(Object.keys(parsedSnapshot.surfaces[agentSessionId]!.requests)).toHaveLength(0);
        for (const fact of Object.values(parsedSnapshot.models)) {
          expect(fact.request).not.toHaveProperty('messages');
          expect(fact.request).not.toHaveProperty('tools');
          expect(fact.request.responses).not.toHaveProperty('fullInput');
          expect(fact.request.responses).not.toHaveProperty('instructions');
          if (fact.request.responses.decision.kind === 'append') {
            expect(fact.request.responses.initialSystemPrompt).toBeUndefined();
            expect(fact.request.responses.initialBackground).toBeUndefined();
          }
        }
        for (const block of parsedSnapshot.surfaces[agentSessionId]!.continuations) {
          expect(block.requestPlan).not.toHaveProperty('fullInput');
          expect(block.usage).toBeDefined();
          expect(block.maxOutputTokens).toBe(1024);
        }

        const modelReqRows = db
          .prepare(
            'SELECT m.request_json,d.request_json AS decoded FROM model_requests m JOIN model_requests_decoded d USING(generation,request_id)',
          )
          .all() as { decoded: string; request_json: string }[];
        expect(modelReqRows).toHaveLength(steps);
        expect(modelReqRows.some((row) => row.request_json.startsWith('['))).toBe(true);
        let modelReqBytes = 0;
        for (const row of modelReqRows) {
          modelReqBytes += Buffer.byteLength(row.request_json, 'utf8');
          const parsed = JSON.parse(row.decoded);
          expect(parsed.messages).toBeUndefined();
          expect(parsed.tools).toBeUndefined();
          expect(parsed.responses.fullInput).toBeUndefined();
        }

        const eventReqRow = db
          .prepare(
            "SELECT SUM(length(CAST(payload_json AS BLOB))) AS bytes FROM events WHERE event_type='model.requested'",
          )
          .get() as { bytes: number };
        const modelRequestedEventBytes = Number(eventReqRow.bytes);

        // Legacy baseline: 3x O(N^2) copies (events.payload_json + model_requests + snapshot_json with models+requests+continuations)
        const legacyThreeCopyBytes = fullWireRequestsTotalBytes * 3;
        const actualThreeCopyBytes = modelRequestedEventBytes + modelReqBytes + snapshotBytes;
        const reductionRatio = 1 - actualThreeCopyBytes / legacyThreeCopyBytes;

        // Quantified assertions: >90% reduction vs legacy O(N^2), single-digit MB total DB
        expect(fullWireRequestsTotalBytes).toBeGreaterThan(10 * 1024 * 1024);
        expect(reductionRatio).toBeGreaterThan(0.9);
        expect(snapshotBytes).toBeLessThan(2 * 1024 * 1024);
        expect(modelReqBytes).toBeLessThan(512 * 1024);
        expect(modelRequestedEventBytes).toBeLessThan(512 * 1024);
        expect(fileBytes).toBeLessThan(1.25 * 1024 * 1024);
      } finally {
        db.close();
      }

      // Reopen, rebuild from EventLog, verify deterministic state, session.history, and surfaceReader
      store = await openSqliteStore({ filename, instanceId: 'compact-2', checkpointInterval: 10 });
      const reopened = await store.snapshot();
      expect(reopened.generation).toBe(snapshotBeforeClose.generation);
      expect(reopened.state).toEqual(snapshotBeforeClose.state);

      const rebuilt = await store.rebuild();
      expect(rebuilt.generation).toBeGreaterThan(reopened.generation);
      expect((await store.snapshot()).state).toEqual(snapshotBeforeClose.state);

      const surfaceView = await store.surfaceReader.read(agentSessionId);
      expect(surfaceView.generation).toBe(rebuilt.generation);
      expect('requests' in surfaceView).toBe(false);
      expect(surfaceView.continuations).toHaveLength(steps);
      expect(surfaceView.continuations.every((block) => block.active && block.usage !== undefined)).toBe(
        true,
      );

      const latest = await store.sessionHistory({
        type: 'session.history',
        sessionId,
        limit: 50,
      });
      if (!('messages' in latest) || !latest.nextBefore) throw new Error('Expected another history page');
      const older = await store.sessionHistory({
        type: 'session.history',
        sessionId,
        through: latest.through,
        before: eventPositionCodec.parse(latest.nextBefore),
        limit: 50,
      });
      if (!('messages' in older)) throw new Error('Expected history messages');
      expect(older.nextBefore).toBeUndefined();
      expect([...older.messages, ...latest.messages].map((m) => m.id)).toEqual([
        userMessageId,
        ...Array.from({ length: steps - 1 }, (_, i) => [`req-${i}`, `msg-tool-${i}`]).flat(),
        `req-${steps - 1}`,
        `msg-asst-${steps - 1}`,
      ]);

      const source = surfaceView.items.filter(({ active }) => active).map(({ message }) => message);
      const { runId: _scopeRun, ...surfaceScope } = agentScope;
      await commitBatch(
        [
          ev('surface.compacted', surfaceScope, {
            compaction: {
              id: 'legacy-compaction',
              expectedSurfaceSeq: asSeq,
              replacedMessageIds: source.map(({ id }) => id),
              sourceDigest: hash(source),
              replacement: {
                id: 'legacy-summary' as MessageId,
                agentSessionId,
                runId,
                turnId,
                role: 'user',
                content: [{ type: 'text', text: `${COMPACTION_SUMMARY_MARKER}\nRecorded work.` }],
              },
            },
          }),
        ],
        [{ kind: 'agent_session', id: agentSessionId, lastSeq: asSeq }],
      );
      await store.close();
      store = await openSqliteStore({ filename, instanceId: 'compact-3' });
      expect((await store.sessionUsage(sessionId)).latestCompaction).toEqual({
        completedAt: time,
        replacedCount: source.length,
      });
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
