import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { readWorkspacePackages } from './workspace-packages.mjs';

const root = path.resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(semver.valid(version), version, 'Invalid release version');
if (process.env.GITHUB_REF_TYPE === 'tag')
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version, 'Tag must match the package version');
for (const [name, { manifest }] of readWorkspacePackages(root))
  assert.equal(manifest.version, version, name + ' has a different version');

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--dry-run'), 'Expected only --dry-run');
const channel = semver.prerelease(version) ? 'dev' : 'latest';
console.log('Publishing %s on npm channel %s', version, channel);
execSync(
  'pnpm -r publish --access public --no-git-checks --tag ' + channel + (args.length ? ' --dry-run' : ''),
  {
    cwd: root,
    stdio: 'inherit',
  },
);
