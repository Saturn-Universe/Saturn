import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolBinding } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { openMcpServer } from '@saturn-universe/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import {
  createWorkspaceSessionAndSubmit,
  stubHostEnvProbe,
  waitForRunTerminal,
  writeFixtureCatalog,
} from './fixtures/host-harness.js';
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

    stubHostEnvProbe(root);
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
    const writeUserCatalog = (trustedWorkspaces?: string[]) =>
      writeFixtureCatalog(userConfig, fixture, {
        credentialEnv: 'SATURN_MCP_TEST_KEY',
        ...(trustedWorkspaces ? { extraCatalog: { trusted_mcp_workspaces: trustedWorkspaces } } : {}),
      });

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

        const { runId } = await createWorkspaceSessionAndSubmit(host1, root, {
          title: 'untrusted',
          prompt: 'Hello',
          extraInput: { permissionMode: 'default' },
        });
        await waitForRunTerminal(store1, runId);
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
