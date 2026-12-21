import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, expect, vi } from 'vitest';
import { TaskStore } from './task-store.js';

vi.mock('./ipc.js', () => ({
  exchangeHostCommand: async (_: string, command: { type: string; sessionId: string }) => {
    const activeMode = {
      ref: 'ctf@1',
      displayName: 'Test',
      description: 'Test',
      webWorkspace: { version: 1, views: [{ id: 'events', label: 'Events', component: 'competitions' }] },
    };
    return {
      ok: true,
      result:
        command.type === 'host.status'
          ? {
              epoch: 1,
              cursor: '0',
              activeMode,
              modeTuning: { 'ctf@1': [{ group: 'compaction', key: 'thresholdRatio', value: 0.78 }] },
              availableModes: [activeMode, { ...activeMode, ref: 'ctf@2' }],
              profiles: [
                { name: 'secondary/b', ready: true, reasoningEfforts: ['medium'] },
                { name: 'local/m', ready: true, reasoningEfforts: ['low', 'medium', 'high'] },
              ],
            }
          : {
              id: command.sessionId,
              workspaceId: 'w',
              modeRef: command.sessionId === 'other' ? 'default@1' : 'ctf@1',
            },
    };
  },
}));

it('restores scoped task options, prevents competing writes and checks every new session', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'saturn-task-test-'));
  const file = path.join(folder, 'tasks.sqlite');
  let db = await TaskStore.open(file);
  try {
    const signal = new AbortController().signal;
    const authorized = () => ({ viewer: false, owns: () => true });
    const request = (
      body: Record<string, unknown>,
      identity = 'local',
      workspace = 'folder',
      mode = 'ctf@1',
    ) => db.request(workspace, identity, mode, body, signal, authorized);
    const task = {
      id: 'notes',
      name: 'Notes',
      kind: 'other',
      deadline: '2028-02-29T23:59',
      sessions: ['s1'],
      profile: 'local/m',
      effort: 'high',
      workerProfile: 'secondary/b',
      workerEffort: 'medium',
      maxTurns: 10,
      tuning: { thresholdRatio: 0.7 },
      disabledSkills: ['example'],
      disabledMcpServers: ['local'],
      maxParallelTools: 3,
      maxToolCalls: 10,
      teamMaxConcurrency: 2,
      maxTotalTokens: 1024,
    };
    await expect(request({ task: { ...task, workerEffort: 'high' } })).rejects.toThrow();
    await expect(request({ task: { ...task, workerProfile: 'missing/m' } })).rejects.toThrow();
    const attempts = await Promise.allSettled([request({ task }), request({ task })]);
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'TASK_CONFLICT' },
    });
    db.close();
    db = await TaskStore.open(file);
    const first = (await request({})).tasks![0]!;
    expect(first).toMatchObject(task);
    expect(first.revision).toBeTruthy();
    expect(await request({}, 'org:member')).toEqual({ tasks: [] });
    expect(await request({}, 'local', 'folder2')).toEqual({ tasks: [] });
    expect(await request({}, 'local', 'folder', 'ctf@2')).toEqual({ tasks: [] });
    const migrated = (await request({ task: { ...first, sessions: ['s1', 's2'] } })).task!;
    await expect(request({ task: first })).rejects.toMatchObject({ code: 'TASK_CONFLICT' });
    await expect(request({ task: { ...task, id: 'second' } })).rejects.toMatchObject({
      code: 'TASK_CONFLICT',
    });
    await expect(request({ task: { ...migrated, sessions: ['s1', 's2', 'other'] } })).rejects.toMatchObject({
      code: 'SESSION_FORBIDDEN',
    });
    for (const fields of [
      { effort: 'unknown' },
      { profile: 'missing' },
      { maxTurns: 10001 },
      { tuning: { thresholdRatio: 1.01 } },
      { tuning: { thresholdRatio: '0.75' } },
      { tuning: { undeclared: true } },
      { disabledSkills: [null] },
      { disabledMcpServers: [''] },
      { teamMaxConcurrency: 0 },
      { maxParallelTools: 65 },
      { deadline: '2026-02-30T10:00' },
      { deadline: '2026-12-31T24:00' },
      { sandbox: {} },
      { sessions: ['s', 's'] },
      { maxTotalTokens: 0 },
    ]) {
      await expect(request({ task: { ...migrated, ...fields } })).rejects.toMatchObject({ status: 400 });
    }
    const org = () => ({ viewer: false, owns: () => true, provider: (id: string) => id === 'approved' });
    const orgWrite = (fields: object) =>
      db.request(
        'folder',
        'org:alice',
        'ctf@1',
        {
          task: { id: 'plan', name: 'Plan', kind: 'competition', deadline: '', sessions: ['s1'], ...fields },
        },
        signal,
        org,
      );
    for (const patch of [
      { profile: 'denied' },
      { profile: 'approved', workerProfile: 'approved' },
      { effort: 'high' },
      { workerEffort: 'high' },
      { maxTurns: 3 },
      { teamMaxConcurrency: 2 },
      { disabledSkills: ['example'] },
      { disabledMcpServers: ['local'] },
    ])
      await expect(orgWrite(patch)).rejects.toMatchObject({ code: 'PROVIDER_FORBIDDEN' });
    await expect(orgWrite({ profile: 'approved', maxTotalTokens: 300 })).resolves.toMatchObject({
      task: { profile: 'approved' },
    });
    expect(
      await db.request('folder', 'org:alice', 'ctf@1', {}, signal, () => ({ ...org(), owns: () => false })),
    ).toEqual({ tasks: [] });
    expect((await request({})).tasks).toEqual([migrated]);
  } finally {
    db.close();
    await rm(folder, { recursive: true, force: true });
  }
});
