import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import semver from 'semver';
import { workspacePackageDirectories } from './workspace-packages.mjs';

const [, , version, webVersion, ...extra] = process.argv;
if (
  !version ||
  semver.valid(version) !== version ||
  !webVersion ||
  semver.valid(webVersion) !== webVersion ||
  Boolean(semver.prerelease(version)) !== Boolean(semver.prerelease(webVersion)) ||
  extra.length
) {
  console.error('Usage: pnpm version:bump <version> <web-version> (both stable or both prerelease)');
  process.exit(2);
}

const root = path.resolve(import.meta.dirname, '..');
const manifests = [
  'package.json',
  ...workspacePackageDirectories(root).map((directory) => path.join(directory, 'package.json')),
];

const updates = manifests.map((file) => {
  const filename = path.join(root, file);
  const manifest = JSON.parse(readFileSync(filename, 'utf8'));
  manifest.version = version;
  if (manifest.name === '@saturn-universe/cli') manifest.saturnWebVersion = webVersion;
  if (manifest.name === '@saturn-universe/web') {
    manifest.version = webVersion;
    manifest.saturnRuntimeVersion = version;
  }
  return { filename, content: JSON.stringify(manifest, null, 2) + '\n' };
});
for (const [file, fields] of [
  ['packages/plugin-sdk/src/index.ts', [/^(export const SATURN_PLUGIN_SDK_VERSION = )'[^']+'(;)$/gm]],
]) {
  const filename = path.join(root, file);
  let content = readFileSync(filename, 'utf8');
  for (const field of fields) {
    assert.equal([...content.matchAll(field)].length, 1, `Expected one version field in ${file}`);
    content = content.replace(field, (_, prefix, suffix) => `${prefix}'${version}'${suffix}`);
  }
  updates.push({ filename, content });
}

for (const { filename, content } of updates) writeFileSync(filename, content);
console.log(
  `Updated ${manifests.length} package manifests and version constants to ${version} (Web ${webVersion})`,
);
