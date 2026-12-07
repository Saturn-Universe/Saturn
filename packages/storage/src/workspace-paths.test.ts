import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { workspaceDataDir } from './workspace-paths.js';

it('isolates workspaces, reopens a legacy history and detects competing histories', () => {
  const base = mkdtempSync(path.resolve('.tmp/data-location-'));
  const env = { SATURN_HOME: path.join(base, 'home') };
  const root = path.join(base, 'workspace');
  const other = path.join(base, 'other');
  mkdirSync(root);
  mkdirSync(other);
  const current = workspaceDataDir(root, env);
  expect(path.dirname(current)).toBe(path.join(env.SATURN_HOME, 'workspaces'));
  expect(workspaceDataDir(other, env)).not.toBe(current);
  const legacy = path.join(root, '.saturn');
  mkdirSync(legacy);
  writeFileSync(path.join(legacy, 'config.toml'), '');
  expect(workspaceDataDir(root, env)).toBe(current);
  writeFileSync(path.join(legacy, 'runtime.sqlite'), '');
  expect(workspaceDataDir(root, env)).toBe(legacy);
  mkdirSync(current, { recursive: true });
  writeFileSync(path.join(current, 'runtime.sqlite'), '');
  expect(() => workspaceDataDir(root, env)).toThrow('Conflicting');
});
