import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { compactSqliteHistory, openSqliteStore, workspaceDataDir } from '@saturn-universe/storage';

// Share an empty, workspace-neutral archive across the Host scenarios in this suite.
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(path.resolve('.tmp/packed-template-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const store = await openSqliteStore({ filename, instanceId: 'packed-fixture' });
  await store.close();
  await compactSqliteHistory(filename);
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

export async function seedPackedHistory(root: string, env: NodeJS.ProcessEnv) {
  const data = workspaceDataDir(root, env);
  await mkdir(data, { recursive: true });
  await copyFile(path.join(directory, 'runtime.sqlite'), path.join(data, 'runtime.sqlite'));
}
