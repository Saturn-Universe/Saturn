import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentId,
  AgentSessionId,
  AttemptId,
  JsonValue,
  RunId,
  SessionId,
  ToolContext,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspaceTools } from './index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(path.resolve('.tmp'), { recursive: true });
  const dir = await mkdtemp(path.resolve('.tmp', prefix));
  tempDirs.push(dir);
  return dir;
}

function workerContext(root: string, member: string, assigned?: string): ToolContext {
  return {
    workspaceId: 'ws-1' as WorkspaceId,
    sessionId: 'sess-1' as SessionId,
    runId: 'run-1' as RunId,
    agentId: `agent-${member}` as AgentId,
    agentSessionId: `sess-${member}` as AgentSessionId,
    turnId: `turn-${member}` as TurnId,
    attemptId: `att-${member}` as AttemptId,
    executionKey: `exec-${member}`,
    workingDirectory: root,
    signal: new AbortController().signal,
    logger: { info: () => {}, error: () => {} },
    fileSnapshots: new Map(),
    ...(assigned ? { workspaceWriteDirectory: assigned } : {}),
  };
}

// Long enough that a queued write would visibly wait behind it.
const HOLD_MS = 1500;
const holdCommand =
  process.platform === 'win32' ? `Start-Sleep -Milliseconds ${HOLD_MS}` : `sleep ${HOLD_MS / 1000}`;

describe('workspace write queue for Host workers with assigned subpaths', () => {
  async function setup() {
    const root = await makeTempDir('write-lock-');
    await mkdir(path.join(root, 'tasks', 'a'), { recursive: true });
    await mkdir(path.join(root, 'tasks', 'b'), { recursive: true });
    const tools = new Map(
      createWorkspaceTools(root, false, { phase2: true }).map((t) => [t.definition.name, t]),
    );
    const invoke = async (name: string, input: Record<string, JsonValue>, context: ToolContext) => {
      const tool = tools.get(name)!;
      const resources = await tool.handler.resolveResources!(input, root, context);
      return tool.handler.invoke(input, { ...context, resources });
    };
    const a = workerContext(root, 'a', path.join(root, 'tasks', 'a'));
    const b = workerContext(root, 'b', path.join(root, 'tasks', 'b'));
    return { root, invoke, a, b };
  }

  async function timedWriteWhileShellRuns(shellInput: Record<string, JsonValue>) {
    const { root, invoke, a, b } = await setup();
    const shell = invoke('shell', shellInput, a);
    await new Promise((resolve) => setTimeout(resolve, 300)); // let the shell take its queue slot
    const started = Date.now();
    const write = await invoke('write_file', { path: 'tasks/b/notes.md', content: 'from b\n' }, b);
    const waitedMs = Date.now() - started;
    expect(await shell).toMatchObject({ outcome: { status: 'success' } });
    expect(write).toMatchObject({ effect: 'applied', outcome: { status: 'success' } });
    expect(await readFile(path.join(root, 'tasks', 'b', 'notes.md'), 'utf8')).toBe('from b\n');
    return waitedMs;
  }

  it('does not make another worker wait when a worker shell omits cwd', async () => {
    const waitedMs = await timedWriteWhileShellRuns({ command: holdCommand, timeout_ms: 30_000 });
    expect(waitedMs).toBeLessThan(HOLD_MS - 500);
  });

  it('still queues behind a shell whose explicit cwd covers the other worker', async () => {
    const waitedMs = await timedWriteWhileShellRuns({ command: holdCommand, cwd: '.', timeout_ms: 30_000 });
    expect(waitedMs).toBeGreaterThanOrEqual(HOLD_MS - 500);
  });

  it("keeps a worker's own writes queued behind its cwd-less shell", async () => {
    const { invoke, a } = await setup();
    const shell = invoke('shell', { command: holdCommand, timeout_ms: 30_000 }, a);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await invoke('write_file', { path: 'tasks/a/notes.md', content: 'from a\n' }, a);
    expect(Date.now() - started).toBeGreaterThanOrEqual(HOLD_MS - 500);
    await shell;
  });
});
