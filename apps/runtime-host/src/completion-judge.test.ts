import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@saturn-universe/core';
import type {
  AgentSessionId,
  ModelGateway,
  ModelRequest,
  ModelResponse,
  RunConfig,
  RunId,
  TurnId,
} from '@saturn-universe/core';
import type { SemanticCompletionJudgeInput } from '@saturn-universe/runtime';
import { createSemanticCompletionJudge, parseSemanticVerdict } from './completion-judge.js';
import { defaultCapabilities } from './configuration.js';

describe('completion-judge', () => {
  it('parses raw JSON and fenced JSON verdicts and rejects malformed output', () => {
    expect(
      parseSemanticVerdict(
        '{"goalAchieved":false,"isGenuineExternalBlocker":false,"missingCriteria":["missing exploit"],"nextConcreteAction":"debug in gdb"}',
      ),
    ).toEqual({
      goalAchieved: false,
      isGenuineExternalBlocker: false,
      missingCriteria: ['missing exploit'],
      nextConcreteAction: 'debug in gdb',
    });

    expect(
      parseSemanticVerdict(
        '```json\n{"goalAchieved": true, "isGenuineExternalBlocker": false, "missingCriteria": [], "nextConcreteAction": ""}\n```',
      ),
    ).toEqual({
      goalAchieved: true,
      isGenuineExternalBlocker: false,
      missingCriteria: [],
      nextConcreteAction: '',
    });

    expect(parseSemanticVerdict('not json at all')).toBeUndefined();
    expect(parseSemanticVerdict('{"goalAchieved":"yes"}')).toBeUndefined();
  });

  it('builds a bounded low-effort judge request with an isolated session id and no tools', async () => {
    const { judge, generate } = fixture();
    const verdict = await judge(input);
    const captured = generate.mock.calls[0]?.[0];

    expect(verdict).toEqual({
      goalAchieved: false,
      isGenuineExternalBlocker: false,
      missingCriteria: ['no shell'],
      nextConcreteAction: 'inspect stack chain',
    });
    expect(captured?.agentSessionId).toBe('judge-run-1');
    expect(captured?.tools).toEqual([]);
    expect(captured?.output).toEqual({ kind: 'text' });
    expect(captured?.responsesOptions.reasoning).toEqual({ effort: 'low' });
    expect(captured?.maxOutputTokens).toBe(4096);
    expect(captured?.budget.reservedTotalTokens).toBe(captured!.budget.estimatedInputTokens + 4096);
  });

  it('raises the reasoning cap on a truncated response and keeps the same request group', async () => {
    const { judge, generate } = fixture();
    generate.mockImplementationOnce(async (request) => ({
      ...successfulResponse(request),
      finishReason: 'length',
      content: [],
    }));
    await expect(judge(input)).resolves.toMatchObject({ goalAchieved: false });
    const [first, second] = generate.mock.calls.map(([request]) => request);
    expect(first?.maxOutputTokens).toBe(4096);
    expect(second?.maxOutputTokens).toBe(8192);
    expect(second?.callGroupId).toBe(first?.callGroupId);
    expect(second?.id).not.toBe(first?.id);
    expect(second?.attempt).toBe(2);
  });

  it('retries a rate limit once and respects the remaining time, tokens, and attempts', async () => {
    const { judge, generate } = fixture();
    generate.mockRejectedValueOnce(
      Object.assign(new Error('rate limited'), {
        error: {
          code: 'rate_limit',
          retryable: true,
          outcomeUnknown: false,
          usage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
        },
      }),
    );
    await expect(judge({ ...input, remainingTokens: 2200 })).resolves.toMatchObject({ goalAchieved: false });
    expect(generate).toHaveBeenCalledTimes(2);
    for (const [req] of generate.mock.calls) {
      expect(req.maxOutputTokens).toBeLessThan(4096);
      expect(req.budget.reservedTotalTokens).toBeLessThanOrEqual(2200);
    }
    generate.mockClear();
    await expect(judge({ ...input, remainingTimeMs: 0 })).resolves.toBeUndefined();
    await expect(judge({ ...input, remainingTokens: 0 })).resolves.toBeUndefined();
    await expect(judge({ ...input, remainingAttempts: 0 })).resolves.toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
  });
});

const binding = {
  profileId: 'luna',
  profileRevision: '1',
  endpointFingerprint: 'ep',
  credentialScopeRef: 'env:KEY',
  modelId: 'gpt-6-luna',
  codecId: 'saturn-responses' as const,
  codecVersion: 2 as const,
  capabilityDigest: 'cap',
  compatibilityKey: 'compat',
};

function successfulResponse(req: ModelRequest): ModelResponse {
  return {
    requestId: req.id,
    providerResponseId: 'resp-judge',
    content: [
      {
        type: 'text' as const,
        text: '{"goalAchieved":false,"isGenuineExternalBlocker":false,"missingCriteria":["no shell"],"nextConcreteAction":"inspect stack chain"}',
      },
    ],
    toolCalls: [],
    turnDisposition: 'final' as const,
    finishReason: 'stop' as const,
    usage: { inputTokens: 100, outputTokens: 20, accuracy: 'reported' as const },
    continuation: {
      version: 1 as const,
      protocol: 'openai-responses' as const,
      binding,
      epochId: 'e1',
      responseId: 'resp-judge',
      sourceRequestId: req.id,
      requestInputDigest: req.responses.fullInputDigest,
      configurationDigest: req.responses.configurationDigest,
      outputItems: [],
      outputDigest: 'd',
      providerMetadata: { responseId: 'resp-judge' },
      capture: { source: 'wire_json' as const, complete: true },
    },
  };
}

function fixture() {
  let sequence = 0;
  const generate = vi.fn<ModelGateway['generate']>(async (request) => successfulResponse(request));
  const gateway: ModelGateway = {
    describe: vi.fn(async () => ({
      binding,
      capabilities: {
        ...defaultCapabilities,
        structuredOutput: false,
        responses: {
          ...defaultCapabilities.responses,
          reasoningModel: true,
          reasoningEfforts: ['low', 'medium', 'high'] as const,
        },
      },
    })),
    generate,
    execute: generate,
    async *stream() {},
  };
  const judge = createSemanticCompletionJudge({
    gateway,
    hash: (v) => createHash('sha256').update(canonicalJson(v)).digest('hex'),
    id: () => `judge-req-${++sequence}`,
    signal: new AbortController().signal,
  });
  return { judge, generate };
}

const input: SemanticCompletionJudgeInput = {
  runId: 'run-1' as RunId,
  agentSessionId: 'as-main' as AgentSessionId,
  turnId: 'turn-1' as TurnId,
  config: {
    modeRef: 'm1',
    model: { providerId: 'luna', modelId: 'gpt-6-luna', profileRef: 'luna@1' },
    policyVersion: '1',
    toolSetVersion: '6',
    limits: {
      maxModelAttempts: 20,
      maxToolCalls: 20,
      maxSteps: 20,
      maxTotalTokens: 100000,
      wallTimeMs: 60000,
      modelTimeoutMs: 60000,
      toolTimeoutMs: 30000,
      maxParallelTools: 4,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  } as RunConfig,
  userGoal: 'Solve pwn challenge',
  finalAssistantText: 'Only verified leak.',
  todos: [{ id: 'exploit', content: 'Get shell', status: 'completed' }],
  toolSummary: '1. run_process status=success',
  continuationTurnsUsed: 0,
};
