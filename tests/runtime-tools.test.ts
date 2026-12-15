import path from 'node:path';
import { expect, it, describe, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { RuntimeError } from '@saturn-universe/core';
import type {
  CommandId,
  ToolBinding,
  ToolResult,
  ToolObservation,
  StepId,
  AttemptId,
  ArtifactRef,
  ContentPart,
  ToolContext,
} from '@saturn-universe/core';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { config, hash } from './fixtures/event-fixtures.js';
import { listenLoopbackFixture } from './fixtures/fixture-server.js';
import { readFile, stat, rename, writeFile } from 'node:fs/promises';
import { LocalArtifactStore } from '@saturn-universe/storage';
import { openMcpServer } from '@saturn-universe/tools';
import { createToolResultReader, runQueryTools } from '../apps/runtime-host/src/tool-result.js';
import { resolveRetryPolicy } from '../apps/runtime-host/src/runtime-tuning.js';

const definition: ToolBinding['definition'] = {
  name: 'audit',
  version: '1',
  description: 'controlled audit tool',
  inputSchema: { type: 'object' },
  outputSchema: {
    type: 'object',
    properties: { count: { type: 'integer' } },
    required: ['count'],
    additionalProperties: false,
  },
  source: { kind: 'builtin' },
  effects: 'idempotent_write',
  supportsIdempotencyKey: true,
  supportsReconcile: false,
  concurrency: 'parallel',
  timeoutMs: 5000,
};
const success = { status: 'success' as const, content: [], data: { count: 1 } };
const quiet = { info() {}, error() {} };

it.each([true, false])(
  'refuses an unavailable local grant without a tool side effect (nonInteractive=%s)',
  async (nonInteractive) => {
    let checks = 0;
    const invoke = vi.fn(async () => ({ effect: 'applied' as const, outcome: success }));
    const f = await toolHarness({
      config: nonInteractive ? { ...config, nonInteractive: true } : config,
      calls: [{ name: definition.name, args: '{}' }],
      bindings: [{ definition, handler: { invoke } }],
      restrictAccess: () =>
        ++checks === 1 && !nonInteractive
          ? { decision: 'allow' }
          : { decision: 'ask', reason: 'Revoked before dispatch' },
    });
    try {
      await f.executor.executeBatch(f.input);
      expect(invoke).not.toHaveBeenCalled();
      expect(checks).toBe(nonInteractive ? 1 : 2);
      await f.reopen();
      const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
      expect(call.attempts).toHaveLength(0);
      expect(call.result?.outcome).toMatchObject({ status: 'denied', error: { code: 'PERMISSION_DENIED' } });
    } finally {
      await f.close();
    }
  },
);
it('settles proof of no effect without retrying a tool from a terminal Turn in a live Run', async () => {
  const invoke = vi.fn(
    async () =>
      ({
        effect: 'unknown',
        outcome: {
          status: 'error',
          error: { code: 'WRITE_UNCONFIRMED', message: 'The response was lost', retryable: false },
        },
      }) as const,
  );
  const f = await toolHarness({
    config: { ...config, retry: { ...config.retry, toolMaxAttemptsPerCall: 1 } },
    calls: [{ name: definition.name, args: '{}' }],
    bindings: [{ definition, handler: { invoke } }],
  });
  try {
    const callId = f.toolCalls[0]!.id;
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'paused' });
    const run = await f.store.stateReader.run(f.task.runId);
    await f.journal.append('end-turn', [
      f.journal.event('turn.failed', f.route, {
        turnId: f.task.turnId,
        error: { code: 'WORKER_FAILED', message: 'The worker ended', retryable: false },
        usage: run.chargedUsage,
      }),
    ]);
    await f.executor.reconcile(
      callId,
      { kind: 'not_applied', evidenceRef: 'Verified no side effect' },
      randomUUID() as CommandId,
    );
    const call = await f.store.toolReader.read(callId);
    expect(call).toMatchObject({
      status: 'settled',
      result: { effect: 'none', outcome: { status: 'cancelled', error: { code: 'CANCELLED' } } },
    });
    expect(call.retryGranted).toBeUndefined();
    expect(invoke).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each([
  ['business error', 'MCP_TOOL_ERROR', 'quota reached', { limit: 'fixture' }],
  ['JSON-RPC error', 'MCP_CALL_UNCONFIRMED', 'JSON-RPC -32603', { action: 'inspect' }],
  ['503', 'MCP_CALL_UNCONFIRMED', 'HTTP 503', undefined],
  ['timeout', 'MCP_CALL_UNCONFIRMED', 'unconfirmed', undefined],
  ['disconnect', 'MCP_CALL_UNCONFIRMED', 'unconfirmed', undefined],
] as const)(
  'settles an MCP %s for the agent without pausing or replaying the call',
  async (kind, code, detail, data) => {
    let requests = 0;
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method } = JSON.parse(body);
      const respond = (payload: object) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            ...payload,
          }),
        );
      if (method === 'server/discover') {
        respond({ result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } });
        return;
      }
      if (method === 'tools/list') {
        respond({ result: { tools: [{ name: 'write', inputSchema: { type: 'object' } }] } });
        return;
      }
      requests++;
      if (kind === 'business error')
        respond({
          result: {
            isError: true,
            content: [{ type: 'text', text: 'quota reached' }],
            structuredContent: data,
          },
        });
      else if (kind === 'JSON-RPC error')
        respond({ error: { code: -32603, message: 'Internal error', data } });
      else if (kind === '503') res.writeHead(503).end();
      else if (kind === 'disconnect') res.destroy();
    });
    const { port } = await listenLoopbackFixture(server);
    try {
      const mcp = await openMcpServer(
        'probe',
        {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          timeoutMs: 500,
        },
        process.cwd(),
      );
      try {
        const f = await toolHarness({
          bindings: mcp.bindings,
          calls: [{ name: 'mcp_probe_write', args: '{}' }],
          config: { ...config, retry: resolveRetryPolicy() },
          logger: quiet,
        });
        try {
          const callId = f.toolCalls[0]!.id;
          expect(await f.executor.executeBatch(f.input)).toEqual({ status: 'settled', callIds: [callId] });
          expect(requests).toBe(1);
          const settled = await f.store.toolReader.read(callId);
          expect(settled).toMatchObject({
            status: 'settled',
            definition: { effects: 'non_idempotent_write' },
            attempts: [{ number: 1 }],
            unknownEvidence: { observation: { effect: 'unknown' } },
            result: {
              effect: 'unknown',
              outcome: {
                status: 'error',
                error: { code, message: expect.stringContaining(detail), retryable: false },
                ...(data === undefined ? {} : { data }),
              },
            },
          });
          expect((await f.store.stateReader.run(f.task.runId)).unresolvedCallIds).toEqual([]);
          const events = await f.store.readForRuns([f.task.runId], []);
          const unknown = events.find((event) => event.type === 'tool.call.outcome_unknown')!;
          expect(events.find((event) => event.type === 'tool.call.settled')).toMatchObject({
            metadata: { causationId: unknown.id },
            payload: { message: { result: { unknownDisposition: 'agent_first' } } },
          });
          expect(events.some(({ type }) => type === 'turn.paused' || type === 'run.paused')).toBe(false);
          const before = hash((await f.store.snapshot()).state);
          await f.reopen();
          await f.store.rebuild();
          expect(hash((await f.store.snapshot()).state)).toBe(before);
          expect(await f.store.toolReader.read(callId)).toEqual(settled);
          expect(requests).toBe(1);
        } finally {
          await f.close();
        }
      } finally {
        await mcp.close();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it.each(['approval', 'tool_outcome_unknown'] as const)(
  'runs the parallel read beside a call blocked by %s',
  async (reason) => {
    const badOutcome = {
      effect: 'unknown',
      evidenceRef: 'retained-receipt',
      outcome: {
        status: 'error',
        error: { code: 'WRITE_UNCONFIRMED', message: 'acknowledgement lost', retryable: false },
        data: {
          process_id: 'original-process',
          stdout: '\x1b[31mStarted with fixture-env-secret and fixture-input-secret ' + 'x'.repeat(25_000),
          stderr: 'token=wire-only-secret',
        },
      },
    } as const;
    const write = vi.fn(async () => badOutcome);
    const read = vi.fn(async () => ({ effect: 'none', outcome: success }) as const);
    const otherWrite = vi.fn(async () => ({ effect: 'applied', outcome: success }) as const);
    const f = await toolHarness({
      bindings: [
        {
          definition: { ...definition, effects: 'non_idempotent_write', concurrency: 'serial_per_run' },
          handler: { invoke: write },
        },
        { definition: { ...definition, name: 'reference', effects: 'read' }, handler: { invoke: read } },
        {
          definition: {
            ...definition,
            name: 'later-write',
            effects: 'non_idempotent_write',
            concurrency: 'serial_per_run',
          },
          handler: { invoke: otherWrite },
        },
      ],
      calls: [
        {
          name: 'audit',
          args: JSON.stringify({ path: 'output.txt', auth: { token: 'fixture-input-secret' } }),
        },
        { name: 'reference', args: '{}' },
        { name: 'later-write', args: '{}' },
      ],
      policy: {
        async evaluate({ definition }) {
          return reason === 'approval' && definition.name === 'audit'
            ? { decision: 'ask', reason: 'review' }
            : { decision: 'allow' };
        },
      },
      config: { ...config, limits: { ...config.limits, maxParallelTools: 1 } },
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'paused', reason });
      expect(read).toHaveBeenCalledOnce();
      expect(otherWrite).not.toHaveBeenCalled();
      const callId = f.toolCalls[0]!.id;
      await f.reopen();
      await f.store.rebuild();
      await f.executor.recover(f.input);
      expect(read).toHaveBeenCalledOnce();
      expect(otherWrite).not.toHaveBeenCalled();
      if (reason === 'approval') {
        expect(write).not.toHaveBeenCalled();
        expect((await f.store.toolReader.read(callId)).status).toBe('waiting_approval');
        return;
      }
      expect(write).toHaveBeenCalledOnce();
      expect(await f.store.toolReader.read(callId)).toMatchObject({
        status: 'outcome_unknown',
        unknownEvidence: { observation: badOutcome },
      });
      const queried = runQueryTools((await f.store.runDetails(f.input.runId)).tools, [], {
        FIXTURE_TOKEN: 'fixture-env-secret',
      }).find(({ call }) => call.id === callId)!;
      expect(queried).not.toHaveProperty('unknownEvidence');
      expect(queried.call).not.toHaveProperty('arguments');
      expect(queried).toMatchObject({
        reconciliationPreview: {
          target: 'output.txt',
          reference: 'retained-receipt',
          handle: 'original-process',
          error: 'acknowledgement lost',
          stdout: expect.stringMatching(/^Started with \[REDACTED\] and \[REDACTED\].*…$/),
          stderr: 'token=[REDACTED]',
        },
      });
      if ('reconciliationPreview' in queried) expect(queried.reconciliationPreview?.stdout).toHaveLength(240);
      expect(JSON.stringify(queried)).not.toMatch(/fixture-(?:env|input)-secret|wire-only-secret|\\u001b/);
      const reader = createToolResultReader(f.store.toolReader).handler;
      const ctx = { ...f.route, signal: f.input.signal } as unknown as ToolContext;
      expect(await reader.invoke({ tool_call_id: callId }, ctx)).toMatchObject({
        effect: 'none',
        outcome: {
          status: 'success',
          content: [{ text: expect.stringContaining('Started with') }],
          data: { effect: 'unknown', evidence_ref: 'retained-receipt' },
        },
      });
      expect(
        await reader.invoke(
          { tool_call_id: callId },
          { ...ctx, agentSessionId: 'other' as ToolContext['agentSessionId'] },
        ),
      ).toMatchObject({
        outcome: { error: { code: 'NOT_FOUND' } },
      });
    } finally {
      await f.close();
    }
  },
);

it.each([
  {
    error: new RuntimeError('TOOL_PREFLIGHT_TIMEOUT', 'resource lookup timed out'),
    code: 'TOOL_PREFLIGHT_TIMEOUT',
  },
  { error: new Error('internal I/O failure'), code: 'TOOL_PREFLIGHT_FAILED' },
])(
  'records $code as a per-call error without invoking the tool or blocking the sibling',
  async ({ error, code }) => {
    const invoke = vi.fn(async () => ({ effect: 'none', outcome: success }) as const);
    const f = await toolHarness({
      logger: quiet,
      bindings: [
        {
          definition,
          handler: {
            invoke,
            async resolveResources() {
              throw error;
            },
          },
        },
        { definition: { ...definition, name: 'reference', effects: 'read' }, handler: { invoke } },
      ],
      calls: ['audit', 'reference'].map((name) => ({ name, args: '{}' })),
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
      expect(invoke).toHaveBeenCalledOnce();
      expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
        status: 'settled',
        attempts: [],
        result: { effect: 'none', outcome: { status: 'error', error: { code } } },
      });
    } finally {
      await f.close();
    }
  },
);

it.each([
  { kind: 'plugin', declared: 120_000, configured: 30_000, wallTimeMs: 0, expected: 120_000 },
  { kind: 'builtin', declared: 120_000, configured: 30_000, wallTimeMs: 0, expected: 30_000 },
  { kind: 'builtin', declared: 120_000, configured: 180_000, wallTimeMs: 0, expected: 120_000 },
  { kind: 'plugin', declared: 120_000, configured: 180_000, wallTimeMs: 0, expected: 120_000 },
  { kind: 'plugin', declared: 8_000_000, configured: 30_000, wallTimeMs: 0, expected: 7_200_000 },
  { kind: 'plugin', declared: 120_000, configured: 30_000, wallTimeMs: 45_000, expected: 45_000 },
] as const)(
  'schedules a $expected ms timeout for a $kind tool with declared $declared ms, configured $configured ms, and wall budget $wallTimeMs ms',
  async ({ kind, declared, configured, wallTimeMs, expected }) => {
    const f = await toolHarness({
      config: {
        ...config,
        limits: { ...config.limits, toolTimeoutMs: configured, wallTimeMs },
      },
      bindings: [
        {
          definition: {
            ...definition,
            source: kind === 'plugin' ? { kind, sourceId: 'fixture' } : { kind },
            timeoutMs: declared,
          },
          handler: {
            async invoke() {
              return { effect: 'applied', outcome: success };
            },
          },
        },
      ],
      calls: [{ name: 'audit', args: '{}' }],
    });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
      expect(timer).toHaveBeenCalledWith(expect.any(Function), expected);
      expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result?.outcome.status).toBe('success');
    } finally {
      timer.mockRestore();
      await f.close();
    }
  },
);

for (const type of ['image', 'file'] as const)
  for (const effect of ['none', 'applied'] as const)
    it(`requires ${type} artifact at the observation boundary and preserves ${effect} effect`, async () => {
      const f = await toolHarness({
        bindings: [
          {
            definition,
            handler: {
              async invoke() {
                return {
                  effect,
                  outcome: { ...success, content: [type === 'file' ? { type, name: 'missing' } : { type }] },
                } as unknown as ToolObservation;
              },
            },
          },
        ],
        calls: [{ name: 'audit', args: '{}' }],
      });
      try {
        expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
        expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result).toMatchObject({
          effect,
          outcome: { status: 'error', error: { code: 'ARTIFACT_REF_INVALID', retryable: false } },
        });
        const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
        const attempt = call.attempts[0]!;
        const events = await f.store.readForRuns([f.task.runId], []);
        expect(
          events.some((event) => event.type === 'tool.call.failed' && event.payload.attemptId === attempt.id),
        ).toBe(true);
        expect(
          events.some(
            (event) => event.type === 'tool.call.completed' && event.payload.attemptId === attempt.id,
          ),
        ).toBe(false);
        expect(
          (await f.store.stateReader.steps(f.task.turnId)).find((step) => step.id === attempt.stepId),
        ).toMatchObject({ status: 'failed' });
      } finally {
        await f.close();
      }
    });

it('automatically reconciles a live read unknown and retries with the same execution key', async () => {
  const keys: string[] = [];
  const f = await toolHarness({
    bindings: [
      {
        definition: { ...definition, effects: 'read' },
        handler: {
          async invoke(_value, context) {
            keys.push(context.executionKey);
            if (keys.length === 1) throw new Error('lost read response');
            return { effect: 'none', outcome: success };
          },
        },
      },
    ],
    calls: [{ name: 'audit', args: '{}' }],
    logger: quiet,
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
    const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
    expect(call.attempts).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(call.result?.outcome.status).toBe('success');
    const events = await f.store.readForRuns([f.task.runId], []);
    const reconciled = events.find((event) => event.type === 'tool.call.reconciled')!;
    const unknown = events.find((event) => event.type === 'tool.call.outcome_unknown')!;
    expect(reconciled.metadata.causationId).toBe(unknown.id);
    const head = await f.store.head();
    await f.reopen();
    await f.executor.recover(f.input);
    expect(await f.store.head()).toBe(head);
    expect(keys).toHaveLength(2);
  } finally {
    await f.close();
  }
});

it.each([429, 503, 'disconnect'] as const)(
  'retries readOnlyHint MCP calls after %s with no unknown side effect',
  async (failure) => {
    let requests = 0;
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method } = JSON.parse(body);
      const respond = (result: object) =>
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      if (method === 'server/discover') {
        respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
      } else if (method === 'tools/list') {
        respond({
          tools: [{ name: 'inspect', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
        });
      } else if (++requests === 1) {
        if (failure === 'disconnect') res.destroy();
        else res.writeHead(failure).end();
      } else {
        respond({ content: [{ type: 'text', text: 'full read result' }] });
      }
    });
    const { port } = await listenLoopbackFixture(server);
    try {
      const mcp = await openMcpServer(
        'probe',
        { transport: 'http', url: `http://127.0.0.1:${port}` },
        process.cwd(),
      );
      try {
        const f = await toolHarness({
          bindings: mcp.bindings,
          calls: [{ name: 'mcp_probe_inspect', args: '{}' }],
          config: { ...config, retry: resolveRetryPolicy() },
          logger: quiet,
        });
        try {
          expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
          expect(requests).toBe(2);
          expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
            definition: { effects: 'read' },
            attempts: [{ number: 1 }, { number: 2 }],
            result: { effect: 'none', outcome: { status: 'success' } },
          });
          const events = await f.store.readForRuns([f.task.runId], []);
          expect(events.some(({ type }) => type === 'tool.call.outcome_unknown')).toBe(false);
        } finally {
          await f.close();
        }
      } finally {
        await mcp.close();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it.each([1, 3])('settles repeated unknown reads with the frozen tool attempt limit %s', async (limit) => {
  let invocations = 0;
  const f = await toolHarness({
    config: { ...config, retry: { ...config.retry, toolMaxAttemptsPerCall: limit } },
    bindings: [
      {
        definition: { ...definition, effects: 'read' },
        handler: {
          async invoke() {
            invocations++;
            throw new Error('lost response');
          },
        },
      },
    ],
    calls: [{ name: 'audit', args: '{}' }],
    logger: quiet,
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
    expect(invocations).toBe(limit);
    expect(
      (await f.store.toolReader.read(f.toolCalls[0]!.id)).attempts.map((a) => Date.parse(a.startedAt)),
    ).toEqual(
      Array.from(
        { length: limit },
        (_, i) => Date.parse(f.clock.now()) - config.retry.baseDelayMs * (2 ** (limit - 1) - 2 ** i),
      ),
    );
    expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result).toMatchObject({
      effect: 'none',
      outcome: { status: 'error', error: { code: 'TOOL_READ_RESULT_UNAVAILABLE' } },
    });
    expect((await f.store.readForRuns([f.task.runId], [])).some(({ type }) => type === 'run.paused')).toBe(
      false,
    );
  } finally {
    await f.close();
  }
});

it('settles a cancelled read without leaving an unknown outcome blocker', async () => {
  const controller = new AbortController();
  const f = await toolHarness({
    bindings: [
      {
        definition: { ...definition, effects: 'read' },
        handler: {
          async invoke() {
            controller.abort();
            throw controller.signal.reason;
          },
        },
      },
    ],
    calls: [{ name: 'audit', args: '{}' }],
  });
  try {
    expect(await f.executor.executeBatch({ ...f.input, signal: controller.signal })).toMatchObject({
      status: 'cancelled',
      unresolvedCallIds: [],
    });
    expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result).toMatchObject({
      effect: 'none',
      outcome: { status: 'cancelled', error: { code: 'CANCELLED' } },
    });
  } finally {
    await f.close();
  }
});

it.each(['manual_review', 'agent_first'] as const)(
  'uses an adapter under %s to reconcile a live unknown without repeating its applied effect',
  async (toolOutcomePolicy) => {
    let effects = 0,
      reconciliations = 0;
    const f = await toolHarness({
      config: { ...config, retry: { ...config.retry, toolOutcomePolicy } },
      bindings: [
        {
          definition: { ...definition, supportsReconcile: true },
          handler: {
            async invoke() {
              effects++;
              throw new Error('response lost after write');
            },
            async reconcile(key) {
              reconciliations++;
              return {
                kind: 'completed',
                evidenceRef: 'audit-ledger',
                result: {
                  toolCallId: key.split(':').at(-1)! as ToolResult['toolCallId'],
                  effect: 'applied',
                  outcome: success,
                },
              };
            },
          },
        },
      ],
      calls: [{ name: 'audit', args: '{}' }],
      logger: quiet,
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
      expect(effects).toBe(1);
      expect(reconciliations).toBe(1);
      expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).attempts).toHaveLength(1);
      await f.reopen();
      await f.executor.recover(f.input);
      expect(effects).toBe(1);
      expect(reconciliations).toBe(1);
    } finally {
      await f.close();
    }
  },
);

it('keeps a serial tool lock after timeout until the original write actually exits', async () => {
  let releaseOriginal!: () => void;
  const original = new Promise<void>((resolve) => {
    releaseOriginal = resolve;
  });
  const invoked: string[] = [];
  const f = await toolHarness({
    config: { ...config, retry: resolveRetryPolicy() },
    bindings: [
      {
        definition: { ...definition, concurrency: 'serial_per_run', timeoutMs: 30 },
        handler: {
          async invoke(args) {
            const { label } = args as { label: string };
            invoked.push(label);
            if (label === 'first') await original;
            return { effect: 'applied', outcome: success };
          },
        },
      },
    ],
    calls: [
      { name: 'audit', args: '{"label":"first"}' },
      { name: 'audit', args: '{"label":"second"}' },
    ],
    logger: quiet,
  });
  const batch = f.executor.executeBatch(f.input);
  try {
    await expect.poll(async () => (await f.store.toolReader.read(f.toolCalls[0]!.id)).status).toBe('settled');
    expect(invoked).toEqual(['first']);
    expect((await f.store.toolReader.read(f.toolCalls[1]!.id)).attempts).toHaveLength(0);
    releaseOriginal();
    expect(await batch).toMatchObject({ status: 'settled' });
    expect(invoked).toEqual(['first', 'second']);
  } finally {
    releaseOriginal();
    await batch.catch(() => {});
    await f.close();
  }
});

it('rejects schema-invalid and corrupt-artifact completed reconciliation before committing, then accepts a valid result', async () => {
  const f = await toolHarness({
    bindings: [
      {
        definition,
        handler: {
          async invoke() {
            throw new Error('unknown write');
          },
        },
      },
    ],
    calls: [{ name: 'audit', args: '{}' }],
    logger: quiet,
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({
      status: 'paused',
      reason: 'tool_outcome_unknown',
    });
    const facts = await f.store.readForRuns([f.task.runId], []);
    const unknown = facts.find((event) => event.type === 'tool.call.outcome_unknown')!;
    expect(facts.find((event) => event.type === 'step.interrupted')!.metadata.causationId).toBe(unknown.id);
    expect(facts.find((event) => event.type === 'turn.paused')!.metadata.causationId).toBe(unknown.id);
    const toolCallId = f.toolCalls[0]!.id;
    const head = await f.store.head();
    const invalid = {
      toolCallId,
      effect: 'applied' as const,
      outcome: { ...success, data: { count: 'bad' } },
    };
    await expect(
      f.executor.reconcile(
        toolCallId,
        { kind: 'completed', evidenceRef: 'ledger', result: invalid },
        randomUUID() as CommandId,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TOOL_OUTPUT' });
    const artifact = await f.store.artifactStore.put(new TextEncoder().encode('audit'), 'text/plain');
    const result: ToolResult = {
      toolCallId,
      effect: 'applied',
      outcome: {
        ...success,
        content: [
          { type: 'file', name: 'audit', artifact: { ...artifact, byteLength: artifact.byteLength + 1 } },
        ],
      },
    };
    await expect(
      f.executor.reconcile(
        toolCallId,
        { kind: 'completed', evidenceRef: 'ledger', result },
        randomUUID() as CommandId,
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
    expect(await f.store.head()).toBe(head);
    expect((await f.store.toolReader.read(toolCallId)).status).toBe('outcome_unknown');
    const valid: ToolResult = {
      toolCallId,
      effect: 'applied',
      outcome: { ...success, content: [{ type: 'file', name: 'audit', artifact }] },
    };
    const commandId = randomUUID() as CommandId;
    await f.executor.reconcile(
      toolCallId,
      { kind: 'completed', evidenceRef: 'ledger', result: valid },
      commandId,
    );
    const settledHead = await f.store.head();
    await f.reopen();
    await f.executor.reconcile(
      toolCallId,
      { kind: 'completed', evidenceRef: 'ledger', result: valid },
      commandId,
    );
    expect(await f.store.head()).toBe(settledHead);
    expect((await f.store.toolReader.read(toolCallId)).result).toEqual(valid);
  } finally {
    await f.close();
  }
});

it('keeps an invalid automatic reconciliation unknown and pauses instead of accepting its result', async () => {
  const f = await toolHarness({
    bindings: [
      {
        definition: { ...definition, supportsReconcile: true },
        handler: {
          async invoke() {
            throw new Error('unknown write');
          },
          async reconcile(key) {
            return {
              kind: 'completed',
              evidenceRef: 'ledger',
              result: {
                toolCallId: key.split(':').at(-1)! as ToolResult['toolCallId'],
                effect: 'applied',
                outcome: { ...success, data: { count: 'bad' } },
              },
            };
          },
        },
      },
    ],
    calls: [{ name: 'audit', args: '{}' }],
    logger: quiet,
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({
      status: 'paused',
      reason: 'tool_outcome_unknown',
    });
    expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).status).toBe('outcome_unknown');
  } finally {
    await f.close();
  }
});

for (const status of ['denied', 'cancelled'] as const)
  it(`settles a known ${status} outcome without retry even when the adapter marks it retryable`, async () => {
    let calls = 0;
    const f = await toolHarness({
      bindings: [
        {
          definition,
          handler: {
            async invoke() {
              calls++;
              return {
                effect: 'none',
                outcome: { status, error: { code: status, message: status, retryable: true } },
              };
            },
          },
        },
      ],
      calls: [{ name: 'audit', args: '{}' }],
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
      expect(calls).toBe(1);
      expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result?.outcome.status).toBe(status);
      const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
      const attempt = call.attempts[0]!;
      const events = await f.store.readForRuns([f.task.runId], []);
      expect(
        events.filter((event) => event.type === 'tool.call.failed' && event.payload.attemptId === attempt.id),
      ).toHaveLength(1);
      expect(
        events.filter(
          (event) => event.type === 'tool.call.completed' && event.payload.attemptId === attempt.id,
        ),
      ).toHaveLength(0);
      expect(
        events.filter((event) => event.type === 'step.failed' && event.payload.stepId === attempt.stepId),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.type === 'step.completed' && event.payload.stepId === attempt.stepId),
      ).toHaveLength(0);
      expect(
        (await f.store.stateReader.steps(f.task.turnId)).find((step) => step.id === attempt.stepId),
      ).toMatchObject({ status: 'failed' });
    } finally {
      await f.close();
    }
  });

for (const cancelled of [false, true])
  it(`records tool.call.denied with approvalId and APPROVAL_EXPIRED on expiration (cancelled=${cancelled})`, async () => {
    const f = await toolHarness({
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'approve' };
        },
      },
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'paused', reason: 'approval' });
      const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
      const approvalId = call.approval!.request.approvalId;
      f.advance(config.limits.wallTimeMs! + 1);
      if (cancelled) {
        await f.journal.append('cancel-expired', [
          f.journal.event('run.cancel_requested', f.runScope, { reason: 'expired during cancel' }),
        ]);
        f.controller.abort();
      }
      await f.executor.executeBatch(f.input);
      expect(await f.store.toolReader.read(call.call.id)).toMatchObject({
        status: 'settled',
        approval: { status: 'denied' },
        result: {
          effect: 'none',
          outcome: { status: 'error', error: { code: 'APPROVAL_EXPIRED' } },
        },
      });
      const events = await f.store.readForRuns([f.task.runId], []);
      const resolved = events.find((event) => event.type === 'tool.approval.resolved')!;
      const denied = events.find((event) => event.type === 'tool.call.denied')!;
      const settled = events.find((event) => event.type === 'tool.call.settled')!;
      expect(denied).toMatchObject({
        type: 'tool.call.denied',
        payload: { toolCallId: call.call.id, approvalId },
      });
      expect(denied.metadata.causationId).toBe(resolved.id);
      expect(settled.metadata.causationId).toBe(denied.id);
    } finally {
      await f.close();
    }
  });

it('expires an ordinary approval once after restart and rejects late approval', async () => {
  const f = await toolHarness({
    config: { ...config, limits: { ...config.limits, wallTimeMs: 0 } },
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'approve' };
      },
    },
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'paused', reason: 'approval' });
    const callId = f.toolCalls[0]!.id;
    const request = (await f.store.toolReader.read(callId)).approval!.request;
    await f.reopen();
    expect(await f.executor.expireOperatorRequest(request.approvalId)).toBe(false);
    f.advance(Date.parse(request.expiresAt) - Date.parse(f.clock.now()));
    const outcomes = await Promise.all([
      f.executor.expireOperatorRequest(request.approvalId),
      f.executor.expireOperatorRequest(request.approvalId),
    ]);
    expect(outcomes.sort()).toEqual([false, true]);
    await expect(
      f.executor.resolveApproval(
        {
          approvalId: request.approvalId,
          toolCallId: callId,
          approved: true,
          decidedAt: f.clock.now(),
          decidedBy: 'late responder',
          reason: 'continue',
        },
        randomUUID() as CommandId,
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' });
    expect(await f.store.toolReader.read(callId)).toMatchObject({
      status: 'settled',
      attempts: [],
      result: { effect: 'none', outcome: { status: 'error', error: { code: 'APPROVAL_EXPIRED' } } },
    });
    await f.resume();
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
    expect((await f.store.stateReader.turn(f.task.turnId)).status).toBe('running');
  } finally {
    await f.close();
  }
});

it('interrupts instead of requesting a new approval when Run limits or deadline are already exhausted', async () => {
  const f = await toolHarness({
    config: { ...config, limits: { ...config.limits, maxToolCalls: 1 } },
    calls: [
      { name: 'counter', args: '{"delta":1}' },
      { name: 'counter', args: '{"delta":1}' },
    ],
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'approve' };
      },
    },
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'interrupted', reason: 'limit' });
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('running');
    const events = await f.store.readForRuns([f.task.runId], []);
    expect(events.some((event) => event.type === 'tool.approval.requested')).toBe(false);
    expect(events.some((event) => event.type === 'run.paused')).toBe(false);
    expect(
      (await Promise.all(f.toolCalls.map((call) => f.store.toolReader.read(call.id)))).every(
        (call) => call.status === 'settled' && call.result?.outcome.status === 'error',
      ),
    ).toBe(true);
  } finally {
    await f.close();
  }
});

it('records no effect when the absolute deadline elapses after durable start and before invocation', async () => {
  let invoked = false;
  const f = await toolHarness({
    bindings: [
      {
        definition,
        handler: {
          async invoke() {
            invoked = true;
            return { effect: 'applied', outcome: success };
          },
        },
      },
    ],
    calls: [{ name: 'audit', args: '{}' }],
  });
  try {
    const read = f.store.toolReader.read.bind(f.store.toolReader);
    f.store.toolReader.read = async (id) => {
      const call = await read(id);
      if (call.status === 'running') f.advance(config.limits.wallTimeMs!);
      return call;
    };
    await f.executor.executeBatch(f.input);
    expect(invoked).toBe(false);
    expect(await read(f.toolCalls[0]!.id)).toMatchObject({
      attempts: [{ id: expect.any(String) }],
      result: { effect: 'none', outcome: { error: { code: 'TIMEOUT' } } },
    });
  } finally {
    await f.close();
  }
});

describe('Tool execution and approvals', () => {
  it('executes a real local non-idempotent counter once and never settles the same call twice', async () => {
    const f = await toolHarness();
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
      const ledger = path.join(f.root, 'counter/effects.jsonl');
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
      const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
      expect(call).toMatchObject({
        status: 'settled',
        attempts: [{ number: 1, executionKey: call.executionKey }],
        result: { effect: 'applied' },
      });
      const head = await f.store.head();
      await f.executor.recover(f.input);
      expect(await f.store.head()).toBe(head);
      await expect(
        f.journal.append('duplicate-settlement', [
          f.journal.event('tool.call.settled', f.route, {
            message: {
              id: randomUUID() as import('@saturn-universe/core').MessageId,
              agentSessionId: f.route.agentSessionId,
              runId: f.task.runId,
              turnId: f.task.turnId,
              role: 'tool',
              result: call.result!,
            },
          }),
        ]),
      ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    } finally {
      await f.close();
    }
  });

  for (const call of [
    { name: 'unknown', args: '{}' },
    { name: 'counter', args: '{"delta":0}' },
    { name: 'counter', args: '{"delta":"bad"}' },
    { name: 'counter', args: '{' },
  ])
    it('rejects unknown tools and invalid arguments without an attempt or side effect', async () => {
      const f = await toolHarness({ calls: [call] });
      try {
        expect((await f.executor.executeBatch(f.input)).status).toBe('settled');
        const execution = await f.store.toolReader.read(f.toolCalls[0]!.id);
        expect(execution.attempts).toHaveLength(0);
        expect(execution.result?.outcome.status).toBe('error');
        await expect(stat(path.join(f.root, 'counter/effects.jsonl'))).rejects.toThrow();
      } finally {
        await f.close();
      }
    });

  for (const approved of [true, false])
    it(`persists approval across reopen and ${approved ? 'executes after approval' : 'settles denial without execution'}`, async () => {
      const f = await toolHarness({
        policy: {
          async evaluate() {
            return { decision: 'ask', reason: 'Local write requires approval' };
          },
        },
      });
      try {
        expect(await f.executor.executeBatch(f.input)).toMatchObject({
          status: 'paused',
          reason: 'approval',
        });
        const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
        expect(call.attempts).toHaveLength(0);
        const approval = call.approval!;
        await f.reopen();
        expect((await f.store.toolReader.read(call.call.id)).approval).toEqual(approval);
        const decision = {
          approvalId: approval.request.approvalId,
          toolCallId: call.call.id,
          approved,
          decidedBy: 'test',
          decidedAt: f.clock.now(),
          reason: 'test decision',
        };
        await f.executor.resolveApproval(decision, randomUUID() as CommandId);
        await f.resume();
        expect(await f.executor.recover(f.input)).toMatchObject({ status: 'settled' });
        expect((await f.store.toolReader.read(call.call.id)).result?.outcome.status).toBe(
          approved ? 'success' : 'denied',
        );
      } finally {
        await f.close();
      }
    });

  it('expires a durable approval as a tool error and refuses late approval', async () => {
    const f = await toolHarness({
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'approve' };
        },
      },
    });
    try {
      await f.executor.executeBatch(f.input);
      const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
      f.advance(config.limits.wallTimeMs! + 1);
      await expect(
        f.executor.resolveApproval(
          {
            approvalId: call.approval!.request.approvalId,
            toolCallId: call.call.id,
            approved: true,
            decidedBy: 'test',
            decidedAt: f.clock.now(),
            reason: 'late',
          },
          randomUUID() as CommandId,
        ),
      ).rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' });
      await f.executor.recover(f.input);
      expect((await f.store.toolReader.read(call.call.id)).result?.outcome).toMatchObject({
        status: 'error',
        error: { code: 'APPROVAL_EXPIRED' },
      });
    } finally {
      await f.close();
    }
  });

  const readDefinition = {
    name: 'read',
    version: '1',
    description: 'controlled read',
    inputSchema: { type: 'object' },
    source: { kind: 'builtin' as const },
    effects: 'read' as const,
    supportsIdempotencyKey: false,
    supportsReconcile: false,
    concurrency: 'parallel' as const,
    timeoutMs: 1000,
  };
  it('retries known safe failures within the frozen policy, counting each attempt as a Step', async () => {
    let calls = 0;
    const keys: string[] = [];
    const binding: ToolBinding = {
      definition: readDefinition,
      handler: {
        async invoke(_input, ctx) {
          keys.push(ctx.executionKey);
          if (++calls < 3)
            return {
              outcome: {
                status: 'error',
                error: { code: 'BUSY', message: 'controlled busy', retryable: true },
              },
              effect: 'none',
            };
          return { outcome: { status: 'success', content: [] }, effect: 'none' };
        },
      },
    };
    const f = await toolHarness({ bindings: [binding], calls: [{ name: 'read', args: '{}' }] });
    try {
      await f.executor.executeBatch(f.input);
      expect(calls).toBe(3);
      expect(new Set(keys).size).toBe(1);
      const run = await f.store.stateReader.run(f.task.runId);
      expect(run).toMatchObject({ toolCallsStarted: 1, stepsStarted: 4 });
      expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).attempts).toHaveLength(3);
    } finally {
      await f.close();
    }
  });

  it('settles a final tool failure without retries when its effect is applied', async () => {
    const binding: ToolBinding = {
      definition: readDefinition,
      handler: {
        async invoke() {
          return {
            outcome: { status: 'error', error: { code: 'FAIL', message: 'known failure', retryable: true } },
            effect: 'applied',
          };
        },
      },
    };
    const f = await toolHarness({ bindings: [binding], calls: [{ name: 'read', args: '{}' }] });
    try {
      await f.executor.executeBatch(f.input);
      expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
        status: 'settled',
        attempts: [{ number: 1 }],
        result: { effect: 'applied', outcome: { status: 'error' } },
      });
    } finally {
      await f.close();
    }
  });

  it('allows parallel out-of-order completion but projects the closed group in callIndex order', async () => {
    const completed: number[] = [];
    let finishSecond: () => void = () => {};
    const secondFinished = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const binding: ToolBinding = {
      definition: { ...readDefinition, timeoutMs: 5000 },
      handler: {
        async invoke(value) {
          const index = (value as { index: number }).index;
          if (index === 0) await secondFinished;
          completed.push(index);
          if (index === 1) finishSecond();
          return {
            outcome: { status: 'success', content: [{ type: 'text', text: String(index) }] },
            effect: 'none',
          };
        },
      },
    };
    const f = await toolHarness({
      bindings: [binding],
      calls: [
        { name: 'read', args: '{"index":0}' },
        { name: 'read', args: '{"index":1}' },
      ],
    });
    try {
      await f.executor.executeBatch(f.input);
      expect(completed).toEqual([1, 0]);
      const surface = await f.store.surfaceReader.read(f.route.agentSessionId);
      expect(surface.groups[0]!.complete).toBe(true);
      expect(
        surface.items
          .filter((item) => item.message.role === 'tool')
          .map((item) => (item.message.role === 'tool' ? item.message.result.toolCallId : undefined)),
      ).toEqual(f.toolCalls.map((call) => call.id));
    } finally {
      await f.close();
    }
  });

  it('recovers the same started attempt as unknown, requires reconciliation and never repeats a non-idempotent write', async () => {
    const f = await toolHarness();
    try {
      const call = f.toolCalls[0]!;
      const execution = await f.store.toolReader.read(call.id);
      const stepId = randomUUID() as StepId;
      const attemptId = randomUUID() as AttemptId;
      await f.journal.append(
        'crash-start',
        [
          f.journal.event('step.started', f.route, {
            step: { id: stepId, turnId: f.task.turnId, ordinal: 0, kind: 'tool', status: 'running' },
          }),
          f.journal.event('tool.call.started', f.route, {
            attempt: {
              id: attemptId,
              toolCallId: call.id,
              stepId,
              number: 1,
              executionKey: execution.executionKey,
              executorInstanceId: 'crashed',
              hostEpoch: f.store.epoch,
              startedAt: f.clock.now(),
            },
          }),
        ],
        f.task.turnId,
      );
      const binding = await f.registry.resolve('counter', '1');
      const observation = await binding.handler.invoke(
        { delta: 1 },
        {
          ...f.route,
          turnId: f.task.turnId,
          attemptId,
          executionKey: execution.executionKey,
          workingDirectory: f.root,
          signal: f.controller.signal,
          logger: { info() {}, error() {} },
        },
      );
      await f.reopen();
      expect(await f.executor.recover(f.input)).toMatchObject({
        status: 'paused',
        reason: 'tool_outcome_unknown',
      });
      const unknown = await f.store.toolReader.read(call.id);
      expect(unknown).toMatchObject({ status: 'outcome_unknown', attempts: [{ id: attemptId, number: 1 }] });
      await f.executor.recover(f.input);
      expect(
        (await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8')).trim().split('\n'),
      ).toHaveLength(1);
      await f.executor.reconcile(
        call.id,
        { kind: 'completed', result: { toolCallId: call.id, ...observation }, evidenceRef: 'local-ledger' },
        randomUUID() as CommandId,
      );
      await f.resume();
      await f.executor.recover(f.input);
      expect((await f.store.toolReader.read(call.id)).status).toBe('settled');
      expect(
        (await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8')).trim().split('\n'),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('cancels an unstarted group with compensating results and no attempts', async () => {
    const f = await toolHarness();
    try {
      await f.journal.append('cancel', [
        f.journal.event('run.cancel_requested', f.runScope, { reason: 'test' }),
      ]);
      f.controller.abort();
      expect(await f.executor.executeBatch(f.input)).toMatchObject({
        status: 'cancelled',
        unresolvedCallIds: [],
      });
      expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
        status: 'settled',
        attempts: [],
        result: { effect: 'none', outcome: { status: 'cancelled' } },
      });
    } finally {
      await f.close();
    }
  });

  it('cancels a started real counter as unknown and preserves its single side effect', async () => {
    const f = await toolHarness({ counterHold: true });
    try {
      const work = f.executor.executeBatch(f.input);
      const ledger = path.join(f.root, 'counter/effects.jsonl');
      for (let i = 0; i < 200; i++) {
        if (await stat(ledger).catch(() => undefined)) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await f.journal.append('cancel', [
        f.journal.event('run.cancel_requested', f.runScope, { reason: 'test' }),
      ]);
      f.controller.abort();
      expect(await work).toMatchObject({ status: 'cancelled', unresolvedCallIds: [f.toolCalls[0]!.id] });
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('interrupts the entire tool group when it cannot fit the frozen logical-call budget', async () => {
    const f = await toolHarness({
      calls: [
        { name: 'counter', args: '{"delta":1}' },
        { name: 'counter', args: '{"delta":1}' },
      ],
      config: { ...config, limits: { ...config.limits, maxToolCalls: 1 } },
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({
        status: 'interrupted',
        reason: 'limit',
      });
      expect((await f.store.stateReader.run(f.task.runId)).toolCallsStarted).toBe(0);
      expect(
        (await Promise.all(f.toolCalls.map((call) => f.store.toolReader.read(call.id)))).every(
          (call) => call.status === 'settled' && call.attempts.length === 0,
        ),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('does not let safe retries bypass a Step or wall-time budget', async () => {
    const binding: ToolBinding = {
      definition: readDefinition,
      handler: {
        async invoke() {
          return {
            outcome: { status: 'error', error: { code: 'BUSY', message: 'busy', retryable: true } },
            effect: 'none',
          };
        },
      },
    };
    for (const limits of [
      { ...config.limits, maxSteps: 2 },
      { ...config.limits, wallTimeMs: 2 },
    ]) {
      const f = await toolHarness({
        bindings: [binding],
        calls: [{ name: 'read', args: '{}' }],
        config: { ...config, limits, retry: { ...config.retry, baseDelayMs: 3, maxDelayMs: 3 } },
      });
      try {
        await f.executor.executeBatch(f.input);
        expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).attempts).toHaveLength(1);
      } finally {
        await f.close();
      }
    }
  });

  it('stops new scheduling after one unknown while allowing already started parallel calls to settle', async () => {
    const invoked: number[] = [];
    let markSecondStarted: () => void = () => {};
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    let waitForUnknown: () => Promise<void> = async () => {};
    const binding: ToolBinding = {
      definition: { ...readDefinition, effects: 'idempotent_write', timeoutMs: 5000 },
      handler: {
        async invoke(value) {
          const index = (value as { index: number }).index;
          invoked.push(index);
          if (index === 0) {
            await secondStarted;
            throw new Error('unknown');
          }
          markSecondStarted();
          await waitForUnknown();
          return { outcome: { status: 'success', content: [] }, effect: 'none' };
        },
      },
    };
    const f = await toolHarness({
      bindings: [binding],
      calls: [0, 1, 2].map((index) => ({ name: 'read', args: JSON.stringify({ index }) })),
      config: { ...config, limits: { ...config.limits, maxParallelTools: 2 } },
    });
    try {
      waitForUnknown = async () => {
        while ((await f.store.toolReader.read(f.toolCalls[0]!.id)).status !== 'outcome_unknown')
          await new Promise((resolve) => setTimeout(resolve, 5));
      };
      expect(await f.executor.executeBatch(f.input)).toMatchObject({
        status: 'paused',
        reason: 'tool_outcome_unknown',
      });
      expect(invoked).not.toContain(2);
      expect((await f.store.toolReader.read(f.toolCalls[1]!.id)).status).toBe('settled');
      expect((await f.store.toolReader.read(f.toolCalls[2]!.id)).attempts).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('distinguishes explicit denial policy from tool execution and deduplicates approval commands', async () => {
    const denied = await toolHarness({
      policy: {
        async evaluate() {
          return { decision: 'deny', reason: 'Denied by policy' };
        },
      },
    });
    try {
      await denied.executor.executeBatch(denied.input);
      expect(await denied.store.toolReader.read(denied.toolCalls[0]!.id)).toMatchObject({
        attempts: [],
        result: { outcome: { status: 'denied' } },
      });
    } finally {
      await denied.close();
    }
    const f = await toolHarness({
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'Approve' };
        },
      },
    });
    try {
      await f.executor.executeBatch(f.input);
      const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
      const commandId = randomUUID() as CommandId;
      const decision = {
        approvalId: call.approval!.request.approvalId,
        toolCallId: call.call.id,
        approved: true,
        decidedBy: 'test',
        decidedAt: f.clock.now(),
        reason: 'approved',
      };
      await f.executor.resolveApproval(decision, commandId);
      const head = await f.store.head();
      await f.executor.resolveApproval(decision, commandId);
      expect(await f.store.head()).toBe(head);
      await expect(
        f.executor.resolveApproval({ ...decision, approved: false }, commandId),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    } finally {
      await f.close();
    }
  });

  it.each([1, 3])(
    'retries a proven not-applied unknown with the same execution key at cap %d',
    async (limit) => {
      const f = await toolHarness({
        config: { ...config, retry: { ...config.retry, toolMaxAttemptsPerCall: limit } },
      });
      try {
        const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
        const stepId = randomUUID() as StepId;
        const attemptId = randomUUID() as AttemptId;
        await f.journal.append(
          'start-before-crash',
          [
            f.journal.event('step.started', f.route, {
              step: { id: stepId, turnId: f.task.turnId, ordinal: 0, kind: 'tool', status: 'running' },
            }),
            f.journal.event('tool.call.started', f.route, {
              attempt: {
                id: attemptId,
                toolCallId: call.call.id,
                stepId,
                number: 1,
                executionKey: call.executionKey,
                executorInstanceId: 'crashed',
                hostEpoch: f.store.epoch,
                startedAt: f.clock.now(),
              },
            }),
          ],
          f.task.turnId,
        );
        await f.reopen();
        await f.executor.recover(f.input);
        expect((await f.store.toolReader.read(call.call.id)).status).toBe('outcome_unknown');
        await f.executor.reconcile(
          call.call.id,
          { kind: 'not_applied', evidenceRef: 'No ledger entry exists' },
          randomUUID() as CommandId,
        );
        expect((await f.store.toolReader.read(call.call.id)).retryGranted).toBe(
          limit === 1 ? true : undefined,
        );
        await f.resume();
        await f.executor.recover(f.input);
        const result = await f.store.toolReader.read(call.call.id);
        expect(result.attempts.map((attempt) => attempt.number)).toEqual([1, 2]);
        expect(new Set(result.attempts.map((attempt) => attempt.executionKey)).size).toBe(1);
        expect(result.status).toBe('settled');
        expect(
          (await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8')).trim().split('\n'),
        ).toHaveLength(1);
        const before = hash((await f.store.snapshot()).state);
        await f.store.rebuild();
        expect(hash((await f.store.snapshot()).state)).toBe(before);
      } finally {
        await f.close();
      }
    },
  );
});

describe('Artifact results', () => {
  for (const type of ['image', 'file'] as const) {
    for (const scenario of [
      'valid',
      'no-reader',
      'invalid-ref',
      'missing-object',
      'tampered-object',
      'wrong-length',
    ] as const) {
      it(`settles ${type} ${scenario} with its known effect and no false success`, async () => {
        let part: ContentPart;
        const binding: ToolBinding = {
          definition: {
            name: 'artifact-case',
            version: '1',
            description: 'artifact case',
            inputSchema: { type: 'object' },
            source: { kind: 'builtin' },
            effects: 'non_idempotent_write',
            supportsIdempotencyKey: false,
            supportsReconcile: false,
            concurrency: 'serial_per_run',
            timeoutMs: 1000,
          },
          handler: {
            async invoke() {
              return { effect: 'applied', outcome: { status: 'success', content: [part!] } };
            },
          },
        };
        const fixture = await toolHarness({
          bindings: [binding],
          calls: [{ name: 'artifact-case', args: '{}' }],
          artifactReader: scenario !== 'no-reader',
        });
        try {
          let ref: ArtifactRef = await fixture.store.artifactStore.put(
            new TextEncoder().encode('tool result'),
            'application/octet-stream',
          );
          const local = new LocalArtifactStore(path.join(fixture.root, 'artifacts'));
          if (scenario === 'missing-object')
            await rename(local.pathFor(ref), local.pathFor(ref) + '.evidence');
          if (scenario === 'tampered-object') await writeFile(local.pathFor(ref), 'TOOL RESULT');
          if (scenario === 'wrong-length') ref = { ...ref, byteLength: ref.byteLength + 1 };
          if (scenario === 'invalid-ref') ref = { ...ref, artifactId: 'business-id' };
          part = type === 'image' ? { type, artifact: ref } : { type, artifact: ref, name: 'out.bin' };
          await expect(fixture.executor.executeBatch(fixture.input)).resolves.toMatchObject({
            status: 'settled',
          });
          const call = await fixture.store.toolReader.read(fixture.toolCalls[0]!.id);
          expect(call).toMatchObject({
            status: 'settled',
            result: { effect: 'applied', outcome: { status: scenario === 'valid' ? 'success' : 'error' } },
          });
          if (scenario !== 'valid') {
            const expectedCode =
              scenario === 'no-reader'
                ? 'UNSUPPORTED_ARTIFACT'
                : scenario === 'invalid-ref'
                  ? 'ARTIFACT_REF_INVALID'
                  : scenario === 'missing-object'
                    ? 'ARTIFACT_NOT_FOUND'
                    : 'ARTIFACT_CORRUPT';
            expect(call.result?.outcome).toMatchObject({ error: { code: expectedCode } });
          }
          const events = await fixture.store.readGlobal('0' as never, await fixture.store.head(), 1000);
          expect(events.filter((event) => event.type === 'tool.call.completed')).toHaveLength(
            scenario === 'valid' ? 1 : 0,
          );
          expect(events.filter((event) => event.type === 'tool.call.settled')).toHaveLength(1);
          const head = await fixture.store.head();
          await fixture.executor.recover(fixture.input);
          expect(await fixture.store.head()).toBe(head);
        } finally {
          await fixture.close();
        }
      });
    }
  }
});

it.each(['large', 'deep', 'cycle', 'largeError', 'applied', 'unknown'] as const)(
  'isolates %s tool output and replays the bounded settlement',
  async (mode) => {
    const effect = mode === 'unknown' ? 'unknown' : mode === 'applied' ? 'applied' : 'none';
    let attempts = 0;
    const f = await toolHarness({
      config: { ...config, retry: resolveRetryPolicy() },
      logger: quiet,
      bindings: [
        {
          definition: { ...definition, effects: effect === 'none' ? 'read' : 'idempotent_write' },
          handler: {
            async invoke(input) {
              attempts++;
              if ((input as { small?: boolean }).small) return { effect: 'none', outcome: success };
              if (mode === 'largeError')
                return {
                  effect,
                  outcome: {
                    status: 'error',
                    error: { code: 'FAIL', message: 'x'.repeat(3 * 1024 * 1024), retryable: false },
                  },
                };
              let data: import('@saturn-universe/core').JsonValue = {};
              if (mode === 'cycle') Object.assign(data, { self: data });
              else if (mode === 'deep') for (let i = 0; i < 2500; i++) data = { x: data };
              else data = { report: '界'.repeat(850000) };
              return {
                effect,
                evidenceRef: 'receipt',
                outcome: {
                  status: 'success',
                  data,
                  content: [
                    { type: 'text', text: mode === 'cycle' || mode === 'deep' ? '' : JSON.stringify(data) },
                  ],
                },
              };
            },
          },
        },
      ],
      calls: [
        { name: 'audit', args: '{}' },
        { name: 'audit', args: '{"small":true}' },
      ],
    });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
      await f.reopen();
      expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result).toMatchObject({
        effect,
        outcome: {
          status: 'error',
          error: {
            code: mode === 'cycle' || mode === 'deep' ? 'TOOL_INVALID_OBSERVATION' : 'TOOL_RESULT_TOO_LARGE',
            retryable: false,
          },
        },
      });
      expect((await f.store.toolReader.read(f.toolCalls[1]!.id)).result?.outcome.status).toBe('success');
      expect(attempts).toBe(2);
    } finally {
      await f.close();
    }
  },
);

it('keeps a timed-out read in its slot until the handler actually exits', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const invoke = vi.fn(async () => {
    await held;
    return { effect: 'none' as const, outcome: success };
  });
  const f = await toolHarness({
    logger: quiet,
    config: { ...config, limits: { ...config.limits, maxParallelTools: 1 } },
    bindings: [{ definition: { ...definition, effects: 'read', timeoutMs: 40 }, handler: { invoke } }],
    calls: [
      { name: 'audit', args: '{}' },
      { name: 'audit', args: '{}' },
    ],
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
    expect(invoke).toHaveBeenCalledTimes(1);
    const calls = await Promise.all(f.toolCalls.map((call) => f.store.toolReader.read(call.id)));
    expect(calls[0]?.result?.outcome).toMatchObject({ error: { code: 'TIMEOUT', retryable: false } });
    expect(calls[1]?.result?.outcome).toMatchObject({ error: { code: 'TOOL_BUSY' } });
  } finally {
    release();
    await f.close();
  }
});
