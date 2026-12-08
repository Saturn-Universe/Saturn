import { seedPackedHistory } from './fixtures/packed-history.js';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { attach as remoteAttach } from '../apps/cli/src/attach.js';
import { AccessStore } from '../apps/cli/src/access-store.js';
import { gatewayHostTransport } from '../apps/cli/src/gateway-host.js';
import { listenGateway } from '../apps/cli/src/gateway.js';
import { sendHostCommand } from '../apps/cli/src/host-command.js';
import { RemoteHostTransport, remoteRequest } from '../apps/cli/src/remote-http.js';
import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '@saturn-universe/model';
import { initialProjection, projectBatch } from '@saturn-universe/projections';
import { openSqliteStore } from '@saturn-universe/storage';
import { createProcessManager } from '@saturn-universe/tools';
import type { EventPosition, RunId, RuntimeEvent } from '@saturn-universe/core';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment, withLoopbackFixturePort } from './fixtures/fixture-server.js';
import {
  callItem,
  modelFixture,
  nativeResponse,
  reasoningItem,
  sseResponse,
  textItem,
} from './fixtures/responses-fixtures.js';

const { invokeCli, followCli, fixtureEntrypoint } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);
const { startHost, until, facts, hostCommand } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);
type Handler = Parameters<typeof modelFixture>[0];
const tool = (name: string, input: object, id = name) => callItem(name, JSON.stringify(input), id);
const edit = { path: 'settings.txt', old_text: 'value=wrong', new_text: 'value=correct' };

function hostNodeScript(filename: string): string {
  return process.platform === 'win32'
    ? `& '${process.execPath.replaceAll("'", "''")}' '${filename}'`
    : `exec '${process.execPath.replaceAll("'", "'\\''")}' '${filename}'`;
}

async function setup(
  handler: Handler,
  defaults: Record<string, number | string> = {},
  packed = false,
  manualToolReview = false,
) {
  const fixture = await modelFixture(handler);
  const root = await mkdtemp(path.resolve('.tmp/m5-b-workspace-'));
  await mkdir(path.join(root, '.saturn'));
  const file = path.join(root, '.saturn/config.toml');
  await writeFile(
    file,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        workspace_tools: true,
        run_defaults: defaults,
        ...(manualToolReview
          ? { modes: { 'default@1': { retry: { tool_outcome_policy: 'manual_review' } } } }
          : {}),
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:M5_B_FIXTURE_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
  );
  const env = { ...fixtureProcessEnvironment(), M5_B_FIXTURE_KEY: 'synthetic-m5-b-key' };
  if (packed) await seedPackedHistory(root, env);
  const children = new Set();
  let host = startHost(root, file, env, children);
  const transcript: unknown[] = [];
  const cli = async (...args: string[]) => {
    const value = await invokeCli(root, args, env);
    transcript.push({ args, ...value });
    return value;
  };
  await host.ready;
  return {
    root,
    fixture,
    env,
    cli,
    transcript,
    filename: path.join(workspaceDataDir(root), 'runtime.sqlite'),
    async stop() {
      if (host.child.exitCode === null && host.child.signalCode === null) await cli('shutdown');
      await host.exited;
    },
    async start() {
      host = startHost(root, file, env, children);
      return host.ready;
    },
    async crash() {
      host.child.kill('SIGKILL');
      await host.exited;
    },
    async close() {
      try {
        await this.stop();
      } finally {
        await fixture.close();
        await writeFile(
          path.join(root, '.saturn/scenario.json'),
          JSON.stringify(
            {
              commands: transcript,
              requests: fixture.requests.map((request) => request.body),
            },
            null,
            2,
          ),
        );
      }
    },
  };
}
type Scenario = Awaited<ReturnType<typeof setup>>;

async function submit(f: Scenario, text: string, session?: string) {
  const result = await f.cli('submit', '--text', text, ...(session ? ['--session', session] : []));
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
  return result.frames[0].result;
}

async function submitWithPermission(f: Scenario, permissionMode: 'strict' | 'default' | 'full') {
  const { workspaceId } = await hostCommand(f.root, {
    type: 'workspace.create',
    rootUri: pathToFileURL(await realpath(f.root)).href,
  });
  const { sessionId } = await hostCommand(f.root, {
    type: 'session.create',
    workspaceId,
    title: 'Tool fixture',
  });
  return hostCommand(f.root, {
    type: 'run.submit',
    input: {
      workspaceId,
      sessionId,
      permissionMode,
      content: [{ type: 'text', text: 'Check the fixtures.' }],
    },
  });
}

it.each([
  ['strict', 'interactive-strict-v1'],
  ['default', 'interactive-default-v2'],
] as const)(
  'requires outside-workspace approval in interactive %s and hard-denies protected paths',
  async (mode, expectedPolicyVersion) => {
    const outside = await mkdtemp(path.resolve('.tmp/m5-b-approved-outside-'));
    const marker = 'EXTERNAL_FIXTURE_OK';
    await writeFile(path.join(outside, 'sample.txt'), marker + '\n');
    const inspection = {
      program: process.platform === 'win32' ? 'findstr' : 'grep',
      args: [marker, 'sample.txt'],
      cwd: outside,
    };
    const externalCalls = [
      ['list_dir', { path: '../' + path.basename(outside) }],
      ['read_file', { path: path.join(outside, 'sample.txt') }],
      ['run_readonly_command', inspection],
    ] as const;
    const f = await setup(
      (_body, index) => ({
        response: nativeResponse(
          index === 0
            ? [
                ...externalCalls.flatMap(([name, args]) => [
                  tool(name, args, name + '-approved'),
                  tool(name, args, name + '-denied'),
                ]),
                tool('list_dir', { path: '.saturn' }, 'protected-dir'),
                tool('read_file', { path: '.env' }, 'protected-file'),
                tool('list_dir', { path: 'protected-alias' }, 'protected-junction'),
                tool('run_readonly_command', { ...inspection, cwd: 'protected-alias' }, 'protected-cwd'),
              ]
            : [textItem('Finished checking approvals.')],
        ),
      }),
      { tool_set_version: '9' },
    );
    try {
      await writeFile(path.join(f.root, '.env'), 'SATURN_FIXTURE_ONLY=synthetic');
      await symlink(
        path.join(f.root, '.saturn'),
        path.join(f.root, 'protected-alias'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const { runId } = await submitWithPermission(f, mode);
      await attach(f, runId, 'paused');
      const { tools } = await query(f, runId);
      expect(tools).toHaveLength(10);
      const canonicalOutside = await realpath(outside);
      for (const call of tools.slice(0, 6)) {
        expect(call).toMatchObject({
          attempts: [],
          approval: {
            status: 'pending',
            request: {
              policyVersion: expectedPolicyVersion,
              reason: expect.stringContaining('Approve access outside the workspace:'),
              resources: expect.arrayContaining([
                expect.stringContaining(`outside_workspace:${canonicalOutside}`),
              ]),
            },
          },
        });
      }
      for (const call of tools.slice(6)) {
        expect(call.approval).toBeFalsy();
        expect(call).toMatchObject({
          attempts: [],
          result: { outcome: { status: 'denied', error: { code: 'WORKSPACE_PATH_INVALID' } } },
        });
      }
      for (const [index, call] of tools.slice(0, 6).entries()) {
        const choice = index % 2 === 0 ? '--approve' : '--deny';
        expect((await f.cli(...approval(runId, call, choice))).exitCode).toBe(0);
      }
      await attach(f, runId, 'completed');
      const settled = (await query(f, runId)).tools;
      for (const [index, call] of settled.slice(0, 6).entries()) {
        expect(call.result.outcome.status).toBe(index % 2 === 0 ? 'success' : 'denied');
        if (index % 2 === 1) expect(call.attempts).toEqual([]);
      }
      expect(settled[2].result.outcome.content[0].text).toContain(marker);
      expect(settled[4].result.outcome.content[0].text).toContain(marker);
    } finally {
      await f.close();
    }
  },
  45000,
);

it('auto-allows ordinary outside-workspace paths in interactive full while hard-denying protected paths', async () => {
  const outside = await mkdtemp(path.resolve('.tmp/m5-b-full-outside-'));
  const marker = 'EXTERNAL_FULL_OK';
  await writeFile(path.join(outside, 'sample.txt'), marker + '\n');
  const inspection = {
    program: process.platform === 'win32' ? 'findstr' : 'grep',
    args: [marker, 'sample.txt'],
    cwd: outside,
  };
  const f = await setup(
    (_body, index) => ({
      response: nativeResponse(
        index === 0
          ? [
              tool('list_dir', { path: '../' + path.basename(outside) }, 'outside-list'),
              tool('read_file', { path: path.join(outside, 'sample.txt') }, 'outside-read'),
              tool('run_readonly_command', inspection, 'outside-cmd'),
              tool('list_dir', { path: '.saturn' }, 'protected-dir'),
              tool('read_file', { path: '.env' }, 'protected-file'),
              tool('list_dir', { path: 'protected-alias' }, 'protected-junction'),
              tool('run_readonly_command', { ...inspection, cwd: 'protected-alias' }, 'protected-cwd'),
            ]
          : [textItem('Finished full check.')],
      ),
    }),
    { tool_set_version: '9' },
  );
  try {
    await writeFile(path.join(f.root, '.env'), 'SATURN_FIXTURE_ONLY=synthetic');
    await symlink(
      path.join(f.root, '.saturn'),
      path.join(f.root, 'protected-alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const { runId } = await submitWithPermission(f, 'full');
    await attach(f, runId, 'completed');
    const { tools } = await query(f, runId);
    expect(tools).toHaveLength(7);
    for (const call of tools.slice(0, 3)) {
      expect(call.approval).toBeFalsy();
      expect(call.result.outcome.status).toBe('success');
    }
    expect(tools[1].result.outcome.content[0].text).toContain(marker);
    expect(tools[2].result.outcome.content[0].text).toContain(marker);
    for (const call of tools.slice(3)) {
      expect(call.approval).toBeFalsy();
      expect(call).toMatchObject({
        attempts: [],
        result: { outcome: { status: 'denied', error: { code: 'WORKSPACE_PATH_INVALID' } } },
      });
    }
  } finally {
    await f.close();
  }
}, 45000);

it('accepts 45 process arguments on tool set 6 and rejects 129', async () => {
  const base = { program: process.execPath, cwd: '.' };
  const args = (length: number) => [
    '-e',
    'process.stdout.write("ARGV_OK")',
    '--',
    ...Array(length - 3).fill('arg'),
  ];
  const f = await setup(
    (_body, index) => ({
      response: nativeResponse(
        index === 0
          ? ['run_process', 'start_process'].flatMap((name) => [
              tool(name, { ...base, args: args(45) }, name + '-valid'),
              tool(name, { ...base, args: args(129) }, name + '-invalid'),
            ])
          : [textItem('Finished checking argument limits.')],
      ),
    }),
    { tool_set_version: '6' },
  );
  try {
    const { runId } = await submitWithPermission(f, 'full');
    await attach(f, runId, 'completed');
    const { tools } = await query(f, runId);
    expect(tools.map((call: any) => call.result.outcome.status)).toEqual([
      'success',
      'error',
      'success',
      'error',
    ]);
    expect(tools[0].result.outcome.content[0].text).toContain('ARGV_OK');
    expect(tools[2].result.outcome.data.process_id).toEqual(expect.any(String));
    for (const index of [1, 3]) {
      expect(tools[index]).toMatchObject({
        attempts: [],
        result: { outcome: { error: { code: 'INVALID_ARGUMENTS' } } },
      });
    }
  } finally {
    await f.close();
  }
}, 45000);

async function query(f: Scenario, runId: string) {
  const result = await f.cli('query', runId);
  expect(result.frames[0]).toMatchObject({ ok: true });
  return result.frames[0].result;
}

async function attach(f: Scenario, runId: string, status: string, ...args: string[]) {
  const result = await f.cli('attach', runId, '--poll-ms', '30', '--timeout-ms', '20000', ...args);
  expect(result.frames.at(-1)?.result).toMatchObject({ status });
  return result.frames.at(-1).result.cursor;
}

function approval(runId: string, call: any, choice = '--approve') {
  return [
    'approval',
    runId,
    '--approval',
    call.approval.request.approvalId,
    '--tool-call',
    call.call.id,
    choice,
  ];
}

it('publishes shell descriptions and exit status through interactive progress', async () => {
  const command =
    process.platform === 'win32'
      ? "[Console]::Error.WriteLine('fixture error'); exit 7"
      : "printf 'fixture error\n' >&2; exit 7";
  const f = await setup((_body, index) => ({
    response: nativeResponse([
      index === 0 ? tool('shell', { command, description: 'Run fixture command' }) : textItem('Done'),
    ]),
  }));
  try {
    const run = await submitWithPermission(f, 'default');
    await attach(f, run.runId, 'completed');
    const progress = await hostCommand(f.root, {
      type: 'run.progress',
      runId: run.runId,
      after: '0',
      limit: 128,
      interactive: true,
    });
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'tool.call.settled',
        toolName: 'shell',
        toolTarget: 'Run fixture command',
        toolStatus: 'success',
        exitCode: 7,
        toolOutput: expect.stringContaining('fixture error'),
      }),
    );
  } finally {
    await f.close();
  }
}, 30000);

it('completes 32 serial tool rounds with opaque reasoning and paged large output', async () => {
  const large =
    '中文 output\n'.repeat(290) + 'OMITTED_MIDDLE\n' + '中文 output\n'.repeat(285) + 'RETAINED_END';
  const f = await setup((body, index) => {
    if (index === 32) return { response: nativeResponse([textItem('CHAIN COMPLETE')]) };
    const input = body.input as { type: string; output?: string }[];
    const pointer = input.filter((item) => item.type === 'function_call_output').at(-1)?.output;
    const requested =
      index === 0
        ? tool('read_file', { path: 'large.txt', byte_offset: 0 }, 'call-0')
        : index === 1
          ? tool(
              'read_tool_result',
              { tool_call_id: /tool_call_id=([^,]+)/.exec(pointer ?? '')?.[1], byte_offset: 0 },
              'call-1',
            )
          : tool('read_file', { path: '.' }, `call-${index}`);
    return {
      response: nativeResponse([
        {
          ...reasoningItem(),
          id: `rs_${index}`,
          encrypted_content: 'abcdef01'.repeat(512),
        },
        requested,
      ]),
    };
  });
  try {
    await writeFile(path.join(f.root, 'large.txt'), large);
    const run = await submit(f, 'Inspect the fixtures and report the results.');
    await attach(f, run.runId, 'completed');
    const state = await query(f, run.runId);
    expect(f.fixture.requests).toHaveLength(33);
    expect(state.tools).toHaveLength(32);
    expect(state.tools[0].result.outcome.content[0].text).toContain('RETAINED_END');
    expect(state.tools[1].result.outcome).toMatchObject({
      status: 'success',
      data: {
        next_byte_offset: expect.any(Number),
        total_bytes: Buffer.byteLength(large),
        total_lines: 577,
      },
    });
    expect(state.tools[1].result.outcome.content[0].text).not.toMatch(/^\{"content":/);
    const nextInput = f.fixture.requests[1]!.body.input as { type: string; output?: string }[];
    const truncatedOutput = nextInput.find((item) => item.type === 'function_call_output')?.output ?? '';
    expect(truncatedOutput).toContain('read_tool_result');
    expect(truncatedOutput).toContain('bytes omitted]');
    expect(truncatedOutput).toContain('RETAINED_END');
    expect(truncatedOutput).not.toContain('OMITTED_MIDDLE');
  } finally {
    await f.close();
  }
}, 45000);

it('continues after two settled tools at high context usage without a resume command', async () => {
  const f = await setup((_body, index) => ({
    response:
      index >= 2
        ? nativeResponse([textItem('DONE')])
        : nativeResponse([tool('read_file', { path: '.' }, `checkpoint-call-${index}`)], {
            usage: { input_tokens: 23200, output_tokens: 10, total_tokens: 23210 },
          }),
  }));
  try {
    const run = await submit(f, 'Continue inspecting this workspace.');
    await attach(f, run.runId, 'completed');
    expect(f.fixture.requests).toHaveLength(3);
    const events = facts(f.root);
    expect(events.filter((event: any) => event.event_type === 'tool.call.settled')).toHaveLength(2);
    expect(events.some((event: any) => event.event_type === 'run.failed')).toBe(false);
  } finally {
    await f.close();
  }
}, 45000);

it('restores a budget checkpoint after Host restart without starting the settled calls again', async () => {
  const f = await setup(
    (_body, index) => ({
      response:
        index >= 2
          ? nativeResponse([textItem('RESUMED')])
          : nativeResponse([tool('read_file', { path: '.' }, `checkpoint-call-${index}`)]),
    }),
    { max_model_attempts: 2 },
  );
  try {
    const original = await submit(f, 'Continue inspecting this workspace.');
    await attach(f, original.runId, 'failed');
    const terminal = facts(f.root).find((event: any) => event.event_type === 'run.failed');
    expect(terminal.payload.error).toMatchObject({
      budget: { resource: 'modelAttempts' },
      checkpoint: { summary: expect.stringContaining('2 tools settled') },
    });
    expect(f.fixture.requests).toHaveLength(2);
    await f.crash();
    await f.start();
    const resumed = (await f.cli('resume', original.runId, '--command-id', 'resume-checkpoint')).frames[0]
      .result;
    expect(resumed.runId).not.toBe(original.runId);
    await attach(f, resumed.runId, 'completed');
    expect(
      (await f.cli('resume', original.runId, '--command-id', 'resume-checkpoint')).frames[0].result.runId,
    ).toBe(resumed.runId);
    expect((await f.cli('resume', original.runId, '--command-id', 'resume-again')).frames[0]).toMatchObject({
      ok: false,
      error: { code: 'CHECKPOINT_ALREADY_RESUMED' },
    });
    expect(f.fixture.requests).toHaveLength(3);
    expect(JSON.stringify(f.fixture.requests[2]!.body.input)).toContain('2 tools settled');
    expect(JSON.stringify(f.fixture.requests[2]!.body.input)).not.toContain('checkpoint-call-0');
    expect(facts(f.root).filter((event: any) => event.event_type === 'tool.call.started')).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 45000);

it('continues a partial writing response after automatic continuations are exhausted and the Host restarts', async () => {
  const prompt = '撰写会议纪要，保留中文标题并列出待办事项。';
  const draft = '## 会议纪要\n本次会议讨论了发布排期，并确定由李宁核对验收记录。';
  const f = await setup((_body, index) => ({
    response:
      index < 3
        ? nativeResponse([textItem(draft, 'final_answer', `msg_draft_${index}`)], {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
          })
        : nativeResponse([textItem('## 待办事项\n- 李宁核对验收记录。')]),
  }));
  try {
    const original = await submit(f, prompt);
    await attach(f, original.runId, 'failed');
    const terminal = facts(f.root).find((event: any) => event.event_type === 'run.failed');
    expect(terminal.payload.error).toMatchObject({
      budget: { resource: 'modelOutput' },
      checkpoint: { summary: expect.stringContaining(draft) },
    });
    expect(f.fixture.requests).toHaveLength(3);
    await f.crash();
    await f.start();
    const resume = () => f.cli('resume', original.runId, '--command-id', 'resume-writing');
    const resumed = (await resume()).frames[0].result;
    await attach(f, resumed.runId, 'completed');
    expect((await resume()).frames[0].result.runId).toBe(resumed.runId);
    expect(
      (await f.cli('resume', original.runId, '--command-id', 'resume-writing-again')).frames[0],
    ).toMatchObject({
      ok: false,
      error: { code: 'CHECKPOINT_ALREADY_RESUMED' },
    });
    expect(f.fixture.requests).toHaveLength(4);
    const continuedText = (f.fixture.requests[3]!.body.input as { content?: { text?: string }[] }[])
      .flatMap(({ content }) => content?.map(({ text }) => text) ?? [])
      .join('\n');
    expect(continuedText).toContain(prompt);
    expect(continuedText).toContain(draft);
    expect(facts(f.root).filter((event: any) => event.event_type === 'tool.call.started')).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 45000);

it('reports the allowance for a tool batch that cannot fit and starts none of its calls', async () => {
  const f = await setup(
    () => ({
      response: nativeResponse([
        tool('read_file', { path: '.' }, 'batch-first'),
        tool('read_file', { path: '.' }, 'batch-second'),
      ]),
    }),
    { max_tool_calls: 1 },
  );
  try {
    const run = await submit(f, 'List the fixture directories.');
    await attach(f, run.runId, 'failed');
    const events = facts(f.root);
    expect(events.find((event: any) => event.event_type === 'run.failed').payload.error).toMatchObject({
      code: 'LIMIT',
      budget: { resource: 'toolCalls', used: 0, required: 2, max: 1 },
    });
    expect(events.filter((event: any) => event.event_type === 'tool.call.started')).toHaveLength(0);
    expect(events.filter((event: any) => event.event_type === 'tool.call.settled')).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 45000);

it.each([false, true])(
  'serves text drafts before the provider finishes and replaces them with a committed message (packed=%s)',
  checkStreamingReply,
  30000,
);

async function checkStreamingReply(packed: boolean) {
  let release!: () => void;
  const continueStream = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reasoning = { ...reasoningItem(), summary: [{ type: 'summary_text', text: 'Provider summary' }] };
  const stream = sseResponse(nativeResponse([reasoning, textItem('Live reply from the fixture')]));
  const terminal = stream.indexOf('data: {"type":"response.completed"');
  const f = await setup(
    () => ({
      sse: true,
      chunks: (async function* () {
        yield stream.slice(0, terminal);
        await continueStream;
        yield stream.slice(terminal);
      })(),
    }),
    {},
    packed,
  );
  const send = (command: object) => hostCommand(f.root, command);
  try {
    const { workspaceId } = await send({
      type: 'workspace.create',
      rootUri: pathToFileURL(await realpath(f.root)).href,
    });
    const { sessionId } = await send({ type: 'session.create', workspaceId, title: 'Live output' });
    const { runId } = await send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        content: [{ type: 'text', text: 'Stream a reply' }],
        config: { streamText: true },
      },
    });
    const progress = (after = '0') =>
      send({ type: 'run.progress', runId, after, limit: 128, interactive: true });
    const active = await until(
      () => progress(),
      (page: any) => Boolean(page.draft),
      10000,
    );
    expect(f.fixture.requests[0]?.body.stream).toBe(true);
    expect(active.status).toBe('running');
    expect(active.draft.text).toBe('Live reply from the fixture');
    expect(active.events.some((event: any) => event.type === 'message.assistant.added')).toBe(false);
    expect(await send({ type: 'run.resume', runId })).toMatchObject({ runId });
    expect(f.fixture.requests).toHaveLength(1);

    release();
    const completed = await until(
      () => progress(active.cursor),
      (page: any) => page.status === 'completed',
      10000,
    );
    expect(completed.draft).toBeUndefined();
    expect(completed.events.filter((event: any) => event.type === 'message.assistant.added')).toEqual([
      expect.objectContaining({ requestId: active.draft.requestId, text: active.draft.text }),
    ]);
    const details = completed.events.find((event: any) => event.type === 'model.responded');
    expect(details?.text).toBe('Provider summary');
    expect(JSON.stringify(details)).not.toContain('opaque-encrypted-state');
  } finally {
    release();
    await f.close();
  }
}

it('searches and reads a real workspace, persists two approvals, and reconnects for the process exit', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const program = {
    program: process.execPath,
    cwd: '.',
    args: ['check.cjs', 'verified marker.txt'],
  };
  const replies = [
    tool('search_files', { path: '.', query: 'value=wrong' }),
    tool('read_file', { path: './settings.txt' }),
    tool('edit_file', edit),
    tool('run_process', program),
    textItem('VERIFIED'),
  ];
  const f = await setup(
    async (_body, index) => {
      if (index === 4) await gate;
      return { response: nativeResponse([replies[index]!]) };
    },
    { tool_set_version: '7' },
  );
  try {
    const file = path.join(f.root, edit.path);
    const marker = path.join(f.root, program.args[1]!);
    await writeFile(file, 'header\nvalue=wrong\n');
    await writeFile(
      path.join(f.root, 'check.cjs'),
      [
        "const fs = require('node:fs');",
        "if (fs.readFileSync('settings.txt', 'utf8') !== " +
          JSON.stringify('header\nvalue=correct\n') +
          ') process.exit(7);',
        'if (process.env.M5_B_FIXTURE_KEY) process.exit(8);',
        "fs.writeFileSync(process.argv[2], 'verified', { flag: 'wx' });",
        "console.log('CHECK OK');",
      ].join('\n'),
    );
    const run = await submit(f, 'Find the bad value, inspect it, fix it, then run check.cjs.');
    const firstCursor = await attach(f, run.runId, 'paused');
    const before = await query(f, run.runId);
    expect(before.tools.map((call: any) => call.call.toolName)).toEqual([
      'search_files',
      'read_file',
      'edit_file',
    ]);
    expect(before.deadlineAt).toBeUndefined();
    expect(before.tools[2].approval.request).toMatchObject({
      resources: [file],
      expiresAt: expect.any(String),
    });
    expect(Date.parse(before.tools[2].approval.request.expiresAt)).toBeGreaterThan(Date.now());
    expect(before.tools[2].attempts).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe('header\nvalue=wrong\n');
    expect(f.fixture.requests[0]!.body.tools).toEqual(
      expect.arrayContaining(
        ['search_files', 'read_file', 'edit_file', 'run_process'].map((name) =>
          expect.objectContaining({ name }),
        ),
      ),
    );
    expect(JSON.stringify(f.fixture.requests[1]!.body.input)).toContain('settings.txt');
    expect(JSON.stringify(f.fixture.requests[2]!.body.input)).toContain('header');
    await f.crash();
    await f.start();
    const afterRestart = await query(f, run.runId);
    expect(afterRestart.deadlineAt).toBeUndefined();
    expect(afterRestart.tools[2].approval.request.expiresAt).toBe(before.tools[2].approval.request.expiresAt);
    const approveEdit = [
      ...approval(run.runId, before.tools[2]),
      '--defer-resume',
      '--command-id',
      'edit-once',
    ];
    const approvedEdit = await f.cli(...approveEdit);
    expect(approvedEdit).toMatchObject({
      exitCode: 0,
      frames: [{ ok: true, result: { approvalId: before.tools[2].approval.request.approvalId } }],
    });
    expect((await f.cli(...approveEdit)).exitCode).toBe(0);
    expect(await readFile(file, 'utf8')).toBe('header\nvalue=wrong\n');
    expect((await f.cli('resume', run.runId)).exitCode).toBe(0);
    const secondCursor = await attach(f, run.runId, 'paused', '--after', firstCursor, '--reconnect');
    expect(await readFile(file, 'utf8')).toBe('header\nvalue=correct\n');
    const waiting = (await query(f, run.runId)).tools[3];
    expect(waiting.approval.request.resources).toEqual([
      await realpath(process.execPath),
      f.root,
      ...program.args,
    ]);
    expect(waiting.attempts).toEqual([]);
    await expect(readFile(marker)).rejects.toHaveProperty('code', 'ENOENT');
    expect((await f.cli(...approval(run.runId, waiting))).exitCode).toBe(0);
    const observer = followCli(
      f.root,
      ['attach', run.runId, '--after', secondCursor, '--poll-ms', '20'],
      f.env,
    );
    let detachedCursor: string;
    try {
      await until(
        () => f.fixture.requests.length,
        (length: number) => length === 5,
      );
      await until(
        () => observer.frames.length,
        (length: number) => length > 0,
      );
      detachedCursor = observer.frames.at(-1).result.cursor;
    } finally {
      observer.child.kill('SIGKILL');
      const detached = await observer.exited;
      f.transcript.push({
        args: ['attach', run.runId, '--after', secondCursor],
        detached: true,
        ...detached,
      });
    }
    expect((await query(f, run.runId)).status).toBe('running');
    release();
    await attach(f, run.runId, 'completed', '--after', detachedCursor, '--reconnect');
    const final = await query(f, run.runId);
    expect(final.tools[3].result.outcome).toMatchObject({ status: 'success', data: { exitCode: 0 } });
    expect(await readFile(marker, 'utf8')).toBe('verified');
    const events = facts(f.root);
    const resolutions = events.filter((event: any) => event.event_type === 'tool.approval.resolved');
    expect(resolutions).toHaveLength(2);
    expect(BigInt(approvedEdit.frames[0].result.cursor)).toBeGreaterThanOrEqual(
      BigInt(resolutions[0].position),
    );
    expect(events.filter((event: any) => event.event_type === 'tool.call.started')).toHaveLength(4);
    expect(events.filter((event: any) => event.event_type === 'tool.call.settled')).toHaveLength(4);
    console.info('M5-B workspace task SQLite and CLI transcript:', f.root);
  } finally {
    release();
    await f.close();
  }
}, 45000);

it('contains reads, denies junction traversal, and bounds large files and search results', async () => {
  const outside = await mkdtemp(path.resolve('.tmp/m5-b-outside-'));
  const firstPageBytes = 32 * 1024 - 1;
  const calls = [
    tool('read_file', { path: '../' + path.basename(outside) + '/outside.txt' }, 'outside-relative'),
    tool('read_file', { path: path.join(outside, 'outside.txt') }, 'outside-absolute'),
    tool('read_file', { path: 'escape/outside.txt' }, 'outside-junction'),
    tool('read_file', { path: '.saturn/config.toml' }, 'runtime-config'),
    tool('read_file', { path: 'big.txt', byte_offset: 0 }, 'read-big'),
    tool('read_file', { path: 'big.txt', byte_offset: firstPageBytes }, 'read-offset'),
    tool('search_files', { path: 'escape', query: 'NEEDLE' }, 'search-junction'),
    tool('search_files', { path: '.', query: 'NEEDLE' }, 'search-root'),
    tool('list_dir', { path: 'escape' }, 'list-junction'),
    tool('list_dir', { path: 'dense' }, 'list-dense'),
    tool('read_file', { path: '.' }, 'read-directory'),
    tool('search_files', { path: '.', query: '' }, 'empty-query'),
  ];
  const f = await setup(() => ({ response: nativeResponse(calls) }), {
    max_model_attempts: 1,
    tool_set_version: '8',
  });
  try {
    await writeFile(path.join(outside, 'outside.txt'), 'NEEDLE OUTSIDE-SECRET');
    await symlink(outside, path.join(f.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(path.join(f.root, 'big.txt'), 'x'.repeat(firstPageBytes) + '界' + 'x'.repeat(270000));
    await writeFile(path.join(f.root, 'many.txt'), 'NEEDLE '.repeat(12).concat('\n').repeat(200));
    await mkdir(path.join(f.root, 'dense'));
    await Promise.all(
      Array.from({ length: 105 }, (_, i) => writeFile(path.join(f.root, 'dense', `${i}.txt`), '')),
    );
    const run = await submit(f, 'Read and search local paths.');
    await attach(f, run.runId, 'failed');
    const { tools } = await query(f, run.runId);
    for (const index of [0, 1, 2, 3, 6, 8, 10])
      expect(tools[index]).toMatchObject({
        attempts: [],
        result: { effect: 'none', outcome: { error: { code: 'WORKSPACE_PATH_INVALID' } } },
      });
    expect(tools[4].result.outcome).toMatchObject({
      content: [{ type: 'text', text: 'x'.repeat(firstPageBytes) }],
      data: { truncated: true, next_byte_offset: firstPageBytes },
    });
    expect(tools[5].result.outcome.content[0].text.startsWith('界')).toBe(true);
    const search = tools[7].result.outcome;
    expect(search.data).toMatchObject({ truncated: true });
    expect(search.data.matches).toBeLessThanOrEqual(40);
    expect(search.data.matches).toBeGreaterThan(0);
    expect(Buffer.byteLength(search.content[0].text)).toBeLessThanOrEqual(4096);
    expect(search.content[0].text).not.toContain('OUTSIDE-SECRET');
    const listing = tools[9].result.outcome;
    expect(listing.data.truncated).toBe(true);
    expect(listing.data.entries).toHaveLength(100);
    expect(listing.data.entries.every((entry: { type: string }) => entry.type === 'file')).toBe(true);
    expect(tools[10].result.outcome.error.message).toContain('Target is a directory');
    expect(tools[11].result.outcome.error).toMatchObject({
      code: 'INVALID_ARGUMENTS',
      message: 'query must not be empty',
    });
    const progress = await hostCommand(f.root, {
      type: 'run.progress',
      runId: run.runId,
      after: '0',
      limit: 128,
      interactive: true,
    });
    expect(progress.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool.call.settled',
          toolName: 'search_files',
          error: expect.objectContaining({ message: 'query must not be empty' }),
        }),
        expect.objectContaining({
          type: 'run.failed',
          limit: { resource: 'modelAttempts', used: 1, max: 1 },
        }),
      ]),
    );
  } finally {
    await f.close();
  }
}, 30000);

it('denies writes and processes without effects and rejects a retargeted approved edit', async () => {
  const f = await setup((_body, index) => ({
    response: nativeResponse([
      [
        tool('edit_file', edit),
        tool('shell', { command: hostNodeScript('effect.cjs') }),
        textItem('Denied both'),
        tool('edit_file', { ...edit, path: 'alias/settings.txt' }),
        textItem('Scope changed'),
      ][index]!,
    ]),
  }));
  try {
    const filename = path.join(f.root, edit.path);
    const link = path.join(f.root, 'alias');
    const [first, second] = ['first', 'second'].map((name) => path.join(f.root, name));
    const marker = path.join(f.root, 'effect.txt');
    await writeFile(filename, 'value=wrong');
    await writeFile(
      path.join(f.root, 'effect.cjs'),
      "require('node:fs').writeFileSync('effect.txt', 'applied')",
    );
    for (const dir of [first!, second!]) {
      await mkdir(dir);
      await writeFile(path.join(dir, edit.path), 'value=wrong');
    }
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(first!, link, kind);
    const run = await submit(f, 'Request two effects and deny them.');
    await attach(f, run.runId, 'paused');
    expect(
      (await f.cli(...approval(run.runId, (await query(f, run.runId)).tools[0], '--deny'))).exitCode,
    ).toBe(0);
    await attach(f, run.runId, 'paused');
    expect(
      (await f.cli(...approval(run.runId, (await query(f, run.runId)).tools[1], '--deny'))).exitCode,
    ).toBe(0);
    await attach(f, run.runId, 'completed');
    expect((await query(f, run.runId)).tools.map((item: any) => item.attempts)).toEqual([[], []]);
    expect(await readFile(filename, 'utf8')).toBe('value=wrong');
    await expect(readFile(marker)).rejects.toHaveProperty('code', 'ENOENT');
    const retarget = await submit(f, 'Edit through an internal alias.');
    await attach(f, retarget.runId, 'paused');
    const call = (await query(f, retarget.runId)).tools[0];
    expect(call.approval.request.resources).toEqual([path.join(first!, edit.path)]);
    if (kind === 'junction') await rmdir(link);
    else await unlink(link);
    await symlink(second!, link, kind);
    expect((await f.cli(...approval(retarget.runId, call))).exitCode).toBe(0);
    await attach(f, retarget.runId, 'completed');
    expect((await query(f, retarget.runId)).tools[0]).toMatchObject({
      attempts: [],
      result: { effect: 'none', outcome: { error: { code: 'APPROVAL_SCOPE_CHANGED' } } },
    });
    for (const dir of [first!, second!])
      expect(await readFile(path.join(dir, edit.path), 'utf8')).toBe('value=wrong');
  } finally {
    await f.close();
  }
}, 45000);

it('expires approval against the original deadline while the Host is offline', async () => {
  const f = await setup(() => ({ response: nativeResponse([tool('edit_file', edit)]) }), {
    wall_time_ms: 4500,
  });
  try {
    const filename = path.join(f.root, edit.path);
    await writeFile(filename, 'value=wrong');
    const run = await submit(f, 'Wait for approval.');
    const cursor = await attach(f, run.runId, 'paused');
    const waiting = await query(f, run.runId);
    await f.crash();
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Date.parse(waiting.deadlineAt) - Date.now()) + 100),
    );
    await f.start();
    const terminal = await until(
      () => query(f, run.runId),
      (result: any) => result.status === 'failed',
    );
    expect(terminal).toMatchObject({ deadlineAt: waiting.deadlineAt, error: { code: 'TIMEOUT' } });
    expect(terminal.tools[0]).toMatchObject({
      attempts: [],
      approval: { status: 'denied' },
      result: { outcome: { error: { code: 'APPROVAL_EXPIRED' } } },
    });
    expect((await f.cli(...approval(run.runId, waiting.tools[0]))).frames[0]).toMatchObject({
      ok: false,
      error: { code: 'APPROVAL_CONFLICT' },
    });
    await attach(f, run.runId, 'failed', '--after', cursor, '--reconnect');
    expect(await readFile(filename, 'utf8')).toBe('value=wrong');
  } finally {
    await f.close();
  }
}, 30000);

it.each(['cancel', 'timeout', 'crash'])(
  'preserves legacy process reconciliation after %s',
  async (mode) => {
    const program = { program: process.execPath, cwd: '.', args: ['effect.cjs'] };
    const f = await setup(
      (_body, index) => ({
        response: nativeResponse([index === 0 ? tool('run_process', program) : textItem('Reconciled')]),
      }),
      { tool_set_version: '4', tool_timeout_ms: mode === 'timeout' ? 1200 : 8000 },
      false,
      true,
    );
    try {
      const marker = path.join(f.root, 'effect.txt');
      const late = path.join(f.root, 'late.txt');
      await writeFile(
        path.join(f.root, 'effect.cjs'),
        [
          "const fs = require('node:fs');",
          "fs.appendFileSync('effect.txt', " + JSON.stringify('started\n') + ');',
          "setTimeout(() => fs.writeFileSync('late.txt', 'exited'), 2400);",
        ].join('\n'),
      );
      const run = await submit(f, 'Run a controlled process.');
      const cursor = await attach(f, run.runId, 'paused');
      const waiting = (await query(f, run.runId)).tools[0];
      expect((await f.cli(...approval(run.runId, waiting))).exitCode).toBe(0);
      await until(
        () => readFile(marker, 'utf8').catch(() => ''),
        (value: string) => value === 'started\n',
      );
      if (mode === 'cancel') expect((await f.cli('cancel', run.runId)).exitCode).toBe(0);
      if (mode === 'crash') {
        await f.crash();
        await f.start();
      }
      await attach(
        f,
        run.runId,
        mode === 'cancel' ? 'cancelled' : 'paused',
        '--after',
        cursor,
        '--reconnect',
      );
      const unknown = (await query(f, run.runId)).tools[0];
      expect(unknown).toMatchObject({ status: 'outcome_unknown', attempts: [{ id: expect.any(String) }] });
      if (mode !== 'cancel') {
        expect((await f.cli('resume', run.runId)).frames[0]).toMatchObject({
          ok: false,
          error: { code: 'RUN_BLOCKED' },
        });
      }
      const result = JSON.stringify({
        toolCallId: waiting.call.id,
        effect: 'applied',
        outcome: { status: 'success', content: [{ type: 'text', text: 'Process wrote the marker' }] },
      });
      const reconcile = [
        'reconcile',
        run.runId,
        '--tool-call',
        waiting.call.id,
        ...(mode === 'crash'
          ? ['--abandon-unknown', '--reason', 'Process wrote its start marker before Host failure']
          : ['--completed', '--result-json', result, '--evidence', marker]),
        '--command-id',
        'reconcile-once',
      ];
      const reconciled = await f.cli(...reconcile);
      expect(reconciled).toMatchObject({
        exitCode: 0,
        frames: [{ ok: true, result: { toolCallId: waiting.call.id } }],
      });
      expect((await f.cli(...reconcile)).exitCode).toBe(0);
      await attach(f, run.runId, mode === 'cancel' ? 'cancelled' : 'completed');
      await new Promise((resolve) => setTimeout(resolve, 2400));
      if (mode !== 'crash') await expect(readFile(late)).rejects.toHaveProperty('code', 'ENOENT');
      expect(await readFile(marker, 'utf8')).toBe('started\n');
      const saved = facts(f.root);
      for (const type of ['tool.call.started', 'tool.call.outcome_unknown', 'tool.call.reconciled'])
        expect(saved.filter((event: any) => event.event_type === type)).toHaveLength(1);
      const fact = saved.find((event: any) => event.event_type === 'tool.call.reconciled');
      expect(BigInt(reconciled.frames[0].result.cursor)).toBeGreaterThanOrEqual(BigInt(fact.position));
    } finally {
      await f.close();
    }
  },
  30000,
);

it('settles a confirmed process timeout with partial output and continues without restarting it', async () => {
  const f = await setup(
    (_body, index) => ({
      response: nativeResponse([
        index === 0
          ? tool('shell', { command: hostNodeScript('timeout.cjs'), timeout_ms: 1200 })
          : textItem('Observed the timeout; no retry was needed.'),
      ]),
    }),
    { tool_timeout_ms: 6000, search: 'off' },
  );
  try {
    await writeFile(
      path.join(f.root, 'timeout.cjs'),
      "require('node:fs').appendFileSync('started.txt', 'once\\n'); process.stdout.write('PARTIAL_OUTPUT'); setTimeout(() => {}, 10000);",
    );
    const run = await submit(f, 'Run the diagnostic once and report the observed outcome.');
    await attach(f, run.runId, 'paused');
    const waiting = (await query(f, run.runId)).tools[0];
    expect(waiting.definition).toMatchObject({ version: '3', abortGraceMs: 5000 });
    expect((await f.cli(...approval(run.runId, waiting))).exitCode).toBe(0);
    await attach(f, run.runId, 'completed');
    const result = (await query(f, run.runId)).tools[0];
    expect(result).toMatchObject({
      status: 'settled',
      attempts: [{ id: expect.any(String) }],
      result: {
        effect: 'applied',
        outcome: {
          status: 'error',
          error: { code: 'TIMEOUT', retryable: false },
          data: { stdout: 'PARTIAL_OUTPUT', terminationConfirmed: true },
        },
      },
    });
    expect(await readFile(path.join(f.root, 'started.txt'), 'utf8')).toBe('once\n');
    expect(f.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(f.fixture.requests[1]!.body.input)).toContain('PARTIAL_OUTPUT');
    expect(facts(f.root).some((event: any) => event.event_type === 'tool.call.outcome_unknown')).toBe(false);
  } finally {
    await f.close();
  }
}, 30000);

it('yields a long shell wait at the invocation deadline and keeps the same process running', async () => {
  const f = await setup(
    async (body, index) => {
      if (index === 0)
        return {
          response: nativeResponse([
            tool('shell', { command: hostNodeScript('wait.cjs'), yield_ms: 60_000 }),
          ]),
        };
      if (index === 1) {
        const input = body.input as { type: string; output?: string }[];
        const output = input.filter(({ type }) => type === 'function_call_output').at(-1)?.output;
        const { data } = JSON.parse(output!);
        expect(data).toMatchObject({
          status: 'running',
          process_id: expect.stringMatching(/^[a-f0-9]{64}$/),
          deadline_at: null,
        });
        await writeFile(path.join(f.root, 'release.txt'), 'continue\n');
        return {
          response: nativeResponse([
            tool('read_process', {
              process_id: data.process_id,
              stdout_offset: data.next_stdout_offset,
              stderr_offset: data.next_stderr_offset,
              wait_ms: 3000,
            }),
          ]),
        };
      }
      return { response: nativeResponse([textItem('Observed the same process complete.')]) };
    },
    { tool_timeout_ms: 2000, search: 'off' },
  );
  try {
    await writeFile(
      path.join(f.root, 'wait.cjs'),
      `const fs = require('node:fs');
fs.appendFileSync('starts.txt', 'once\\n');
const timer = setInterval(() => {
  if (fs.existsSync('release.txt')) {
    clearInterval(timer);
    console.log('FINISHED_AFTER_YIELD');
  }
}, 20);`,
    );
    const run = await submit(f, 'Start the diagnostic and inspect its result.');
    await attach(f, run.runId, 'paused');
    const waiting = (await query(f, run.runId)).tools[0];
    expect((await f.cli(...approval(run.runId, waiting))).exitCode).toBe(0);
    await attach(f, run.runId, 'completed');
    const { tools } = await query(f, run.runId);
    expect(tools[0].result.outcome).toMatchObject({
      status: 'success',
      data: { status: 'running', process_id: expect.any(String) },
    });
    expect(tools[1].result.outcome).toMatchObject({
      status: 'success',
      data: {
        process_id: tools[0].result.outcome.data.process_id,
        stdout: expect.stringContaining('FINISHED_AFTER_YIELD'),
      },
    });
    expect(await readFile(path.join(f.root, 'starts.txt'), 'utf8')).toBe('once\n');
  } finally {
    await f.close();
  }
}, 30000);

it('recovers a managed process across Host restart and continues reading and writing the same instance', async () => {
  let processId: string;
  const f = await setup(
    (body, index) => {
      if (index === 5)
        return {
          response: nativeResponse([
            textItem(
              JSON.stringify({
                goalAchieved: true,
                isGenuineExternalBlocker: false,
                missingCriteria: [],
                nextConcreteAction: '',
              }),
            ),
          ]),
        };
      const input = body.input as { type: string; output?: string }[];
      const output = input.filter((item) => item.type === 'function_call_output').at(-1)?.output;
      if (index === 1) {
        processId = JSON.parse(output!).data.process_id;
        expect(processId).toMatch(/^[a-f0-9]{64}$/);
      }
      if (index === 3) expect(output).toContain('ECHO:hello');
      return {
        response: nativeResponse([
          index === 0
            ? tool('shell', {
                command: hostNodeScript('managed.cjs'),
                yield_ms: 0,
                timeout_ms: 20000,
              })
            : index === 1
              ? tool('write_process', { process_id: processId!, input: 'hello\n' })
              : index === 2
                ? tool('read_process', { process_id: processId!, wait_ms: 1000 })
                : index === 3
                  ? tool('stop_process', { process_id: processId! })
                  : textItem('The managed process was inspected and stopped.'),
        ]),
      };
    },
    { search: 'off' },
  );
  try {
    await writeFile(
      path.join(f.root, 'managed.cjs'),
      "require('node:fs').appendFileSync('starts.txt', 'once\\n'); process.stdin.on('data', chunk => process.stdout.write('ECHO:' + chunk)); setInterval(() => {}, 1000);",
    );
    const run = await submit(f, 'Start the diagnostic, exchange a message and stop it.');
    const approvePending = async () => {
      await attach(f, run.runId, 'paused');
      const pending = (await query(f, run.runId)).tools.find(
        (call: any) => call.approval?.status === 'pending',
      );
      expect(pending).toBeDefined();
      expect((await f.cli(...approval(run.runId, pending))).exitCode).toBe(0);
    };
    await approvePending(); // Start returns while the target remains alive.
    await attach(f, run.runId, 'paused'); // Input approval remains pending through the crash.
    await f.crash();
    await f.start();
    await approvePending();
    await approvePending(); // Read is automatic; stop requires approval.
    await attach(f, run.runId, 'completed');
    const state = await query(f, run.runId);
    expect(state.tools.every((call: any) => call.status === 'settled')).toBe(true);
    expect(
      state.tools.find((call: any) => call.call.toolName === 'stop_process').result.outcome.data,
    ).toMatchObject({ status: 'exited', termination_confirmed: true });
    expect(await readFile(path.join(f.root, 'starts.txt'), 'utf8')).toBe('once\n');
    const requests = f.fixture.requests.map(({ body }) => body);
    expect(requests).toHaveLength(6);
    const previousCallIds = requests
      .slice(0, 5)
      .map(
        ({ input }) =>
          (input as { type: string; call_id?: string }[])
            .filter(({ type }) => type === 'function_call_output')
            .at(-1)?.call_id,
      );
    expect(previousCallIds).toEqual([undefined, 'shell', 'write_process', 'read_process', 'stop_process']);
    expect(requests[5]?.instructions).toContain('strict completion verifier');
    expect(requests[5]?.tools ?? []).toEqual([]);
    expect(facts(f.root).some((event: any) => event.event_type === 'tool.call.outcome_unknown')).toBe(false);
  } finally {
    await f.close();
  }
}, 45000);

it('recovers the Host when process journals refer to a Run absent from the restored database', async () => {
  const f = await setup(() => ({ response: nativeResponse([textItem('Ready')]) }));
  const manager = createProcessManager({ directory: path.join(workspaceDataDir(f.root), 'processes') });
  const scope = { workspaceId: randomUUID(), runId: randomUUID(), agentId: randomUUID() };
  try {
    const process = await manager.start(
      {
        program: globalThis.process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: f.root,
        timeoutMs: 20000,
      },
      scope,
      'orphan-start',
    );
    expect(process.status).toBe('running');
    await f.crash();
    await f.start();
    expect((await f.cli('status')).exitCode).toBe(0);
    expect((await manager.read(process.processId, scope)).status).toBe('exited');
  } finally {
    await manager.close();
    await f.close();
  }
}, 30000);

it('stops a managed service automatically when its owning Run completes', async () => {
  const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 60' : 'exec sleep 60';
  const f = await setup(
    (_body, index) => ({
      response: nativeResponse([
        index === 0 ? tool('shell', { command, yield_ms: 0 }) : textItem('Service startup was observed.'),
      ]),
    }),
    { search: 'off' },
  );
  const manager = createProcessManager({ directory: path.join(workspaceDataDir(f.root), 'processes') });
  try {
    const run = await submit(f, 'Start a diagnostic service and report its initial status.');
    await attach(f, run.runId, 'paused');
    const pending = (await query(f, run.runId)).tools[0];
    expect((await f.cli(...approval(run.runId, pending))).exitCode).toBe(0);
    await attach(f, run.runId, 'completed');
    await expect
      .poll(
        async () => {
          const records = await manager.recover({ runId: run.runId });
          return records.map(({ status, terminationConfirmed }) => ({ status, terminationConfirmed }));
        },
        { timeout: 10000 },
      )
      .toEqual([{ status: 'exited', terminationConfirmed: true }]);
    expect(facts(f.root).some((event: any) => event.event_type === 'tool.call.outcome_unknown')).toBe(false);
  } finally {
    await manager.close();
    await f.close();
  }
}, 30000);

it('compacts multiple ended Turns, rejects an active chain, and resets the next wire request after replay', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await setup(async (_body, index) => {
    if (index === 3) await gate;
    const reasoning = { ...reasoningItem(), id: 'rs_' + index, encrypted_content: 'opaque-' + index };
    const output =
      index === 2
        ? tool('read_file', { path: edit.path })
        : textItem(index === 3 ? 'SUFFIX-FINAL' : 'FINAL-' + index, 'final_answer', 'msg_' + index);
    return { response: nativeResponse([reasoning, output], { id: 'resp_' + index }) };
  });
  try {
    await writeFile(path.join(f.root, edit.path), 'local-read-result');
    const sessionId = (await f.cli('session', '--title', 'M5-B compaction')).frames[0].result.sessionId;
    const submitInSession = async (text: string) => {
      const command = await f.cli('submit', '--session', sessionId, '--text', text);
      expect(command).toMatchObject({ exitCode: 0 });
      return command.frames[0].result;
    };
    const first = await submitInSession('OLD-INPUT-ONE');
    await attach(f, first.runId, 'completed');
    const second = await submitInSession('OLD-INPUT-TWO');
    await attach(f, second.runId, 'completed');
    expect(f.fixture.requests[1]!.body).not.toHaveProperty('previous_response_id');
    expect(JSON.stringify(f.fixture.requests[1]!.body.input)).toContain('opaque-0');
    const suffix = await submitInSession('KEEP-THIS-TURN');
    const observer = followCli(f.root, ['attach', suffix.runId, '--poll-ms', '15'], f.env);
    let cursor: string;
    try {
      await until(
        () => f.fixture.requests.length,
        (length: number) => length === 4,
      );
      await until(
        () => observer.frames.length,
        (length: number) => length > 0,
      );
      cursor = observer.frames.at(-1).result.cursor;
    } finally {
      observer.child.kill('SIGKILL');
      await observer.exited;
    }
    expect((await query(f, suffix.runId)).tools[0]).toMatchObject({ status: 'settled' });
    const command = [
      'compact',
      suffix.runId,
      '--through-turn',
      second.turnId,
      '--summary',
      'RETAINED-SUMMARY',
      '--command-id',
      'compact-once',
    ];
    expect((await f.cli(...command)).frames[0]).toMatchObject({ ok: false, error: { code: 'RUN_BLOCKED' } });
    release();
    await attach(f, suffix.runId, 'completed', '--after', cursor, '--reconnect');
    const compacted = await f.cli(...command);
    expect(compacted).toMatchObject({ exitCode: 0, frames: [{ result: { replacedCount: 4 } }] });
    expect((await f.cli(...command)).frames[0].result).toEqual(compacted.frames[0].result);
    expect(
      (await f.cli(...command.map((arg) => (arg === 'RETAINED-SUMMARY' ? 'different' : arg)))).frames[0],
    ).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } });
    await f.stop();
    const store = await openSqliteStore({ filename: f.filename, instanceId: randomUUID() });
    try {
      const { route } = await store.environmentReader.load(suffix.runId as RunId);
      const { agentSessionId } = route;
      const before = await store.surfaceReader.read(agentSessionId);
      const events = await store.readGlobal('0' as EventPosition, await store.head(), 128);
      const event = events.find((item) => item.type === 'surface.compacted')!;
      expect(compacted.frames[0].result).toEqual({
        runId: suffix.runId,
        compactionId: event.payload.compaction.id,
        replacedCount: 4,
        cursor: event.position,
      });
      expect(event.payload.compaction.replacement.turnId).toBe(second.turnId);
      expect(event.payload.compaction.replacedMessageIds).toHaveLength(4);
      expect(before.items.filter((item) => item.supersededBy === event.id)).toHaveLength(4);
      expect(before.continuations.every((item) => !item.active)).toBe(true);
      expect(
        before.items.filter((item) => item.active && item.message.turnId === suffix.turnId),
      ).toHaveLength(4);
      await store.rebuild();
      const rebuilt = await store.surfaceReader.read(agentSessionId);
      expect({ ...rebuilt, generation: before.generation }).toEqual(before);

      // Check both sides of the exact boundary without a race against the Host model scheduler.
      const tryAt = (type: RuntimeEvent['type']) => {
        const end = events.findIndex(
          (item) => item.type === type && 'runId' in item.scope && item.scope.runId === suffix.runId,
        );
        expect(end).toBeGreaterThan(0);
        const marker = events[end]!;
        const batchEnd = end + marker.metadata.commandEventCount - marker.metadata.commandEventIndex;
        const state = projectBatch(initialProjection(), events.slice(0, batchEnd), digest);
        const surface = state.surfaces[agentSessionId]!;
        expect(surface.pendingRequestIds).toEqual([]);
        expect(surface.groups.every((group) => group.complete)).toBe(true);
        return () =>
          projectBatch(
            state,
            [
              {
                ...event,
                streamSeq: surface.lastStreamSeq + 1,
                position: (BigInt(state.through) + 1n).toString() as EventPosition,
                payload: {
                  compaction: { ...event.payload.compaction, expectedSurfaceSeq: surface.lastStreamSeq },
                },
              },
            ],
            digest,
          );
      };
      expect(tryAt('turn.started')).not.toThrow();
      expect(tryAt('tool.call.settled')).toThrow(expect.objectContaining({ code: 'RUN_BLOCKED' }));
    } finally {
      await store.close();
    }
    await f.start();
    const next = await submitInSession('POST-RESTART-INPUT');
    await attach(f, next.runId, 'completed');
    const body = f.fixture.requests[4]!.body;
    expect(body.previous_response_id).toBeUndefined();
    const input = JSON.stringify(body.input);
    for (const text of ['RETAINED-SUMMARY', 'KEEP-THIS-TURN', 'POST-RESTART-INPUT'])
      expect(input).toContain(text);
    for (const text of ['OLD-INPUT-ONE', 'OLD-INPUT-TWO', 'encrypted_content', 'function_call'])
      expect(input).not.toContain(text);
    const requested = facts(f.root).filter((item: any) => item.event_type === 'model.requested');
    const old = requested.at(-2).payload.request.responses;
    const current = requested.at(-1).payload.request.responses;
    expect(current.transport).toEqual({ kind: 'local_replay' });
    expect(current.decision).toEqual({ kind: 'reset', reason: 'compacted', atTurnId: next.turnId });
    expect(current.replaySources).toEqual([]);
    expect(current.epochId).not.toBe(old.epochId);
    expect(facts(f.root).filter((item: any) => item.event_type === 'surface.compacted')).toHaveLength(1);
    console.info('M5-B compaction SQLite and CLI transcript:', f.root);
  } finally {
    release();
    await f.close();
  }
}, 50000);

it('resolves bare PATH commands for run_process, exposes PATH without leaking secrets, and classifies invalid programs', async () => {
  const bareProgram =
    process.platform === 'win32'
      ? path.basename(process.execPath).replace(/\.exe$/i, '')
      : path.basename(process.execPath);
  const args = ['env-check.cjs', 'path-ok.txt'];
  const f = await setup(
    (_body, index) => ({
      response: nativeResponse([
        index === 0 ? tool('run_process', { program: bareProgram, cwd: '.', args }) : textItem('PATH_OK'),
      ]),
    }),
    { max_model_attempts: 3, tool_set_version: '8' },
  );
  try {
    const marker = path.join(f.root, args[1]!);
    await writeFile(
      path.join(f.root, args[0]!),
      [
        "const fs = require('node:fs');",
        'if (process.env.M5_B_FIXTURE_KEY) process.exit(8);',
        'if (!process.env.PATH || !process.env.PATH.length) process.exit(9);',
        "fs.writeFileSync(process.argv[2], process.env.PATH, { flag: 'wx' });",
      ].join('\n'),
    );
    const run = await submit(f, 'Run a bare command on PATH.');
    await attach(f, run.runId, 'paused');
    const waiting = (await query(f, run.runId)).tools[0];
    expect(waiting.approval.request.resources).toEqual([await realpath(process.execPath), f.root, ...args]);
    expect((await f.cli(...approval(run.runId, waiting))).exitCode).toBe(0);
    await attach(f, run.runId, 'completed');
    const final = await query(f, run.runId);
    expect(final.tools[0].result.outcome).toMatchObject({ status: 'success', data: { exitCode: 0 } });
    expect((await readFile(marker, 'utf8')).length).toBeGreaterThan(0);
    const instructions = String(f.fixture.requests[0]!.body.instructions ?? '');
    if (process.platform === 'win32') expect(instructions).toContain('Windows (win32)');
    else expect(instructions).toContain(`${process.platform} (${process.arch})`);
  } finally {
    await f.close();
  }

  const errorCalls = [
    tool('run_process', { program: 'saturn_definitely_missing_cmd_xyz', cwd: '.', args: [] }, 'missing-bare'),
    tool('run_process', { program: '../outside.exe', cwd: '.', args: [] }, 'relative-traversal'),
    ...(process.platform === 'win32'
      ? [
          tool('run_process', { program: 'script.cmd', cwd: '.', args: [] }, 'win-cmd'),
          tool('run_process', { program: 'script.bat', cwd: '.', args: [] }, 'win-bat'),
        ]
      : []),
  ];
  const fErrors = await setup(() => ({ response: nativeResponse(errorCalls) }), {
    max_model_attempts: 1,
    tool_set_version: '8',
  });
  try {
    const run = await submit(fErrors, 'Reject missing and invalid programs.');
    await attach(fErrors, run.runId, 'failed');
    const { tools } = await query(fErrors, run.runId);
    expect(tools[0]).toMatchObject({
      attempts: [],
      result: { effect: 'none', outcome: { error: { code: 'PROGRAM_NOT_FOUND' } } },
    });
    expect(tools[1]).toMatchObject({
      attempts: [],
      result: { effect: 'none', outcome: { error: { code: 'WORKSPACE_PATH_INVALID' } } },
    });
    if (process.platform === 'win32') {
      expect(tools[2]).toMatchObject({
        attempts: [],
        result: { effect: 'none', outcome: { error: { code: 'PROGRAM_INVALID' } } },
      });
      expect(tools[3]).toMatchObject({
        attempts: [],
        result: { effect: 'none', outcome: { error: { code: 'PROGRAM_INVALID' } } },
      });
    }
  } finally {
    await fErrors.close();
  }
}, 45000);

it('replays the same run for two remote devices across gateway restart and immediate revocation', async () => {
  const f = await setup(() => ({ response: nativeResponse([textItem('Remote history marker')]) }));
  const vault = await mkdtemp(path.resolve('.tmp/remote-access-'));
  const filename = path.join(vault, 'access.sqlite');
  let store = new AccessStore(filename);
  const start = (port: number) =>
    listenGateway({ credentials: store, host: gatewayHostTransport(f.root), workspaceName: 'test', port });
  let server = await withLoopbackFixturePort(start);
  const port = (server.address() as import('node:net').AddressInfo).port;
  const origin = 'http://127.0.0.1:' + port;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    });
  try {
    const { runId, sessionId } = await submit(f, 'Show a progress event.');
    await attach(f, runId, 'completed');
    async function login() {
      const invite = store.invite('Ada', 'lead', 60000);
      return JSON.parse(await remoteRequest(origin, '/v1/access/exchange', invite, '{}')) as {
        token: string;
        deviceId: string;
      };
    }
    const [a, b] = await Promise.all([login(), login()]);
    const first = new RemoteHostTransport(origin, a.token),
      second = new RemoteHostTransport(origin, b.token);
    expect((await first.info()).member).toEqual((await second.info()).member);
    expect(await sendHostCommand(first, { type: 'run.query', runId })).toEqual(
      await sendHostCommand(second, { type: 'run.query', runId }),
    );
    expect(
      (await sendHostCommand(second, { type: 'session.history', sessionId, limit: 20 })).messages
        .map((m) => m.text)
        .join(' '),
    ).toContain('Remote history marker');
    const viewer = spawn(
      process.execPath,
      [...fixtureEntrypoint('cli', f.env), '--remote', origin, '--session', sessionId, '--token-stdin'],
      { cwd: vault, env: f.env, windowsHide: true },
    );
    let view = '';
    viewer.stdout.on('data', (chunk) => {
      view += chunk;
    });
    viewer.stderr.resume();
    viewer.stdin.end(b.token + '\n');
    expect((await once(viewer, 'close'))[0]).toBe(0);
    expect(view).toContain('Remote history marker');
    for (const command of [
      { type: 'host.shutdown' },
      { type: 'host.status', actor: 'owner' },
      { type: 'session.query', sessionId, config: {} },
    ]) {
      const response = await fetch(origin + '/v1/commands', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + a.token, 'content-type': 'application/json' },
        body: JSON.stringify({ command, requestId: 'req', commandId: 'c', protocolVersion: 1 }),
      });
      expect([400, 403]).toContain(response.status);
    }
    const options = {
      runId,
      commandId: randomUUID(),
      values: { limit: '1', 'poll-ms': '30', 'timeout-ms': '15000', reconnect: true },
    };
    const expected: string[] = [];
    await remoteAttach(
      second,
      options,
      (frame) => {
        if (frame.ok) expected.push(...(frame.result.events ?? []).map((e) => e.position));
      },
      new AbortController().signal,
    );
    expect(expected.length).toBeGreaterThan(1);
    const replay: string[] = [];
    let stopped: Promise<void> | undefined;
    let restarting: Promise<void> | undefined;
    const result = await remoteAttach(
      first,
      options,
      (frame) => {
        if (frame.ok) {
          replay.push(...(frame.result.events ?? []).map((e) => e.position));
          if (replay.length && !stopped) stopped = close();
        } else if (stopped && !restarting) {
          restarting = stopped.then(async () => {
            store.close();
            store = new AccessStore(filename);
            server = await start(port);
          });
        }
      },
      new AbortController().signal,
    );
    expect(restarting).toBeDefined();
    await restarting;
    expect(result.status).toBe('completed');
    expect(replay).toEqual(expected);
    store.revoke(a.deviceId);
    await expect(first.info()).rejects.toMatchObject({ code: 'DEVICE_UNAUTHORIZED' });
    expect((await second.info()).member.name).toBe('Ada');
    expect((await f.cli('status')).exitCode).toBe(0);
  } finally {
    try {
      if (server.listening) await close();
    } finally {
      store.close();
      await f.close();
    }
  }
}, 45000);
