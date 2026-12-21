import { mkdir, realpath, writeFile, mkdtemp, rm, readFile } from 'node:fs/promises';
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

it('checks a package before installation and keeps adjacent files out of the wiki', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'saturn-local-ui-'));
  const env = { SATURN_HOME: home, HOME: home, USERPROFILE: home };
  try {
    const entry = (name: string, text: string) => ({ name, data: Buffer.from(text).toString('base64') });
    const files = [
      entry('SKILL.md', '---\nname: notes-kit\ndescription: Demo\n---\nRead notes.'),
      entry('docs/sample.md', 'demo'),
    ];
    const install = (action: string) => webExtensions({ kind: 'skills', action, files }, env);
    await expect(install('inspect')).resolves.toMatchObject({ name: 'notes-kit', exists: false });
    await expect(install('install')).resolves.toMatchObject({ count: 2 });
    await expect(install('install')).rejects.toThrow();
    files.push(entry('../bad.md', 'refuse'));
    await expect(install('inspect')).rejects.toThrow();
    const wiki = { kind: 'wiki', modeRef: 'ctf@1', workspaceRoot: home };
    await expect(webExtensions(wiki, env)).resolves.toMatchObject({ pages: [] });
    const dir = path.join(home, 'modes', 'demo');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'mode.toml'),
      '[modes."ctf@1".plugins."knowledge-wiki".config]\nwikiRoot="central"',
    );
    const pages = path.join(home, 'central', 'wiki');
    await mkdir(pages, { recursive: true });
    await writeFile(path.join(pages, 'index.md'), 'Welcome');
    await expect(webExtensions({ ...wiki, page: 'index.md' }, env)).resolves.toEqual({ text: 'Welcome' });
    await expect(webExtensions({ ...wiki, page: '../other.md' }, env)).rejects.toThrow();
    await mkdir(path.join(home, 'knowledge'));
    await mkdir(path.join(home, 'shared', 'wiki'), { recursive: true });
    await writeFile(path.join(home, 'shared', 'wiki', 'article.md'), 'Shared');
    await writeFile(
      path.join(home, 'knowledge', 'libraries.json'),
      JSON.stringify({
        version: 1,
        libraries: { shared: await realpath(path.join(home, 'shared')) },
        selections: {},
      }),
    );
    await writeFile(path.join(home, 'config.toml'), '[modes."ctf@1".web.settings]\nwiki_library="shared"');
    await expect(webExtensions(wiki, env)).resolves.toMatchObject({
      library: 'shared',
      pages: ['article.md'],
    });
    await expect(webExtensions({ ...wiki, modeRef: 'default@1' }, env)).resolves.toMatchObject({ pages: [] });
    await expect(webExtensions({ ...wiki, page: 'index.md' }, env)).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
