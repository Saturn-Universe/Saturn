import { setTimeout as delay } from 'node:timers/promises';
import { estimateResponsesInputTokens, modelConfiguration, waitForOperation } from '@saturn-universe/core';
import type {
  AgentSessionId,
  Hash,
  ModelGateway,
  ModelGatewayError,
  ModelRequest,
  RequestId,
  ResponsesInputItem,
} from '@saturn-universe/core';
import type {
  SemanticCompletionJudge,
  SemanticCompletionJudgeInput,
  SemanticCompletionVerdict,
} from '@saturn-universe/runtime';

const JUDGE_SYSTEM_PROMPT = [
  'You are a strict completion verifier for an autonomous coding/engineering agent.',
  'Given the user goal, checklist status, recent tool calls, and the agent proposed final answer, decide whether the agent genuinely achieved and empirically verified the user goal, or stopped halfway (e.g., only delivered preliminary analysis, partial results, a workaround, or unverified claims while local tools remain available).',
  'Rules:',
  '1. Missing optional remote host:port, missing source code for a local binary, or a difficult puzzle/bug is NOT a genuine external blocker.',
  '2. Only mark isGenuineExternalBlocker=true if tool evidence shows an unresolvable external failure (permission/approval denied, missing credentials, unreachable required network service).',
  '3. If the agent admits it did not achieve the core objective (for example, an acceptance criterion remains unmet), set goalAchieved=false.',
  '4. Output ONLY a single compact JSON object with exact keys: {"goalAchieved": boolean, "isGenuineExternalBlocker": boolean, "missingCriteria": string[], "nextConcreteAction": string}. No markdown fences, no extra prose.',
].join('\n');

function bounded(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n...[truncated]`;
}

function buildJudgeUserPrompt(input: SemanticCompletionJudgeInput): string {
  const todosText = input.todos.length
    ? input.todos.map((t) => `- [${t.status}] ${t.id}: ${t.content}`).join('\n')
    : '(none)';
  return [
    '## Original User Goal',
    bounded(input.userGoal, 1500),
    '',
    '## Latest Todo Checklist',
    bounded(todosText, 1200),
    '',
    '## Recent Tool Calls',
    bounded(input.toolSummary || '(none)', 1800),
    ...(input.teamReport ? ['', '## Final Worker Reports', bounded(input.teamReport, 2200)] : []),
    '',
    '## Agent Proposed Final Response',
    bounded(input.finalAssistantText, 2500),
  ].join('\n');
}

export function parseSemanticVerdict(rawText: string): SemanticCompletionVerdict | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? trimmed).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof parsed.goalAchieved !== 'boolean' || typeof parsed.isGenuineExternalBlocker !== 'boolean') {
      return undefined;
    }
    const missingCriteria = Array.isArray(parsed.missingCriteria)
      ? parsed.missingCriteria
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, 6)
      : [];
    const nextConcreteAction =
      typeof parsed.nextConcreteAction === 'string' ? parsed.nextConcreteAction.trim().slice(0, 400) : '';
    return {
      goalAchieved: parsed.goalAchieved,
      isGenuineExternalBlocker: parsed.isGenuineExternalBlocker,
      missingCriteria,
      nextConcreteAction,
    };
  } catch {
    return undefined;
  }
}

export function createSemanticCompletionJudge(deps: {
  gateway: ModelGateway;
  hash: Hash;
  id: () => string;
  signal: AbortSignal;
  timeoutMs?: number;
}): SemanticCompletionJudge {
  const timeoutMs = deps.timeoutMs ?? 25_000;
  return async (input) => {
    const maxAttempts = Math.min(2, input.remainingAttempts ?? 2);
    if (deps.signal.aborted || maxAttempts < 1) return undefined;
    const cutoff = performance.now() + (input.remainingTimeMs ?? Infinity);
    const requestTimeout = () =>
      Math.floor(Math.min(timeoutMs, input.config.limits.modelTimeoutMs, cutoff - performance.now()));
    const describeTimeout = requestTimeout();
    if (describeTimeout < 1) return undefined;
    const { binding, capabilities } = await waitForOperation(
      AbortSignal.any([deps.signal, AbortSignal.timeout(describeTimeout)]),
      () => deps.gateway.describe(input.config.model),
    );
    const placement = capabilities.responses.instructionPlacement;
    const userPrompt = buildJudgeUserPrompt(input);
    const fullInput: ResponsesInputItem[] = [
      ...(placement !== 'instructions'
        ? [
            {
              type: 'message' as const,
              role: (placement === 'developer_item' ? 'developer' : 'system') as 'developer' | 'system',
              content: [{ type: 'input_text' as const, text: JUDGE_SYSTEM_PROMPT }],
            },
          ]
        : []),
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: userPrompt }],
      },
    ];
    const reasoning =
      capabilities.responses.reasoningModel && capabilities.responses.reasoningEfforts.includes('low')
        ? { effort: 'low' as const }
        : undefined;
    const callGroupId = deps.id() as RequestId;
    const judgeSessionId = `judge-${input.runId}` as AgentSessionId;
    const configurationDigest = deps.hash(
      modelConfiguration({
        binding,
        instructions: JUDGE_SYSTEM_PROMPT,
        placement,
        tools: [],
        output: { kind: 'text' },
        reasoning,
      }),
    );
    const fullInputDigest = deps.hash(fullInput);
    const instructions = placement === 'instructions' ? JUDGE_SYSTEM_PROMPT : undefined;
    const estimatedInputTokens = estimateResponsesInputTokens({
      responses: { ...(instructions ? { instructions } : {}), fullInput },
      tools: [],
    });
    const tokenWindow = capabilities.contextWindow - estimatedInputTokens;
    let remainingTokens = input.remainingTokens ?? Infinity;
    const request = (id: RequestId, attempt: number, maxOutputTokens: number): ModelRequest => ({
      id,
      callGroupId,
      attempt,
      agentSessionId: judgeSessionId,
      runId: input.runId,
      turnId: input.turnId,
      model: input.config.model,
      binding,
      messages: [
        { role: 'system', content: JUDGE_SYSTEM_PROMPT },
        { role: 'user', content: [{ type: 'text', text: userPrompt }], sourceBackgroundId: 'judge-input' },
      ],
      responses: {
        version: 1,
        binding,
        epochId: deps.hash({ judgeSessionId, turnId: input.turnId, configurationDigest, fullInputDigest }),
        decision: { kind: 'new' },
        ...(instructions ? { instructions } : {}),
        fullInput,
        fullInputDigest,
        configurationDigest,
        replaySources: [],
        transport: { kind: 'local_replay' },
      },
      responsesOptions: {
        storage: 'local_stateless',
        ...(reasoning ? { reasoning } : {}),
      },
      tools: [],
      output: { kind: 'text' },
      maxOutputTokens,
      budget: {
        estimatedInputTokens,
        reservedTotalTokens: estimatedInputTokens + maxOutputTokens,
        accuracy: 'conservative_estimate',
      },
      context: {
        surfaceSeq: 0,
        selectedMessageIds: [],
        assemblyHash: fullInputDigest,
        providerVersions: {},
      },
    });
    const reasoningModel = capabilities.responses.reasoningModel;
    let desiredOutput = reasoningModel ? 4096 : 1024;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptTimeout = requestTimeout();
      const maxOutput = Math.min(
        desiredOutput,
        capabilities.maxOutputTokens,
        tokenWindow,
        remainingTokens - estimatedInputTokens,
      );
      if (deps.signal.aborted || attemptTimeout < 1 || maxOutput < (reasoningModel ? 256 : 128))
        return undefined;
      const input = request(attempt === 1 ? callGroupId : (deps.id() as RequestId), attempt, maxOutput);
      const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(attemptTimeout)]);
      try {
        const response = await waitForOperation(signal, () =>
          deps.gateway.generate(input, { signal, timeoutMs: attemptTimeout }),
        );
        const output = response.content
          .flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('\n');
        if (response.finishReason === 'stop') {
          const verdict = parseSemanticVerdict(output);
          if (verdict) return verdict;
        }
        if (response.finishReason !== 'length' && response.finishReason !== 'stop') return undefined;
        const { usage } = response;
        remainingTokens -=
          usage.accuracy === 'reported'
            ? usage.inputTokens + usage.outputTokens
            : input.budget.reservedTotalTokens;
        if (reasoningModel && (response.finishReason === 'length' || !output.trim())) desiredOutput = 8192;
      } catch (error) {
        const providerError = (error as Partial<ModelGatewayError> | undefined)?.error;
        if (deps.signal.aborted || !(providerError?.retryable || signal.aborted)) return undefined;
        const usage = providerError?.usage;
        remainingTokens -=
          usage?.accuracy === 'reported'
            ? usage.inputTokens + usage.outputTokens
            : input.budget.reservedTotalTokens;
      }
      if (attempt < maxAttempts && cutoff - performance.now() > 250) {
        try {
          await delay(250, undefined, { signal: deps.signal });
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  };
}
