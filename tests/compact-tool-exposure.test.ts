import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { isTerminalRunStatus } from '@saturn-universe/core';
import type {
  CommandId,
  HostCommand,
  RunId,
  SessionId,
  ToolBinding,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { openMcpServer } from '@saturn-universe/tools';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { callItem, modelFixture, nativeResponse } from './fixtures/responses-fixtures.js';

vi.mock('@saturn-universe/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@saturn-universe/tools')>()),
  openMcpServer: vi.fn(),
}));

it('keeps built-in schemas stable and appends MCP discoveries across Runs', async () => {
  const lookup = vi.fn(async () => ({
    effect: 'none' as const,
    outcome: {
      status: 'success' as const,
      content: [{ type: 'text' as const, text: 'Retained fixture output\n'.repeat(8000) }],
    },
  }));
  const mcpTool = (name: string, invoke: ToolBinding['handler']['invoke']): ToolBinding => ({
    definition: {
      name: `mcp_fixture_${name}`,
      version: 'fixture-v1',
      description: `Fixture ${name}`,
      source: { kind: 'mcp', serverId: 'fixture', remoteName: name },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      effects: 'read',
      concurrency: 'parallel',
      timeoutMs: 5000,
      supportsIdempotencyKey: false,
      supportsReconcile: false,
    },
    handler: { invoke },
  });
  const ignored = vi.fn(async () => ({
    effect: 'none' as const,
    outcome: { status: 'success' as const, content: [] },
  }));
  vi.mocked(openMcpServer).mockResolvedValue({
    bindings: [mcpTool('lookup', lookup), mcpTool('unrelated', ignored)],
    close: async () => {},
  });
  const fixture = await modelFixture((_body, index) => ({
    response:
      index < 4
        ? nativeResponse([
            index === 0
              ? callItem(
                  'shell',
                  JSON.stringify({
                    command: process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5',
                    yield_ms: 0,
                    timeout_ms: 8000,
                  }),
                  'start',
                )
              : index === 1
                ? callItem('tool_search', JSON.stringify({ query: 'unrelated' }), 'discover_first')
                : index === 2
                  ? callItem('tool_search', JSON.stringify({ query: 'lookup' }), 'discover_second')
                  : callItem('mcp_fixture_lookup', '{}', 'lookup'),
          ])
        : nativeResponse(),
  }));
  const root = await mkdtemp(path.resolve('.tmp/compact-tool-wire-'));
  const home = path.join(root, 'home');
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('COMPACT_WIRE_KEY', 'synthetic-fixture-key');
  await mkdir(home);
  await mkdir(path.join(root, '.saturn'));
  await writeFile(
    path.join(home, 'config.toml'),
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:COMPACT_WIRE_KEY',
            capabilities: { ...fixture.profile.models.fixed, images: false },
          },
        },
        mcp_servers: { fixture: { transport: 'stdio', command: 'fixture-mcp' } },
      }),
    ),
  );
  const store = await openSqliteStore({
    filename: path.join(root, '.saturn', 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const diagnostics: string[] = [];
  const host = await composeRuntime(store, root, {}, { write: (line) => void diagnostics.push(line) });
  try {
    const send = (command: HostCommand) =>
      host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command,
      });
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const { sessionId } = (await send({
      type: 'session.create',
      workspaceId,
      title: 'Compact tool exposure',
    })) as {
      sessionId: SessionId;
    };
    const { runId } = (await send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        permissionMode: 'full',
        nonInteractive: true,
        content: [{ type: 'text', text: 'Exercise the tools in this fixture.' }],
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => isTerminalRunStatus((await store.stateReader.run(runId)).status), { timeout: 9000 })
      .toBe(true);
    const next = (await send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        permissionMode: 'full',
        nonInteractive: true,
        content: [{ type: 'text', text: 'Continue after the discoveries.' }],
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => isTerminalRunStatus((await store.stateReader.run(next.runId)).status), {
        timeout: 9000,
      })
      .toBe(true);
    const wireRequests = fixture.requests.filter(({ body }) => Array.isArray(body.tools));
    const names = wireRequests.map(({ body }) => (body.tools as { name: string }[]).map(({ name }) => name));
    expect(await store.stateReader.run(runId), JSON.stringify({ names, diagnostics })).toMatchObject({
      status: 'completed',
    });
    expect(await store.stateReader.run(next.runId), JSON.stringify({ names, diagnostics })).toMatchObject({
      status: 'completed',
    });
    expect(names).toHaveLength(6);
    expect(names[0]).toEqual(
      expect.arrayContaining([
        'read_file',
        'glob',
        'grep',
        'edit_file',
        'write_file',
        'shell',
        'read_process',
        'write_process',
        'stop_process',
        'read_tool_result',
        'tool_search',
      ]),
    );
    for (const hidden of ['ask_operator', 'view_image', 'mcp_fixture_lookup', 'mcp_fixture_unrelated'])
      expect(names[0]).not.toContain(hidden);
    const initial = names[0]!;
    const first = [...initial, 'mcp_fixture_unrelated'];
    const second = [...first, 'mcp_fixture_lookup'];
    expect(names.slice(1)).toEqual([initial, first, second, second, second]);
    const previousInput = wireRequests[4]!.body.input as unknown[];
    const nextInput = wireRequests[5]!.body.input as unknown[];
    expect(nextInput.slice(0, previousInput.length)).toEqual(previousInput);
    expect(lookup).toHaveBeenCalledOnce();
    expect(ignored).not.toHaveBeenCalled();
  } finally {
    await host.close();
    await store.close();
    await fixture.close();
    vi.unstubAllEnvs();
  }
}, 15000);
