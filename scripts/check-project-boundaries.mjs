import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { declaredDependencies, dependencyOrder, readWorkspacePackages } from './workspace-packages.mjs';

const root = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const allowed = {
  core: [],
  projections: ['core'],
  storage: ['core', 'projections'],
  model: ['core'],
  tools: ['core'],
  context: ['core'],
  runtime: ['core'],
  protocol: ['core'],
  'plugin-sdk': ['core'],
  cli: ['protocol', 'runtime-host', 'storage', 'web-gateway'],
  web: ['cli', 'web-gateway', 'protocol', 'storage', 'runtime-host'],
  'web-gateway': ['core', 'protocol'],
  'runtime-host': [
    'core',
    'projections',
    'storage',
    'model',
    'tools',
    'context',
    'runtime',
    'protocol',
    'plugin-sdk',
  ],
};
const packages = readWorkspacePackages(root);
const graph = new Map();
const workspaceScope = '@saturn-universe/';
const cordis = '@deepseek-ai/cordis';

function moduleSpecifierNode(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  )
    return node.arguments[0];
}

function checkSourceCycles(localImports) {
  const compilerOptions = { moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const sourceGraph = new Map();
  for (const [file, specifiers] of localImports) {
    const targets = new Set();
    for (const specifier of specifiers) {
      const result = ts.resolveModuleName(specifier, file, compilerOptions, ts.sys).resolvedModule;
      if (!result) continue;
      const target = path.resolve(result.resolvedFileName);
      if (localImports.has(target)) targets.add(path.relative(root, target));
    }
    sourceGraph.set(path.relative(root, file), targets);
  }
  dependencyOrder(sourceGraph);
}

for (const [name, pkg] of packages) {
  assert.ok(Object.hasOwn(allowed, pkg.name), `unknown package ${pkg.name}`);
  const dependencies = declaredDependencies(pkg.manifest);
  const edges = [];
  if (pkg.name !== 'runtime-host' && pkg.name !== 'plugin-sdk')
    assert.ok(!(cordis in dependencies), `${name}: Cordis belongs only in the Host and plugin SDK`);
  if (pkg.name === 'plugin-sdk' && cordis in dependencies)
    assert.ok(
      pkg.manifest.peerDependencies?.[cordis] &&
        pkg.manifest.peerDependenciesMeta?.[cordis]?.optional === true &&
        ![pkg.manifest.dependencies, pkg.manifest.optionalDependencies].some(
          (deps) => deps && cordis in deps,
        ),
      `${name}: Cordis must be an optional peer`,
    );
  if (pkg.name !== 'model')
    assert.ok(
      !Object.keys(dependencies).some(
        (name) => name === 'ai' || name === 'openai' || name.startsWith('@ai-sdk/'),
      ),
      `${name}: model vendor SDK belongs only in model`,
    );
  for (const dependency of Object.keys(dependencies)) {
    if (!dependency.startsWith(workspaceScope)) continue;
    assert.ok(packages.has(dependency), `${name}: unknown workspace dependency ${dependency}`);
    assert.ok(
      allowed[pkg.name].includes(dependency.slice(workspaceScope.length)),
      `${name}: forbidden dependency ${dependency}`,
    );
    edges.push(dependency);
  }
  graph.set(name, edges);
  const localImports = new Map();
  const visitFiles = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visitFiles(file);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
        const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        const testFile = file.endsWith('.test.ts');
        const relativeImports = testFile ? undefined : [];
        if (relativeImports) localImports.set(file, relativeImports);
        const visit = (node) => {
          const literal = moduleSpecifierNode(node);
          if (literal && ts.isStringLiteralLike(literal)) {
            const specifier = literal.text;
            if (specifier === cordis || specifier.startsWith(`${cordis}/`))
              assert.ok(
                pkg.name === 'runtime-host' || pkg.name === 'plugin-sdk',
                `${file}: forbidden Cordis import ${specifier}`,
              );
            if (specifier.startsWith('.')) {
              const target = path.resolve(path.dirname(file), specifier);
              assert.ok(
                target === pkg.dir || target.startsWith(pkg.dir + path.sep),
                `${file}: cross-package relative import ${specifier}`,
              );
              relativeImports?.push(specifier);
            } else if (specifier.startsWith(workspaceScope)) {
              const [scope, name, ...segments] = specifier.split('/');
              const dependency = scope + '/' + name;
              const imported = packages.get(dependency);
              const subpath = './' + segments.join('/');
              assert.ok(
                imported &&
                  (!segments.length ||
                    (Object.hasOwn(imported.manifest.exports ?? {}, subpath) &&
                      imported.manifest.exports[subpath] !== null)),
                `${file}: private or unknown package import ${specifier}`,
              );
              assert.ok(
                edges.includes(dependency),
                `${file}: undeclared or forbidden dependency ${specifier}`,
              );
            } else if (['core', 'projections', 'runtime', 'context'].includes(pkg.name) && !testFile) {
              assert.fail(`${file}: ${pkg.name} cannot import external module ${specifier}`);
            } else if (!specifier.startsWith('node:') && !testFile) {
              const dependency = specifier.startsWith('@')
                ? specifier.split('/').slice(0, 2).join('/')
                : specifier.split('/')[0];
              assert.ok(dependency in dependencies, `${file}: undeclared dependency ${dependency}`);
            }
          }
          if (['core', 'projections'].includes(pkg.name) && !testFile) {
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
              assert.ok(
                !['Date.now', 'Math.random', 'crypto.randomUUID'].includes(node.expression.getText(source)),
                `${file}: nondeterministic replay source`,
              );
            }
            if (ts.isNewExpression(node) && node.expression.getText(source) === 'Date')
              assert.ok(node.arguments?.length, `${file}: replay cannot read the clock`);
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
    }
  };
  visitFiles(path.join(pkg.dir, 'src'));
  checkSourceCycles(localImports);
}
dependencyOrder(graph);
console.log(`project boundaries passed (${packages.size} packages)`);
