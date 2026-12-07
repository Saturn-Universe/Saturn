import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { AccessStore } from '../apps/cli/src/access-store.js';
import { CliError } from '../apps/cli/src/cli-diagnostics.js';
import { gatewayHostTransport } from '../apps/cli/src/gateway-host.js';
import { listenGateway } from '../apps/cli/src/gateway.js';
import { sendHostCommand } from '../apps/cli/src/host-command.js';
import { RemoteHostTransport } from '../apps/cli/src/remote-http.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment, withLoopbackFixturePort } from './fixtures/fixture-server.js';
import {
  callItem,
  modelFixture,
  nativeResponse,
  sseResponse,
  textItem,
} from './fixtures/responses-fixtures.js';

const { startHost, hostCommand, facts } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

it('serializes Lead approvals, retries the winning receipt, and restores credentials and local history', async () => {
  const base = await mkdtemp(path.resolve('.tmp/remote-governance-'));
  const root = path.join(base, 'workspace');
  const dir = path.join(root, '.saturn');
  const vault = path.join(base, 'access.sqlite');
  const config = path.join(dir, 'config.toml');
  const ledger = path.join(base, 'ledger.txt');
  await mkdir(dir, { recursive: true });
  const fixture = await modelFixture((body, index) => {
    const response = nativeResponse([
      index ? textItem('Finished') : callItem('mcp_ledger_record', '{"message":"remote-result"}'),
    ]);
    return body.stream ? { sse: true, text: sseResponse(response) } : { response };
  });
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
            credential_ref: 'env:SATURN_GOVERNANCE_KEY',
            capabilities: fixture.profile.models.fixed,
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
        modes: { 'review@1': { remote_write: true, allowed_tools: ['mcp_ledger_record'] } },
      }),
    ),
  );
  const env = { ...fixtureProcessEnvironment(), SATURN_GOVERNANCE_KEY: 'local-governance-fixture' };
  const database = path.join(workspaceDataDir(root, env), 'runtime.sqlite');
  const children = new Set();
  const start = () => startHost(root, config, env, children, ['--mode', 'review@1']);
  let host = start();
  let credentials = new AccessStore(vault);
  const ipc = gatewayHostTransport(root);
  let drop: string | undefined;
  let dropped: unknown;
  const gateway = () =>
    withLoopbackFixturePort((port) =>
      listenGateway({
        credentials,
        host: {
          async exchange(request, timeout, signal) {
            const reply = await ipc.exchange(request, timeout, signal);
            if (request.commandId === drop && request.command.type === 'tool.approval.resolve') {
              drop = undefined;
              dropped = JSON.parse(reply).result;
              throw new CliError('HOST_DISCONNECTED');
            }
            return reply;
          },
        },
        port,
        workspaceName: 'Governance',
      }),
    );
  let server = await gateway();
  const origin = () => 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const closeGateway = async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  const client = (token: string) => new RemoteHostTransport(origin(), token);
  try {
    await host.ready;
    const { workspaceId } = await hostCommand(root, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    });
    const { sessionId } = await hostCommand(root, {
      type: 'session.create',
      workspaceId,
      title: 'Local session',
    });
    const issue = (name: string, role: 'lead' | 'collaborator' | 'observer') =>
      credentials.exchange(credentials.invite(name, role, 60_000));
    const ada = issue('Ada', 'lead');
    const bea = issue('Bea', 'lead');
    const collaborator = issue('Writer', 'collaborator');
    const observer = issue('Reader', 'observer');
    const expected = ['tool.approval.resolve', 'run.cancel', 'run.resume'];
    expect((await client(ada.token).info()).capabilities).toEqual(expect.arrayContaining(expected));
    for (const token of [observer.token, collaborator.token])
      expect((await client(token).info()).capabilities.filter((item) => expected.includes(item))).toEqual([]);

    const { runId } = await hostCommand(root, {
      type: 'run.submit',
      input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Record a review decision.' }] },
    });
    const readRun = () => sendHostCommand(client(observer.token), { type: 'run.query', runId });
    await expect.poll(async () => (await readRun()).status, { timeout: 15_000 }).toBe('paused');
    const pending = (await readRun()).tools!.find((tool) => tool.approval?.status === 'pending')!;
    const approvalId = pending.approval!.request.approvalId;
    const decide = (approved: boolean) => ({
      type: 'tool.approval.resolve' as const,
      resume: false,
      decision: { approvalId, toolCallId: pending.call.id, approved, reason: 'Review complete' },
    });
    for (const token of [collaborator.token, observer.token]) {
      await expect(sendHostCommand(client(token), decide(true))).rejects.toMatchObject({
        code: 'REMOTE_FORBIDDEN',
      });
      await expect(
        sendHostCommand(client(token), { type: 'run.cancel', runId, reason: 'Stop' }),
      ).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
      await expect(sendHostCommand(client(token), { type: 'run.resume', runId })).rejects.toMatchObject({
        code: 'REMOTE_FORBIDDEN',
      });
    }
    const firstId = randomUUID();
    const secondId = randomUUID();
    drop = firstId;
    const choices = [
      { actor: ada, name: 'Ada', command: decide(true), commandId: firstId },
      { actor: bea, name: 'Bea', command: decide(false), commandId: secondId },
    ];
    const raced = await Promise.allSettled(
      choices.map(({ actor, command, commandId }) =>
        sendHostCommand(client(actor.token), command, { commandId }),
      ),
    );
    expect(raced[0]).toMatchObject({ status: 'rejected' });
    expect(dropped).toBeDefined();
    const results = await Promise.all(
      choices.map(({ actor, command, commandId }) =>
        sendHostCommand(client(actor.token), command, { commandId }),
      ),
    );
    expect(results[0]).toEqual(dropped);
    expect(raced[1]).toEqual({ status: 'fulfilled', value: results[1] });
    const winnerIndex = results.findIndex((result) => result.outcome === 'resolved');
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    const winner = choices[winnerIndex]!;
    const loser = results[1 - winnerIndex]!;
    expect(loser).toMatchObject({
      outcome: 'already_processed',
      decidedBy: winner.name,
      approved: winner.command.decision.approved,
      decidedAt: results[winnerIndex]!.decidedAt,
      cursor: results[winnerIndex]!.cursor,
    });
    expect(Date.parse(loser.decidedAt!)).toBeGreaterThan(0);
    expect(
      facts(root).filter((fact: { event_type: string }) => fact.event_type === 'tool.approval.resolved'),
    ).toHaveLength(1);
    await expect(
      sendHostCommand(
        client(winner.actor.token),
        {
          ...winner.command,
          decision: { ...winner.command.decision, reason: 'Changed' },
        },
        { commandId: winner.commandId },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await sendHostCommand(client(ada.token), { type: 'run.resume', runId })).toMatchObject({ runId });
    await expect.poll(async () => (await readRun()).status, { timeout: 15_000 }).toBe('completed');
    const content = await readFile(ledger, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    expect(content).toBe(winner.command.decision.approved ? 'remote-result\n' : '');

    credentials.revoke(observer.deviceId);
    await expect(client(observer.token).info()).rejects.toMatchObject({ code: 'DEVICE_UNAUTHORIZED' });
    expect(credentials.audit(20, 'Reader')).toContainEqual(
      expect.objectContaining({
        action: 'authenticate',
        deviceId: observer.deviceId,
        result: 'UNAUTHORIZED',
      }),
    );
    await closeGateway();
    await hostCommand(root, { type: 'host.shutdown' });
    await host.exited;
    credentials.close();
    for (const file of [vault, database]) {
      await copyFile(file, file + '.backup');
      await rm(file);
      await copyFile(file + '.backup', file);
    }
    credentials = new AccessStore(vault);
    host = start();
    await host.ready;
    server = await gateway();
    expect((await client(ada.token).info()).member.name).toBe('Ada');
    await expect(client(observer.token).info()).rejects.toMatchObject({ code: 'DEVICE_UNAUTHORIZED' });
    expect(await hostCommand(root, { type: 'session.query', sessionId })).toMatchObject({
      title: 'Local session',
    });
    expect(await sendHostCommand(client(ada.token), { type: 'session.query', sessionId })).toMatchObject({
      title: 'Local session',
    });
    expect(credentials.audit(20)).toContainEqual(
      expect.objectContaining({
        action: 'tool.approval.resolve',
        commandId: winner.commandId,
        result: 'resolved',
      }),
    );
  } finally {
    await closeGateway();
    if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill();
    await host.exited;
    credentials.close();
    await fixture.close();
    await rm(base, { recursive: true, force: true });
  }
}, 60_000);
