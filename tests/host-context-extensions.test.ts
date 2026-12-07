import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { argumentsFor } from '../apps/cli/src/commands.js';
import {
  freezeContextExtensions,
  skillDefinitionsSchema,
} from '../apps/runtime-host/src/context-extensions.js';
import { resolveActiveMode } from '../apps/runtime-host/src/modes.js';
import { parseProviderToml } from '../apps/runtime-host/src/provider-catalog.js';
import { decodeCommand } from '../packages/protocol/src/index.js';

const catalog = parseProviderToml(`
version = 1
profiles = {}

[modes."review@2"]
instructions = "Review carefully."
allowed_tools = []
`);
const { activeMode: reviewMode } = resolveActiveMode(catalog, 'review');
const { activeMode: defaultMode } = resolveActiveMode(undefined, 'm4-c');
const skills = skillDefinitionsSchema.parse({
  'qa@1': { path: 'skills/qa/SKILL.md', resources: ['refs/table.md'] },
  'unselected@1': { path: 'missing/SKILL.md' },
});

it('freezes only selected versioned definitions, with relative references resolved from SKILL.md', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m6-skills-'));
  const directory = path.join(root, 'skills/qa');
  await mkdir(path.join(directory, 'refs'), { recursive: true });
  const filename = path.join(directory, 'SKILL.md');
  const table = path.join(directory, 'refs/table.md');
  await writeFile(filename, '---\r\nname: qa\r\ndescription: Review labels\r\n---\r\nInspect labels.\r\n');
  await writeFile(table, 'Table A');
  const { contextExtensions: frozen } = await freezeContextExtensions(root, reviewMode, skills, ['qa@1']);
  expect(frozen).toEqual({
    mode: { ref: 'review@2', instructions: 'Review carefully.', allowedTools: [] },
    skills: [
      {
        ref: 'qa@1',
        instructions: 'Inspect labels.',
        resources: [{ path: 'refs/table.md', text: 'Table A' }],
      },
    ],
  });
  await writeFile(table, 'Table B');
  const { contextExtensions: next } = await freezeContextExtensions(root, defaultMode, skills, ['qa@1']);
  expect(next?.mode).toBeUndefined();
  expect(next?.skills[0]?.resources[0]?.text).toBe('Table B');
  expect(frozen?.skills[0]?.resources[0]?.text).toBe('Table A');
  expect(await freezeContextExtensions(root, defaultMode, skills)).toEqual({});
  await expect(freezeContextExtensions(root, defaultMode, skills, ['qa@1', 'qa@1'])).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
  });
  expect(() => resolveActiveMode(catalog, 'review@3')).toThrow(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
});

it('binds the Mode edit strategy and role allowlist to the saved tool context', async () => {
  const patchCatalog = parseProviderToml(`
version = 1
profiles = {}

[modes."patch@1".tools]
edit_strategy = "patch"

[modes."patch@1".tools.roles.worker]
allowed_tools = ["read_file", "glob", "grep"]
`);
  const { activeMode } = resolveActiveMode(patchCatalog, 'patch');
  expect(await freezeContextExtensions(path.resolve('.'), activeMode, undefined)).toEqual({
    contextExtensions: {
      mode: {
        ref: 'patch@1',
        instructions: '',
        editStrategy: 'patch',
        toolRoles: { worker: { allowedTools: ['read_file', 'glob', 'grep'] } },
      },
      skills: [],
    },
  });
});

it('rejects out-of-scope, malformed or oversized inputs before a skill becomes active', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m6-skill-boundary-'));
  const directory = path.join(root, 'skill');
  await mkdir(directory);
  await writeFile(path.join(directory, 'SKILL.md'), 'Consult the selected reference.');
  await writeFile(path.join(root, 'outside.md'), 'Outside this Skill.');
  await writeFile(path.join(directory, 'large'), 'x'.repeat(64 * 1024 + 1));
  await writeFile(path.join(directory, 'invalid-text'), Uint8Array.from([0xff]));
  for (const resource of ['../outside.md', 'large', 'invalid-text']) {
    await expect(
      freezeContextExtensions(
        root,
        defaultMode,
        { 'qa@1': { path: 'skill/SKILL.md', resources: [resource] } },
        ['qa@1'],
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  }
});

it('transports versioned selectors separately from Host-owned snapshots', () => {
  const parsed = argumentsFor([
    'submit',
    '--text',
    'Review.',
    '--mode',
    'review@2',
    '--skill',
    'qa@1',
    '--skill',
    'docs@3',
  ]);
  expect(parsed.skillRefs).toEqual(['qa@1', 'docs@3']);
  expect(parsed.values.mode).toBe('review@2');
  for (const name of ['submit', 'exec']) {
    expect(argumentsFor([name, '--text', 'Review.', '--mode', 'default']).values.mode).toBe('default');
    expect(() => argumentsFor([name, '--text', 'Review.', '--mode', 'bad/mode'])).toThrow();
    expect(() => argumentsFor([name, '--text', 'Review.', '--skill', 'unversioned'])).toThrow();
  }
  const input = { workspaceId: 'ws', sessionId: 'session', content: [{ type: 'text', text: 'Review.' }] };
  const decode = (extra: object) =>
    decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        commandId: 'command',
        requestId: 'request',
        command: { type: 'run.submit', input: { ...input, ...extra } },
      }),
    );
  expect(decode({ config: { modeRef: 'review@2' }, skillRefs: ['qa@1'] }).command).toMatchObject({
    input: { skillRefs: ['qa@1'] },
  });
  for (const key of ['contextExtensions', 'toolSnapshot'])
    expect(() => decode({ config: { [key]: {} } })).toThrow();
});
