import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { vi } from 'vitest';
import type { CommandId, HostCommand, RunId, RunState, SessionId, WorkspaceId } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { composeRuntime } from '../../apps/runtime-host/src/composition.js';
import * as envProbe from '../../apps/runtime-host/src/env-probe.js';
import { formatProviderCatalog, parseProviderCatalog } from '../../apps/runtime-host/src/provider-catalog.js';
import type { modelFixture } from './responses-fixtures.js';

export type ComposedHost = Awaited<ReturnType<typeof composeRuntime>>;
export type SqliteStore = Awaited<ReturnType<typeof openSqliteStore>>;
export type ModelFixture = Awaited<ReturnType<typeof modelFixture>>;

export function stubHostEnvProbe(root: string): void {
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
}

export async function writeFixtureCatalog(
  filePath: string,
  fixture: ModelFixture,
  options?: {
    credentialEnv?: string;
    workspaceTools?: boolean;
    streaming?: boolean;
    extraCatalog?: Record<string, unknown>;
    extraProfile?: Record<string, unknown>;
    capabilityOverrides?: Record<string, unknown>;
  },
): Promise<void> {
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'fixture',
    workspace_tools: options?.workspaceTools ?? true,
    ...(options?.extraCatalog ?? {}),
    profiles: {
      fixture: {
        provider_id: 'fixture',
        revision: '1',
        codec_version: 1,
        base_url: fixture.baseURL,
        model_id: 'fixed',
        credential_ref: `env:${options?.credentialEnv ?? 'SATURN_TEST_KEY'}`,
        ...(options?.extraProfile ?? {}),
        capabilities: {
          ...fixture.profile.models.fixed,
          streaming: options?.streaming ?? false,
          ...(options?.capabilityOverrides ?? {}),
        },
      },
    },
  });
  await writeFile(filePath, formatProviderCatalog(catalog), 'utf8');
}

export function sendHostCmd(host: ComposedHost, command: HostCommand): Promise<unknown> {
  return host.handle({
    protocolVersion: 1,
    requestId: randomUUID(),
    commandId: randomUUID() as CommandId,
    command,
  });
}

export async function waitForRunTerminal(
  store: SqliteStore,
  runId: RunId,
  timeoutMs = 5000,
): Promise<RunState> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await store.stateReader.run(runId);
    if (['completed', 'failed', 'cancelled'].includes(state.status)) return state;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return store.stateReader.run(runId);
}

export async function createWorkspaceSessionAndSubmit(
  host: ComposedHost,
  root: string,
  options: {
    title: string;
    prompt: string;
    profile?: string;
    extraInput?: Record<string, unknown>;
  },
): Promise<{ workspaceId: WorkspaceId; sessionId: SessionId; runId: RunId }> {
  const { workspaceId } = (await sendHostCmd(host, {
    type: 'workspace.create',
    rootUri: pathToFileURL(root).href,
  })) as { workspaceId: WorkspaceId };
  const { sessionId } = (await sendHostCmd(host, {
    type: 'session.create',
    workspaceId,
    title: options.title,
  })) as { sessionId: SessionId };
  const { runId } = (await sendHostCmd(host, {
    type: 'run.submit',
    input: {
      workspaceId,
      sessionId,
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.extraInput ?? {}),
      content: [{ type: 'text', text: options.prompt }],
    },
  })) as { runId: RunId };
  return { workspaceId, sessionId, runId };
}
