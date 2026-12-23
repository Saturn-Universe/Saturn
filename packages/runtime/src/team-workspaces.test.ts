import { expect, it, vi } from 'vitest';
import { validateTeamConfig, validateTeamWorkspaces } from '@saturn-universe/core';
import type { AgentSessionId, RunConfig, RunScope } from '@saturn-universe/core';
import { spawnTeam } from './team-admission.js';

const requiresWorkspace = (mode: string) => (mode === 'box@1' ? true : mode === 'host@1' ? false : undefined);
it('uses inherited Mode and path even for reverse-ordered dispatches', () => {
  const team = {
    members: [
      { id: 'child', parent: 'parent', task: 'child' },
      { id: 'parent', parent: 'main', task: 'parent', modeRef: 'box@1', workSubpath: 'task' },
      { id: 'host', parent: 'main', task: 'host', modeRef: 'host@1' },
    ],
  };
  validateTeamConfig(team, { maxDepth: 2 });
  expect(() => validateTeamWorkspaces(team, 'box@1', requiresWorkspace)).not.toThrow();
});
it('rejects a cross-Mode batch before allocating any worker, including valid siblings', async () => {
  const id = vi.fn();
  const freezeWorkerConfig = vi.fn();
  const append = vi.fn();
  const deps = {
    id,
    requiresWorkspace,
    freezeWorkerConfig,
    journal: { receipt: async () => undefined, append },
    state: {},
  } as unknown as Parameters<typeof spawnTeam>[0];
  const result = await spawnTeam(
    deps,
    {} as RunScope,
    'dispatch',
    { modeRef: 'host@1', teamMaxDepth: 2 } as RunConfig,
    'main' as AgentSessionId,
    'work',
    {
      members: [
        { id: 'first', parent: 'main', task: 'one' },
        { id: 'second', parent: 'first', task: 'two', modeRef: 'box@1' },
      ],
    },
  );
  expect(result).toMatchObject({ status: 'rejected', message: expect.stringContaining('second') });
  expect(id).not.toHaveBeenCalled();
  expect(freezeWorkerConfig).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
});
