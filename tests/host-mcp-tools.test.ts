import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RunConfig, RunId, ToolBinding, ToolCallId, ToolDefinition } from '@saturn-universe/core';
import { openMcpServer } from '@saturn-universe/tools';
import { interactiveToolPolicies, openHostTools } from '../apps/runtime-host/src/host-tools.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  parseProviderToml,
} from '../apps/runtime-host/src/provider-catalog.js';
import { capabilities, config, hash, toolDefinition } from './fixtures/event-fixtures.js';

vi.mock('@saturn-universe/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@saturn-universe/tools')>()),
  openMcpServer: vi.fn(),
}));

const root = path.resolve('.tmp');
const settings = {
  workspaceTools: true,
  counter: { approval: 'allow' as const },
  mcpServers: {
    fixture: {
      transport: 'stdio' as const,
      command: process.execPath,
      args: ['fixture.mjs'],
      tools: ['lookup', 'write'],
      read_only_tools: ['lookup'],
    },
  },
};
function remoteTool(remoteName: string, effects: ToolDefinition['effects'], version = 'v1'): ToolBinding {
  return {
    definition: {
      ...toolDefinition,
      name: 'mcp_fixture_' + remoteName,
      version,
      source: { kind: 'mcp', serverId: 'fixture', remoteName },
      effects,
      concurrency: effects === 'read' ? 'parallel' : 'serial_per_run',
    },
    handler: { invoke: vi.fn() },
  };
}
const reader = remoteTool('lookup', 'read');
const writer = remoteTool('write', 'non_idempotent_write');
const request = (definition: ToolDefinition, policyVersion = '1') => ({
  definition,
  policyVersion,
  toolCallId: 'test-call' as ToolCallId,
  runId: 'test-run' as RunId,
  argumentsHash: 'test-hash',
  resources: [],
});

it('uses user MCP read effects for default permission and keeps project scope gated', async () => {
  vi.mocked(openMcpServer)
    .mockResolvedValueOnce({ bindings: [reader], close: async () => {} })
    .mockResolvedValueOnce({ bindings: [reader], close: async () => {} });
  const hintedServer = {
    transport: 'stdio' as const,
    command: process.execPath,
    args: ['fixture.mjs'],
    tools: ['lookup'],
  };
  const userHost = await openHostTools(
    root,
    {
      mcpServers: { fixture: hintedServer },
      mcpServerMeta: { fixture: { scope: 'user', trusted: true, source: 'user' } },
    },
    true,
    hash,
  );
  const projectHost = await openHostTools(
    root,
    {
      mcpServers: { fixture: hintedServer },
      mcpServerMeta: { fixture: { scope: 'project', trusted: true, source: 'project' } },
    },
    true,
    hash,
  );
  try {
    expect(
      await userHost.policy.evaluate(request(reader.definition, interactiveToolPolicies.default)),
    ).toMatchObject({
      decision: 'allow',
    });
    expect(
      await projectHost.policy.evaluate(request(reader.definition, interactiveToolPolicies.default)),
    ).toMatchObject({ decision: 'ask' });
  } finally {
    await userHost.close();
    await projectHost.close();
  }
});

it('keeps MCP authorization independent of an allowed local counter', async () => {
  const close = vi.fn(async () => {});
  vi.mocked(openMcpServer).mockResolvedValueOnce({ bindings: [reader, writer], close });
  const host = await openHostTools(root, settings, true, hash);
  try {
    expect(openMcpServer).toHaveBeenCalledWith(
      'fixture',
      {
        transport: 'stdio',
        command: process.execPath,
        args: ['fixture.mjs'],
        tools: ['lookup', 'write'],
        readOnlyTools: ['lookup'],
      },
      root,
      expect.any(AbortSignal),
      undefined,
      expect.any(Function),
    );
    for (const [def, decision] of [
      [(await host.registry.resolve('counter', '1')).definition, 'allow'],
      [reader.definition, 'allow'],
      [writer.definition, 'ask'],
      [{ ...writer.definition, effects: 'read' as const }, 'ask'],
      [remoteTool('unexpected', 'read').definition, 'deny'],
      [{ ...writer.definition, source: { kind: 'plugin' as const, sourceId: 'fixture' } }, 'deny'],
    ] as const) {
      expect(await host.policy.evaluate(request(def))).toMatchObject({ decision });
    }
    expect(await host.policy.evaluate(request(reader.definition, 'unavailable'))).toMatchObject({
      decision: 'deny',
    });
  } finally {
    await host.close();
  }
  expect(close).toHaveBeenCalledOnce();
});

it('registers spawn_team v2 for the current MCP tool set without workspace tools', async () => {
  vi.mocked(openMcpServer).mockResolvedValueOnce({ bindings: [reader], close: async () => {} });
  const host = await openHostTools(
    root,
    {
      mcpServers: {
        fixture: {
          transport: 'stdio',
          command: process.execPath,
          args: ['fixture.mjs'],
          tools: ['lookup'],
        },
      },
      workspaceTools: false,
    },
    true,
    hash,
  );
  try {
    const toolSetVersion = host.defaultVersion(capabilities);
    const snapshot = await host.registry.snapshot({ toolSetVersion } as RunConfig);
    const spawnTeam = snapshot.definitions.find(({ name }) => name === 'spawn_team');
    expect(spawnTeam).toMatchObject({
      version: '2',
      inputSchema: {
        properties: {
          members: {
            items: {
              properties: {
                workSubpath: { type: 'string' },
                sandboxProfile: { type: 'string' },
              },
            },
          },
        },
      },
    });
  } finally {
    await host.close();
  }
});

it('preserves the original model-visible tools after a server revision or Mode selection changes', async () => {
  vi.mocked(openMcpServer)
    .mockResolvedValueOnce({ bindings: [reader, writer], close: async () => {} })
    .mockResolvedValueOnce({
      bindings: [remoteTool('write', 'non_idempotent_write', 'v2'), reader],
      close: async () => {},
    });
  const original = await openHostTools(root, settings, true, hash);
  const changed = await openHostTools(root, settings, true, hash);
  try {
    const selected = {
      ...config,
      toolSetVersion: original.defaultVersion(capabilities),
      contextExtensions: {
        skills: [],
        mode: {
          ref: 'inspect@1',
          instructions: 'inspect only',
          allowedTools: [reader.definition.name],
        },
      },
    };
    const frozen = { ...selected, ...(await original.freeze(selected)) };
    expect(frozen.toolSnapshot?.definitions).toEqual([reader.definition]);
    expect(await changed.registry.snapshot(frozen)).toEqual(frozen.toolSnapshot);
    expect(changed.defaultVersion(capabilities)).not.toBe(selected.toolSetVersion);
    await expect(
      changed.registry.resolve(writer.definition.name, writer.definition.version),
    ).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
    const old = await changed.registry.snapshot({ ...config, toolSetVersion: '2' });
    expect(old.definitions.every((d) => d.source.kind === 'builtin')).toBe(true);
    expect(
      await changed.registry.specs({
        ...selected,
        toolSetVersion: changed.defaultVersion(capabilities),
        contextExtensions: { skills: [], mode: { ref: 'none@1', instructions: 'none', allowedTools: [] } },
      }),
    ).toEqual([]);
  } finally {
    await original.close();
    await changed.close();
  }
});

it('retains discovery status while admitting Runs with the tools that are available', async () => {
  vi.mocked(openMcpServer).mockClear();
  const untrusted = await openHostTools(root, settings, false, hash);
  try {
    expect(openMcpServer).not.toHaveBeenCalled();
    expect(untrusted.mcpServers[0]?.discovery).toBe('trust_required');
    const snapshot = untrusted.freeze({ ...config, toolSetVersion: untrusted.defaultVersion(capabilities) });
    expect(snapshot.pluginBindings.tools.map(({ name }) => name)).not.toContain(reader.definition.name);
  } finally {
    await untrusted.close();
  }
  vi.mocked(openMcpServer).mockRejectedValueOnce(new Error('private detail'));
  const missing = await openHostTools(root, settings, true, hash);
  try {
    expect(missing.mcpServers).toEqual([{ id: 'fixture', discovery: 'unavailable', toolCount: 0 }]);
    const snapshot = missing.freeze({ ...config, toolSetVersion: missing.defaultVersion(capabilities) });
    expect(snapshot.toolSnapshot?.definitions.some(({ source }) => source.kind === 'mcp')).toBe(false);
    expect(() => missing.freeze({ ...config, toolSetVersion: 'mcp-previous-version' })).toThrow(
      expect.objectContaining({ code: 'TOOL_CONFIG' }),
    );
    expect(missing.defaultVersion({ ...capabilities, tools: false })).toBe('1');
  } finally {
    await missing.close();
  }
});

it('round-trips versioned Modes, Skills and scoped stdio and HTTP servers through TOML', () => {
  const input = {
    version: 1,
    default_profile: 'fixture',
    profiles: {
      fixture: {
        provider_id: 'fixture',
        revision: '1',
        codec_version: 1,
        base_url: 'http://127.0.0.1:8080/v1',
        model_id: 'fixed',
        credential_ref: 'env:FIXTURE_KEY',
      },
    },
    mcp_servers: { ...settings.mcpServers, local: { transport: 'http', url: 'http://127.0.0.1:8080/mcp' } },
    modes: { 'inspect@1': { instructions: 'Inspect the file.', allowed_tools: ['read_file'] } },
    skills: { 'qa@1': { path: 'qa/SKILL.md', resources: ['ref.md'] } },
  };
  const catalog = parseProviderCatalog(input);
  expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  expect(() =>
    parseProviderCatalog({
      ...input,
      mcp_servers: {
        fixture: {
          ...settings.mcpServers.fixture,
          read_only_tools: ['unknown'],
        },
      },
    }),
  ).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
});
