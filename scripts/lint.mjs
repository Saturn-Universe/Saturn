import ts from 'typescript';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as prettier from 'prettier';
import { fileURLToPath } from 'node:url';
import { workspacePackageDirectories } from './workspace-packages.mjs';

const write = process.argv[2] === '--write';
const explicitRoot = process.argv[write ? 3 : 2];
const root = path.resolve(explicitRoot ?? '.');
let count = 0;
const files = new Set();
function scan(dir) {
  if (!fs.existsSync(dir)) return;
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(dir, file.name);
    if (file.isDirectory()) {
      if (
        ![
          '.tmp',
          'node_modules',
          'dist',
          'coverage',
          '.pnpm-store',
          '.vite',
          '.vite-temp',
          '.vitest',
          '.vitest-cache',
          '__pycache__',
        ].includes(file.name)
      )
        scan(name);
      continue;
    }
    if (!file.isFile()) continue;
    if (/\.json$/.test(name)) {
      files.add(name);
      continue;
    }
    if (!/\.(?:ts|tsx|mts|cts|mjs|cjs)$/.test(name)) continue;
    const text = fs.readFileSync(name, 'utf8');
    if (text.startsWith('// Generated')) continue;
    files.add(name);
    if (write) continue;
    assert.ok(!/^(<<<<<<<|=======|>>>>>>>)/m.test(text), `${name}: conflict marker`);
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    function visit(node) {
      assert.ok(!ts.isDebuggerStatement(node), `${name}: debugger statement`);
      if (ts.isVariableDeclarationList(node))
        assert.ok(node.flags & ts.NodeFlags.BlockScoped, `${name}: use const/let`);
      if (ts.isBinaryExpression(node))
        assert.ok(
          ![ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(
            node.operatorToken.kind,
          ),
          `${name}: use strict equality`,
        );
      if (ts.isCatchClause(node))
        assert.ok(
          node.block.statements.length ||
            /\/\//.test(node.block.getFullText(source)) ||
            /\/\*/.test(node.block.getFullText(source)),
          `${name}: unexplained empty catch`,
        );
      ts.forEachChild(node, visit);
    }
    visit(source);
    count++;
  }
}
for (const directory of [...workspacePackageDirectories(root), 'scripts', 'tests'])
  scan(path.join(root, directory));
if (!write)
  console.log(`Code lint passed (${count} files; TypeScript AST rules, separate from dependency boundaries)`);

if (!explicitRoot) {
  for (const entry of fs.globSync(
    ['*.{json,yaml,yml}', '.prettierrc.json', '.github/**/*.yml', 'vitest.config.ts'],
    { cwd: root, withFileTypes: true },
  )) {
    if (entry.isFile()) files.add(path.join(entry.parentPath, entry.name));
  }
}
const configuration = await prettier.resolveConfig(
  fileURLToPath(new URL('../.prettierrc.json', import.meta.url)),
);
const ignorePath = ['.gitignore', '.prettierignore'].map((file) => path.join(root, file));
let checked = 0;
for (const file of files) {
  const info = await prettier.getFileInfo(file, { ignorePath, resolveConfig: false });
  if (info.ignored) continue;
  const original = fs.readFileSync(file, 'utf8');
  const formatted = await prettier.format(original, { ...configuration, filepath: file });
  checked++;
  if (formatted === original) continue;
  if (write) {
    fs.writeFileSync(file, formatted);
    console.log(path.relative(root, file));
  } else {
    console.error(`${file}: run pnpm format`);
    process.exitCode = 1;
  }
}
if (!write && !process.exitCode) console.log(`Prettier check passed (${checked} files)`);
