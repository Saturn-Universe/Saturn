import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { it, expect } from 'vitest';
import { userSkillsDir, inspectSkillDirectory } from '@saturn-universe/protocol';
import { webExtensions } from './web-extensions.js';
it('updates only the selected user configuration revision and leaves complex settings untouched', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'saturn-ext-'));
  const env = { SATURN_HOME: home, HOME: home, USERPROFILE: home };
  try {
    for (const kind of ['skills', 'mcp']) {
      const run = (data: Record<string, unknown>) => webExtensions({ kind, id: 'demo', ...data }, env);
      const fields = {
        description: 'Sample notes',
        instructions: 'First edition',
        url: 'https://example.com/demo',
        timeout: 5000,
      };
      await run({ ...fields, action: 'create' });
      await expect(run({ ...fields, action: 'create' })).rejects.toThrow();
      const current = async () =>
        ((await run({ action: 'list' })) as { items: { revision: string }[] }).items;
      const [entry] = await current();
      expect(JSON.stringify(entry)).not.toContain('First edition');
      expect(JSON.stringify(entry)).not.toContain('/demo');
      if (kind === 'skills') {
        const dir = path.join(userSkillsDir(env), 'demo');
        expect((await inspectSkillDirectory(dir)).name).toBe('demo');
        expect(await readFile(path.join(dir, 'SKILL.md'), 'utf8')).toContain('First edition');
      }
      await run({
        ...fields,
        action: 'update',
        revision: entry!.revision,
        timeout: 6000,
        instructions: 'Second edition',
      });
      await expect(run({ action: 'remove', revision: entry!.revision })).rejects.toThrow();
      await run({ action: 'remove', revision: (await current())[0]!.revision });
      expect(await current()).toEqual([]);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
