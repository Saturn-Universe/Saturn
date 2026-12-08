import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CommandId, RunId, SessionId, ToolBinding, WorkspaceId } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { openMcpServer } from '@saturn-universe/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

vi.mock('@saturn-universe/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@saturn-universe/tools')>()),
  openMcpServer: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('project .mcp.json discovery, env expansion, and workspace trust gating', () => {
  it('blocks untrusted .mcp.json execution with pending_trust without breaking normal runs, then connects after trust', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/mcp-trust-e2e-'));
    const root = path.join(directory, 'workspace');
    const home = path.join(directory, 'saturn-home');
    await mkdir(root, { recursive: true });
    await mkdir(home, { recursive: true });

    await writeFile(
      path.join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          proj_http: {
            type: 'streamable-http',
            url: 'https://127.0.0.1:9443/mcp',
            headers: {
              Authorization: 'Bearer ${PROJ_MCP_TOKEN:-fallback-token}',
            },
            readOnlyTools: ['ping'],
          },
        },
      }),
      'utf8',
    );

    vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
      platform: process.platform,
      arch: process.arch,
      pathSep: path.sep,
      workspaceRoot: root,
      availableReadonlyCommands: [],
      missingReadonlyCommands: [],
      availableRuntimes: [],
      isGitRepo: false,
    });
    vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
      workspaceEntries: [],
      isGitRepo: false,
    });
    vi.stubEnv('SATURN_HOME', home);
    vi.stubEnv('SATURN_MCP_TEST_KEY', 'model-key');
    vi.stubEnv('PROJ_MCP_TOKEN', 'live-secret-token');

    const fixture = await modelFixture((body) => {
      const hasOutput =
        Array.isArray(body.input) &&
        body.input.some(
          (item) =>
            item && typeof item === 'object' && (item as { type?: string }).type === 'function_call_output',
        );
      const hasPing =
        Array.isArray(body.tools) &&
        body.tools.some(
          (tool) =>
            tool && typeof tool === 'object' && (tool as { name?: string }).name === 'mcp_proj_http_ping',
        );
      if (hasPing && !hasOutput) {
        return { response: nativeResponse([callItem('mcp_proj_http_ping', '{}', 'call-ping')]) };
      }
      return { response: nativeResponse([textItem('OK', 'final_answer', 'ok')]) };
    });

    const userConfig = path.join(home, 'config.toml');
    const writeUserCatalog = async (trustedWorkspaces?: string[]) => {
      await writeFile(
        userConfig,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            ...(trustedWorkspaces ? { trusted_mcp_workspaces: trustedWorkspaces } : {}),
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MCP_TEST_KEY',
                capabilities: { ...fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
    };

    try {
      // 1. Untrusted workspace: openMcpServer is NOT called, status reports pending_trust, normal run succeeds
      await writeUserCatalog();
      vi.mocked(openMcpServer).mockClear();
      const store1 = await openSqliteStore({
        filename: path.join(root, 'runtime1.sqlite'),
        instanceId: randomUUID(),
      });
      const host1 = await composeRuntime(store1, root, { configFile: userConfig });
      try {
        await host1.recover();
        expect(openMcpServer).not.toHaveBeenCalled();
        expect(host1.status.mcpServers).toEqual([
          expect.objectContaining({
            id: 'proj_http',
            scope: 'project',
            transport: 'http',
            discovery: 'pending_trust',
            toolCount: 0,
          }),
        ]);

        const ws = (await host1.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: { type: 'workspace.create', rootUri: pathToFileURL(root).href },
        })) as { workspaceId: WorkspaceId };
        const sess = (await host1.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: { type: 'session.create', workspaceId: ws.workspaceId, title: 'untrusted' },
        })) as { sessionId: SessionId };
        const run1 = (await host1.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: {
            type: 'run.submit',
            input: {
              workspaceId: ws.workspaceId,
              sessionId: sess.sessionId,
              permissionMode: 'default',
              content: [{ type: 'text', text: 'Hello' }],
            },
          },
        })) as { runId: RunId };
        for (let i = 0; i < 100; i += 1) {
          const d = (await host1.handle({
            protocolVersion: 1,
            requestId: randomUUID(),
            commandId: randomUUID() as CommandId,
            command: { type: 'run.query', runId: run1.runId },
          })) as { status: string };
          if (d.status === 'completed') break;
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(
          (fixture.requests[0]!.body.tools as { name: string }[]).some((t) => t.name.startsWith('mcp_')),
        ).toBe(false);
      } finally {
        await host1.close();
        await store1.close();
      }

      // 2. Trusted workspace: connects, expands ${PROJ_MCP_TOKEN:-fallback-token}, exposes tool
      const pingBinding: ToolBinding = {
        definition: {
          name: 'mcp_proj_http_ping',
          version: 'v1',
          description: 'Ping remote MCP',
          source: { kind: 'mcp', serverId: 'proj_http', remoteName: 'ping' },
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          effects: 'read',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'parallel',
          timeoutMs: 5000,
        },
        handler: {
          invoke: vi.fn(async () => ({
            effect: 'none' as const,
            outcome: { status: 'success' as const, content: [{ type: 'text' as const, text: 'pong' }] },
          })),
        },
      };
      vi.mocked(openMcpServer).mockResolvedValueOnce({
        bindings: [pingBinding],
        close: async () => {},
      });

      await writeUserCatalog([root]);
      const store2 = await openSqliteStore({
        filename: path.join(root, 'runtime2.sqlite'),
        instanceId: randomUUID(),
      });
      const host2 = await composeRuntime(store2, root, { configFile: userConfig });
      try {
        await host2.recover();
        expect(openMcpServer).toHaveBeenCalledWith(
          'proj_http',
          expect.objectContaining({
            transport: 'http',
            url: 'https://127.0.0.1:9443/mcp',
            headers: { Authorization: 'Bearer live-secret-token' },
            readOnlyTools: ['ping'],
          }),
          root,
          expect.any(AbortSignal),
          expect.objectContaining({ put: expect.any(Function) }),
          expect.any(Function),
        );
        expect(host2.status.mcpServers).toEqual([
          expect.objectContaining({
            id: 'proj_http',
            scope: 'project',
            transport: 'http',
            discovery: 'ready',
            toolCount: 1,
          }),
        ]);
      } finally {
        await host2.close();
        await store2.close();
      }
    } finally {
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
