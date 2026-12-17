import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { workspacePackageDirectories } from './workspace-packages.mjs';

const root = process.cwd();
const baseConfig = 'tsconfig.base.json';
const { config, error } = ts.readConfigFile(baseConfig, ts.sys.readFile);
if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));

const memberPatterns = workspacePackageDirectories(root).flatMap((directory) => [
  `${directory}/**/*.ts`,
  `${directory}/src/**/*.tsx`,
]);
const temporary = path.join(root, '.tmp');
mkdirSync(temporary, { recursive: true });
const directory = mkdtempSync(path.join(temporary, 'typecheck-'));
const project = path.join(directory, 'tsconfig.json');
try {
  const include = [...(config.include ?? []), ...memberPatterns].map((pattern) => `../../${pattern}`);
  writeFileSync(
    project,
    JSON.stringify({ extends: `../../${baseConfig}`, compilerOptions: { jsx: 'react-jsx' }, include }),
    { flag: 'wx' },
  );
  const result = spawnSync(
    process.execPath,
    ['node_modules/typescript/bin/tsc', '-p', project, '--noEmit', ...process.argv.slice(2)],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
