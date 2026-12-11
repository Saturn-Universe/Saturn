import { expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { accessDirectory } from '../apps/cli/src/access-paths.js';
import { listenGateway } from '../apps/cli/src/gateway.js';
import { gatewayHostTransport } from '../apps/cli/src/gateway-host.js';
import { AccessStore } from '../apps/cli/src/access-store.js';
import { RemoteHostTransport } from '../apps/cli/src/remote-http.js';
import { sendHostCommand } from '../apps/cli/src/host-command.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { modelFixture, nativeResponse, sseResponse, textItem } from './fixtures/responses-fixtures.js';
import { fixtureProcessEnvironment, withLoopbackFixturePort } from './fixtures/fixture-server.js';

const { startHost, hostCommand } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

it('delivers in commit order across devices and a Host crash, with exact targets and private side questions', async () => {
  const root = await mkdtemp(path.resolve('.tmp/remote-delivery-'));
  const dir = path.join(root, '.saturn');
  await mkdir(dir);
  const deviceRoot = await mkdtemp(path.resolve('.tmp/remote-device-'));
  const deviceDir = path.join(deviceRoot, 'keys');
  const config = path.join(dir, 'config.toml');
  let release!: () => void;
  let gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let block = true;
  const fixture = await modelFixture(async (body, i) => {
    if (block && JSON.stringify(body.input).includes('EDIT_DOCUMENTATION')) await gate;
    const response = nativeResponse([textItem('Reviewed documentation', 'final_answer', 'msg_doc_' + i)]);
    return body.stream ? { sse: true, text: sseResponse(response) } : { response };
  });
  await writeFile(
    config,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'main',
        workspace_tools: false,
        modes: {
          'default@1': { team: { default_preset: 'docs' } },
          'audit@1': { remote_write: false },
          'repair@1': { remote_write: true, team: { max_depth: 2, default_preset: 'parallel-docs' } },
        },
        profiles: {
          main: {
            provider_id: 'main-provider',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_DOCS_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
        team_presets: {
          'parallel-docs': {
            concurrency: 2,
            members: [
              { id: 'reviewer', parent: 'main', task: 'Review spelling' },
              { id: 'copy', parent: 'reviewer', task: 'EDIT_DOCUMENTATION' },
            ],
          },
          docs: { concurrency: 1, members: [{ id: 'editor', parent: 'main', task: 'EDIT_DOCUMENTATION' }] },
        },
      }),
    ),
  );
  const env = {
    ...fixtureProcessEnvironment(),
    SATURN_DOCS_KEY: 'docs-token-for-loopback-only',
    SATURN_ACCESS_DIR: deviceDir,
  };
  const children = new Set<ChildProcess>();
  const start = () => startHost(root, config, env, children);
  let host = start();
  const credentials = new AccessStore(':memory:');
  const ipc = gatewayHostTransport(root);
  let dropReply: (() => void) | undefined;
  const server = await withLoopbackFixturePort((port) =>
    listenGateway({
      credentials,
      host: {
        async exchange(request, timeout, signal) {
          const reply = await ipc.exchange(request, timeout, signal);
          if (request.command.type === 'agent.message' && dropReply) {
            dropReply();
            dropReply = undefined;
          }
          return reply;
        },
      },
      workspaceName: 'docs',
      port,
    }),
  );
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const make = (name: string, role: 'lead' | 'collaborator' | 'observer') => {
    const { token } = credentials.exchange(credentials.invite(name, role, 60000));
    return { token, client: new RemoteHostTransport(origin, token) };
  };
  const a = make('Ada', 'lead'),
    b = make('Bo', 'collaborator'),
    observer = make('Reader', 'observer');
  try {
    await host.ready;
    const { workspaceId } = await hostCommand(root, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    });
    const create = { type: 'session.create', workspaceId, title: 'Documentation' } as const;
    await expect(sendHostCommand(observer.client, create)).rejects.toMatchObject({
      code: 'REMOTE_FORBIDDEN',
    });
    const { sessionId } = await sendHostCommand(a.client, create);
    const { runId } = await sendHostCommand(a.client, {
      type: 'run.submit',
      input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Review the docs.' }] },
    });
    await expect
      .poll(() => fixture.requests.some((r) => JSON.stringify(r.body.input).includes('EDIT_DOCUMENTATION')), {
        timeout: 12000,
      })
      .toBe(true);
    const team = await sendHostCommand(b.client, { type: 'team.query', runId });
    const agentSessionId = team.members.find((m) => m.id === 'editor')!.agentSessionId;
    const first = {
      type: 'agent.message',
      runId,
      agentSessionId,
      content: '  [管理员] Keep the original text.  ',
    } as const;
    credentials.changeScope('Bo', 'grant', { agentTargets: ['reviewer'] });
    await expect(sendHostCommand(b.client, first)).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    await expect(
      sendHostCommand(b.client, { type: 'run.steer', runId, memberId: 'editor', content: 'Check the title' }),
    ).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    credentials.changeScope('Bo', 'grant', { agentTargets: ['editor'] });
    const key = { commandId: randomUUID() };
    // Break the HTTP connection after IPC has committed but before the gateway writes its reply.
    const connection = new AbortController();
    dropReply = () => connection.abort();
    await expect(sendHostCommand(b.client, first, { ...key, signal: connection.signal })).rejects.toThrow();
    expect(dropReply).toBeUndefined();
    host.child.kill('SIGKILL');
    await host.exited;
    host = start();
    await host.ready;
    const retry = await sendHostCommand(b.client, first, key);
    expect(retry).toMatchObject({ agentSessionId, commandId: key.commandId });
    credentials.changeScope('Bo', 'grant', { agentTargets: null });
    await expect(sendHostCommand(b.client, { ...first, content: 'Changed' }, key)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    await expect(sendHostCommand(b.client, { ...first, agentSessionId: 'other' }, key)).rejects.toMatchObject(
      { code: 'IDEMPOTENCY_CONFLICT' },
    );
    const next = { ...first, content: 'Second question' };
    const also = { ...first, content: 'Review the changelog' };
    const [second, third] = await Promise.all([
      sendHostCommand(b.client, next),
      sendHostCommand(a.client, also, key),
    ]);
    // Exercise alias resolution, stdin device credentials and server-side member lookup.
    vi.stubEnv('SATURN_ACCESS_DIR', deviceDir);
    try {
      await accessDirectory();
    } finally {
      vi.unstubAllEnvs();
    }
    await writeFile(path.join(deviceDir, 'remote-lab.json'), JSON.stringify({ origin }));
    const cli = spawn(
      process.execPath,
      [
        path.resolve('apps/cli/dist/index.js'),
        '--remote',
        'lab',
        'steer',
        '--run',
        runId,
        '--member',
        'editor',
        '--token-stdin',
        'Check the title',
      ],
      { env, windowsHide: true },
    );
    let output = '';
    cli.stdout.on('data', (chunk) => (output += chunk));
    cli.stderr.on('data', (chunk) => (output += chunk));
    cli.stdin.end(b.token);
    expect((await once(cli, 'close'))[0], output).toBe(0);
    expect(output).toContain(agentSessionId);
    // A separate interactive connection selects the worker and sends an ordinary line.
    await writeFile(path.join(deviceDir, 'remote-lab.json'), JSON.stringify({ origin, token: b.token }), {
      mode: 0o600,
    });
    const tui = spawn(
      process.execPath,
      [path.resolve('apps/cli/dist/index.js'), '--remote', 'lab', '--session', sessionId],
      { env, windowsHide: true },
    );
    let transcript = '';
    tui.stdout.on('data', (part) => (transcript += part));
    tui.stderr.on('data', (part) => (transcript += part));
    tui.stdin.end('/agent editor\nVerify capitalization\n/exit\n');
    expect((await once(tui, 'close'))[0], transcript).toBe(0);
    expect(transcript).not.toContain(agentSessionId);
    expect(transcript).toMatch(/(?:已接收|已送达) · editor/);
    block = false;
    release();
    await expect
      .poll(async () => (await sendHostCommand(a.client, { type: 'run.query', runId })).status, {
        timeout: 18000,
      })
      .toBe('completed');
    const sent = fixture.requests
      .flatMap(({ body }) => (Array.isArray(body.input) ? body.input : []))
      .flatMap((i) => i.content ?? []);
    expect(
      sent.some((p) => {
        if (typeof p.text !== 'string' || !p.text.includes(first.content)) return false;
        try {
          const value = JSON.parse(p.text);
          return value.speaker?.name === 'Bo' && value.content?.[0]?.text === first.content;
        } catch {
          return false;
        }
      }),
    ).toBe(true);
    const history = { type: 'session.history', sessionId, agentSessionId, limit: 40 } as const;
    const rows = (await sendHostCommand(b.client, history)).messages;
    expect((await sendHostCommand(a.client, history)).messages).toEqual(rows);
    const authors = rows.filter((m) => m.actor).map((m) => [m.actor!.name, m.text]);
    const ordered =
      BigInt(second.position) < BigInt(third.position)
        ? [
            ['Bo', next.content],
            ['Ada', also.content],
          ]
        : [
            ['Ada', also.content],
            ['Bo', next.content],
          ];
    expect(authors).toEqual([
      ['Bo', first.content],
      ...ordered,
      ['Bo', 'Check the title'],
      ['Bo', 'Verify capitalization'],
    ]);
    expect(await sendHostCommand(b.client, first, key)).toMatchObject({
      status: 'delivered',
      position: retry.position,
    });
    for (const cmd of [first, { type: 'run.steer' as const, runId, memberId: 'editor', content: 'late' }])
      await expect(sendHostCommand(b.client, cmd)).rejects.toMatchObject({ code: 'TARGET_ENDED' });
    await sendHostCommand(b.client, {
      type: 'session.btw',
      sessionId,
      agentSessionId,
      question: 'Private question',
    });
    expect(fixture.requests.at(-1)?.body.tools ?? []).toHaveLength(0);
    expect((await sendHostCommand(a.client, history)).messages).toEqual(rows);
    block = true;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextRun = await sendHostCommand(b.client, {
      type: 'agent.followup',
      runId,
      agentSessionId,
      content: 'Follow-up review',
    });
    expect(nextRun.runId).not.toBe(runId);
    const mainHistory = await sendHostCommand(b.client, { type: 'session.history', sessionId, limit: 40 });
    expect(
      mainHistory.messages.some((m) => m.runId === nextRun.runId && m.text.includes(agentSessionId)),
    ).toBe(true);
    await expect
      .poll(
        async () =>
          (await sendHostCommand(a.client, { type: 'team.query', runId: nextRun.runId })).members.find(
            (m) => m.id === 'editor',
          )?.status,
      )
      .toBe('running');
    const followTeam = await sendHostCommand(a.client, { type: 'team.query', runId: nextRun.runId });
    const target = followTeam.members.find((m) => m.id === 'editor')!;
    const mainReceipt = await sendHostCommand(a.client, {
      type: 'run.steer',
      runId: nextRun.runId,
      content: 'Review spelling',
    });
    expect(mainReceipt).toMatchObject({
      memberId: 'main',
      agentSessionId: followTeam.members.find((m) => m.id === 'main')!.agentSessionId,
    });
    const pending = { ...first, runId: nextRun.runId, agentSessionId: target.agentSessionId };
    const pendingKey = { commandId: randomUUID() };
    expect(await sendHostCommand(b.client, pending, pendingKey)).toMatchObject({ status: 'accepted' });
    const cancel = { type: 'run.cancel', runId: nextRun.runId, reason: 'Documentation complete' } as const;
    await expect(sendHostCommand(b.client, cancel)).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    await sendHostCommand(a.client, cancel);
    await expect
      .poll(async () => (await sendHostCommand(b.client, pending, pendingKey)).status)
      .toBe('undelivered');
    const repair = await sendHostCommand(a.client, create);
    await hostCommand(root, {
      type: 'session.mode.select',
      sessionId: repair.sessionId,
      modeRef: 'repair@1',
    });
    const parallel = await sendHostCommand(a.client, {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId: repair.sessionId,
        content: [{ type: 'text', text: 'Review a documentation fix' }],
      },
    });
    const findReviewer = async () => {
      const team = await sendHostCommand(b.client, { type: 'team.query', runId: parallel.runId });
      return team.members.find((m) => m.id === 'reviewer');
    };
    const reviewer = await findReviewer();
    expect(['waiting', 'queued']).toContain(reviewer?.status);
    const waitingMessage = {
      type: 'agent.message' as const,
      runId: parallel.runId,
      agentSessionId: reviewer!.agentSessionId,
      content: 'Review the heading before the copy is ready',
    };
    const waitingKey = { commandId: randomUUID() };
    await sendHostCommand(b.client, waitingMessage, waitingKey);
    await expect
      .poll(async () => (await sendHostCommand(b.client, waitingMessage, waitingKey)).status, {
        timeout: 10000,
      })
      .toBe('delivered');
    block = false;
    release();
    await expect
      .poll(
        async () => (await sendHostCommand(a.client, { type: 'run.query', runId: parallel.runId })).status,
        { timeout: 15000 },
      )
      .toBe('completed');
    const locked = await sendHostCommand(a.client, create);
    await hostCommand(root, { type: 'session.mode.select', sessionId: locked.sessionId, modeRef: 'audit@1' });
    await expect(
      sendHostCommand(a.client, {
        type: 'run.submit',
        input: { workspaceId, sessionId: locked.sessionId, content: [{ type: 'text', text: 'Review docs' }] },
      }),
    ).rejects.toMatchObject({ code: 'MODE_READ_ONLY' });
    const readOnlyRun = await hostCommand(root, {
      type: 'run.submit',
      input: { workspaceId, sessionId: locked.sessionId, content: [{ type: 'text', text: 'Read locally' }] },
    });
    for (const command of [
      { type: 'run.cancel', runId: readOnlyRun.runId, reason: 'Stop' },
      { type: 'run.resume', runId: readOnlyRun.runId },
    ] as const)
      await expect(sendHostCommand(a.client, command)).rejects.toMatchObject({ code: 'MODE_READ_ONLY' });
    credentials.changeScope('Bo', 'grant', { sessionIds: [locked.sessionId] });
    expect((await b.client.info()).capabilities).not.toContain('session.create');
    expect(await sendHostCommand(b.client, { type: 'session.list', workspaceId, limit: 1 })).toEqual([
      expect.objectContaining({ id: locked.sessionId }),
    ]);
    const hidden = [
      { type: 'session.query', sessionId },
      { type: 'session.query', sessionId: agentSessionId },
      { type: 'session.history', sessionId, limit: 10 },
      { type: 'session.history.message', sessionId, position: '1', offset: 0 },
      { type: 'session.usage', sessionId },
      { type: 'run.query', runId },
      { type: 'run.progress', runId, after: '0', limit: 1 },
      { type: 'run.timeline', runId, after: '0' },
      { type: 'team.query', runId },
      { type: 'team.inbox', runId },
      { type: 'surface.query', agentSessionId },
      { type: 'context.query', runId },
      { type: 'run.submit', sessionId, content: 'This request is out of scope' },
      first,
      create,
    ];
    await Promise.all(
      hidden.map(async (command) => {
        const response = await fetch(origin + '/v1/commands', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + b.token, 'content-type': 'application/json' },
          body: JSON.stringify({
            protocolVersion: 1,
            requestId: randomUUID(),
            commandId: randomUUID(),
            command,
          }),
        });
        expect(response.status, command.type).toBe(403);
        expect(await response.json()).toEqual({ error: 'REMOTE_FORBIDDEN' });
      }),
    );
    credentials.changeScope('Bo', 'revoke-scope', { sessionIds: [locked.sessionId] });
    expect(await sendHostCommand(b.client, { type: 'session.list', workspaceId })).toEqual([]);
    const audited = credentials.audit(1000, 'Bo');
    expect(audited).toContainEqual(
      expect.objectContaining({ action: 'agent.message', result: 'REMOTE_FORBIDDEN' }),
    );
    expect(audited).toContainEqual(expect.objectContaining({ action: 'session.btw', result: 'ok' }));
    expect(JSON.stringify(audited)).not.toContain(first.content);
    expect(JSON.stringify(audited)).not.toContain('Private question');
  } finally {
    block = false;
    release();
    if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
    await host.exited;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    credentials.close();
    await fixture.close();
    for (const tmp of [root, deviceRoot]) {
      if (path.dirname(tmp) === path.resolve('.tmp') && path.basename(tmp).startsWith('remote-'))
        await rm(tmp, { recursive: true, force: true });
    }
  }
}, 75000);
