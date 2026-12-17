import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { readWorkspacePackages } from './workspace-packages.mjs';

const root = path.resolve(import.meta.dirname, '..');
const { version, engines } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(semver.valid(version), version, 'Invalid release version');
if (process.env.GITHUB_REF_TYPE === 'tag')
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version, 'Tag must match the package version');
const packages = readWorkspacePackages(root);
const web = packages.get('@saturn-universe/web').manifest;
assert.equal(semver.valid(web.version), web.version);
assert.equal(web.saturnRuntimeVersion, version);
assert.equal(packages.get('@saturn-universe/cli').manifest.saturnWebVersion, web.version);
assert.equal(Boolean(semver.prerelease(web.version)), Boolean(semver.prerelease(version)));
for (const [name, { manifest }] of packages)
  assert.equal(manifest.version, manifest === web ? web.version : version, name + ' has a different version');
assert.equal(
  packages.get('@saturn-universe/cli')?.manifest.engines?.node,
  engines.node,
  'Published CLI must declare the same Node.js requirement as the workspace',
);

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--dry-run'), 'Expected only --dry-run');
const promoted = packages.get('@saturn-universe/cli').manifest.saturnLatestPrereleases ?? [];
const channel = semver.prerelease(version) && !promoted.includes(version) ? 'dev' : 'latest';
console.log('Publishing %s on npm channel %s', version, channel);
execSync(
  'pnpm -r publish --access public --no-git-checks --tag ' + channel + (args.length ? ' --dry-run' : ''),
  {
    cwd: root,
    stdio: 'inherit',
  },
);
