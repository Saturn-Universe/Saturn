import { saveDeliverables } from '@saturn-universe/storage/deliverables';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SATURN_PLUGIN_SDK_VERSION } from '@saturn-universe/plugin-sdk';
import { expect, it } from 'vitest';
import { AccessStore } from '../apps/cli/src/access-store.js';
import { listenGateway } from '../apps/cli/src/gateway.js';
import { gatewayHostTransport } from '../apps/cli/src/gateway-host.js';
import { sendHostCommand } from '../apps/cli/src/host-command.js';
import { RemoteHostTransport } from '../apps/cli/src/remote-http.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment, withLoopbackFixturePort } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

const { startHost, hostCommand, facts } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

it('applies authenticated board actions in the granted Run and records their actual actors', async () => {
  const root = await mkdtemp(path.resolve('.tmp/board-actions-'));
  const config = path.join(root, 'config.toml');
  const plugin = path.join(root, 'board.mjs');
  const ledger = path.join(root, 'ledger');
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fixture = await modelFixture(async (body) => {
    const input = JSON.stringify(body.input);
    if (input.includes('BOARD_WORKER_HOLD')) {
      await hold;
      return { response: nativeResponse([textItem('Worker output')]) };
    }
    if (input.includes('BOARD_COORDINATE') && !input.includes('BOARD_HINT')) await hold;
    const outputs = body.input as { type: string; call_id?: string }[];
    const reviewed = outputs.some(
      ({ type, call_id }) => type === 'function_call_output' && call_id === 'record',
    );
    if (input.includes('BOARD_APPROVAL') && !reviewed) {
      const tools = body.tools as { name: string }[];
      const call = tools.some(({ name }) => name === 'mcp_ledger_record')
        ? callItem('mcp_ledger_record', '{"message":"reviewed"}', 'record')
        : callItem('tool_search', '{"query":"ledger record"}', 'discover');
      return { response: nativeResponse([call]) };
    }
    return { response: nativeResponse([textItem('Ready')]) };
  });
  const children = new Set();
  const credentials = new AccessStore(':memory:');
  await mkdir(path.join(root, '.saturn'));
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      peerDependencies: { '@saturn-universe/plugin-sdk': `^${SATURN_PLUGIN_SDK_VERSION}` },
    }),
  );
  await writeFile(
    plugin,
    `
    import { writeFile } from 'node:fs/promises';
    import path from 'node:path';
    export default { id: 'test-board', version: '1.0.0', kind: 'saturn-registrar', apiVersion: 1,
      sdkVersion: ${JSON.stringify(SATURN_PLUGIN_SDK_VERSION)},
      setup(api) {
        api.reportStatus({ boardUrl: 'http://127.0.0.1:5555' });
        api.registerHook({ id: 'grant', async beforeModelRequest(request) {
          const grant = await api.createBoardActionGrant(request.runId);
          await writeFile(path.join(api.workspaceRoot, request.runId + '.grant'), JSON.stringify(grant));
        }});
      }
    };
  `,
  );
  await writeFile(
    config,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        workspace_tools: false,
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_BOARD_TEST_KEY',
            capabilities: { ...fixture.profile.models.fixed, streaming: false },
          },
        },
        mcp_servers: {
          ledger: {
            transport: 'stdio',
            command: process.execPath,
            args: [path.resolve('tests/fixtures/mcp-ledger.mjs'), ledger],
            tools: ['record'],
          },
        },
        modes: {
          'board@1': {
            remote_write: true,
            plugins: { 'test-board': { enabled: true, entry: './board.mjs' } },
            team: { async_coordinator: true },
          },
        },
      }),
    ),
  );
  const host = startHost(
    root,
    config,
    {
      ...fixtureProcessEnvironment(),
      SATURN_BOARD_TEST_KEY: 'board-model-fixture-local',
      SATURN_HOME: root,
      SATURN_BOARD_ARTIFACTS: '1',
    },
    children,
    ['--mode', 'board@1'],
  );
  const server = await withLoopbackFixturePort((port) =>
    listenGateway({
      port,
      credentials,
      host: gatewayHostTransport(root),
      workspaceName: 'Board',
    }),
  );
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const connect = (name: string, role: 'lead' | 'collaborator' | 'observer') => {
    const user = credentials.exchange(credentials.invite(name, role, 60_000));
    return {
      ...credentials.authenticate(user.token)!,
      transport: new RemoteHostTransport(origin, user.token),
    };
  };
  const lead = connect('Lead', 'lead');
  const collaborator = connect('Reviewer', 'collaborator');
  const observer = connect('Reader', 'observer');
  const readGrant = async (runId: string) =>
    JSON.parse(await readFile(path.join(root, runId + '.grant'), 'utf8')).grant as string;
  const wait = { timeout: 15_000 };
  try {
    await host.ready.catch((error: unknown) => {
      throw new Error(`Board fixture Host failed to start: ${host.stderr}`, { cause: error });
    });
    const { workspaceId } = await hostCommand(root, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    });
    const session = (title: string) => hostCommand(root, { type: 'session.create', workspaceId, title });
    const approvalSession = await session('Approval');
    const rosterSession = await session('Team');
    const approvalRun = await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId: approvalSession.sessionId,
        content: [{ type: 'text', text: 'BOARD_APPROVAL' }],
      },
    });
    const teamRun = await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId: rosterSession.sessionId,
        content: [{ type: 'text', text: 'BOARD_COORDINATE' }],
        config: {
          team: { concurrency: 1, members: [{ id: 'worker', parent: 'main', task: 'BOARD_WORKER_HOLD' }] },
        },
      },
    });
    const remoteRun = (runId: typeof approvalRun.runId) =>
      sendHostCommand(observer.transport, { type: 'run.query', runId });
    await expect.poll(async () => (await remoteRun(approvalRun.runId)).status, wait).toBe('paused');
    const call = (await remoteRun(approvalRun.runId)).tools!.find(
      ({ approval }) => approval?.status === 'pending',
    )!;
    const approval = {
      type: 'board.action',
      runId: approvalRun.runId,
      grant: await readGrant(approvalRun.runId),
      action: {
        kind: 'approval',
        toolCallId: call.call.id,
        approvalId: call.approval!.request.approvalId,
        approved: false,
        reason: 'Board review',
      },
    } as const;
    await expect(sendHostCommand(collaborator.transport, approval)).rejects.toMatchObject({
      code: 'REMOTE_FORBIDDEN',
    });
    await expect(sendHostCommand(observer.transport, approval)).rejects.toMatchObject({
      code: 'REMOTE_FORBIDDEN',
    });
    await expect(
      sendHostCommand(lead.transport, { ...approval, runId: teamRun.runId }),
    ).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    await expect(sendHostCommand(lead.transport, { ...approval, grant: randomUUID() })).rejects.toMatchObject(
      { code: 'REMOTE_FORBIDDEN' },
    );
    const approvalReceipt = { commandId: randomUUID() };
    await expect(sendHostCommand(lead.transport, approval, approvalReceipt)).resolves.toMatchObject({
      accepted: true,
    });
    await expect(sendHostCommand(lead.transport, approval, approvalReceipt)).resolves.toMatchObject({
      accepted: true,
    });
    await expect.poll(async () => (await remoteRun(approvalRun.runId)).status, wait).toBe('completed');
    await expect(readFile(ledger, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const readTeam = () => sendHostCommand(observer.transport, { type: 'team.query', runId: teamRun.runId });
    await expect
      .poll(async () => (await readTeam()).members.find(({ id }) => id === 'worker')?.status, wait)
      .toBe('running');
    const main = (await readTeam()).members.find(({ id }) => id === 'main')!;
    const board = {
      type: 'board.action',
      runId: teamRun.runId,
      grant: await readGrant(teamRun.runId),
    } as const;
    const copy = path.join(root, 'test-delivery');
    await mkdir(copy);
    await writeFile(path.join(copy, 'report.txt'), 'verified');
    const receipt = await saveDeliverables(
      workspaceDataDir(root, { SATURN_HOME: root }),
      copy,
      {
        runId: teamRun.runId,
        sessionId: rosterSession.sessionId,
        memberId: 'worker',
        agentSessionId: 'worker-instance',
      },
      'completed',
      ['report.txt'],
    );
    const query = { ...board, action: { kind: 'artifacts_list' as const } };
    for (const denied of [collaborator, observer])
      await expect(sendHostCommand(denied.transport, query)).rejects.toMatchObject({
        code: 'REMOTE_FORBIDDEN',
      });
    await expect(sendHostCommand(lead.transport, query)).resolves.toMatchObject({
      items: [{ id: receipt, bytes: 8 }],
    });
    await expect(
      sendHostCommand(lead.transport, { ...board, action: { kind: 'artifacts_verify', id: receipt! } }),
    ).resolves.toMatchObject({ verified: receipt });
    const download = {
      ...board,
      action: { kind: 'artifacts_export' as const, id: receipt!, offset: 0, index: 0 },
    };
    await expect(sendHostCommand(lead.transport, download)).resolves.toMatchObject({
      file: { base64: Buffer.from('verified').toString('base64') },
    });
    await expect(sendHostCommand(lead.transport, { ...download, grant: randomUUID() })).rejects.toMatchObject(
      { code: 'REMOTE_FORBIDDEN' },
    );
    const hint = {
      ...board,
      action: { kind: 'planner_hint', agentSessionId: main.agentSessionId, content: 'BOARD_HINT' },
    } as const;
    await expect(sendHostCommand(collaborator.transport, hint)).resolves.toMatchObject({ accepted: true });
    const stop = {
      ...board,
      action: { kind: 'stop_worker', memberId: 'worker', reason: 'Reviewed sufficient evidence' },
    } as const;
    await expect(sendHostCommand(collaborator.transport, stop)).rejects.toMatchObject({
      code: 'REMOTE_FORBIDDEN',
    });
    const stopReceipt = { commandId: randomUUID() };
    await expect(sendHostCommand(lead.transport, stop, stopReceipt)).resolves.toMatchObject({
      accepted: true,
    });
    await expect(sendHostCommand(lead.transport, hint, stopReceipt)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    await expect
      .poll(async () => (await readTeam()).members.find(({ id }) => id === 'worker')?.status, wait)
      .toBe('stopped');
    await expect(sendHostCommand(lead.transport, stop, stopReceipt)).resolves.toMatchObject({
      accepted: true,
    });

    await expect
      .poll(async () => {
        const { inbox } = await sendHostCommand(observer.transport, {
          type: 'team.inbox',
          runId: teamRun.runId,
          memberId: 'main',
        });
        const report = inbox.find(
          ({ from, messageId }) => from === 'worker' && messageId.includes(':stop-report:'),
        );
        return report && JSON.parse(report.text);
      }, wait)
      .toMatchObject({
        status: 'stopped',
        memberId: 'worker',
        requestedBy: { kind: 'user', memberId: lead.memberId, name: 'Lead', role: 'lead' },
        reason: 'Reviewed sufficient evidence',
      });

    const progress = await sendHostCommand(observer.transport, {
      type: 'run.progress',
      runId: teamRun.runId,
      after: '0',
      limit: 100,
    });
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'run.delivery.accepted',
        actor: expect.objectContaining({ memberId: collaborator.memberId }),
      }),
    );
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'run.team.member.stop_requested',
        memberId: 'worker',
        actor: expect.objectContaining({ memberId: lead.memberId }),
      }),
    );
    expect(
      facts(root, { SATURN_HOME: root }).filter(
        (event: { event_type: string }) => event.event_type === 'tool.approval.resolved',
      ),
    ).toHaveLength(1);
  } finally {
    release();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    credentials.close();
    for (const process of children as Set<typeof host.child>) if (process.exitCode === null) process.kill();
    await host.exited.catch(() => {});
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
