import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const protocolFile = path.resolve(root, 'packages/protocol/src/index.ts');
const resultFile = path.resolve(root, 'packages/protocol/src/host-results.ts');
const coreFile = path.resolve(root, 'packages/core/src/contracts.ts');
const config = ts.readConfigFile(path.resolve(root, 'tsconfig.base.json'), ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
expect(config.error).toBeUndefined();
expect(parsed.errors).toEqual([]);
expect(ts.version).toBe(JSON.parse(readFileSync('package.json', 'utf8')).devDependencies.typescript);

const options: ts.CompilerOptions = {
  ...parsed.options,
  paths: { '@saturn-universe/core': [path.resolve(root, 'packages/core/src/index.ts')] },
};
const originalHost = ts.createCompilerHost(options);
const sources = new Map<string, ts.SourceFile>();
let previousProgram: ts.Program | undefined;

type Mutation = { file: string; from: string; to: string };

function uniqueTokenMatch(text: string, target: string) {
  const tokenize = (value: string) => {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, value);
    const tokens: { text: string; start: number; end: number }[] = [];
    while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken)
      tokens.push({ text: scanner.getTokenText(), start: scanner.getTokenPos(), end: scanner.getTextPos() });
    return tokens;
  };
  const source = ts.createSourceFile('mutation.ts', text, ts.ScriptTarget.Latest, true);
  const tokens: { text: string; start: number; end: number }[] = [];
  const visit = (node: ts.Node): void => {
    const children = node.getChildren(source);
    if (children.length) {
      children.forEach(visit);
      return;
    }
    const start = node.getStart(source);
    if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.end > start)
      tokens.push({ text: text.slice(start, node.end), start, end: node.end });
  };
  visit(source);
  const pattern = tokenize(target);
  const matches = tokens.flatMap((token, index) =>
    pattern.every((part, offset) => tokens[index + offset]?.text === part.text)
      ? [{ start: token.start, end: tokens[index + pattern.length - 1]!.end }]
      : [],
  );
  expect(matches, `unique mutation target: ${target}`).toHaveLength(1);
  return matches[0]!;
}

function compile(mutations: readonly Mutation[] = []) {
  const overrides = new Map<string, string>();
  for (const { file, from, to } of mutations) {
    const text = overrides.get(file) ?? readFileSync(file, 'utf8');
    const match = uniqueTokenMatch(text, from);
    overrides.set(file, text.slice(0, match.start) + to + text.slice(match.end));
  }
  const host: ts.CompilerHost = {
    ...originalHost,
    getSourceFile(fileName, languageVersion, onError) {
      const file = path.resolve(fileName);
      const override = overrides.get(file);
      if (override !== undefined) return ts.createSourceFile(fileName, override, languageVersion, true);
      const cached = sources.get(file);
      if (cached) return cached;
      const source = originalHost.getSourceFile(fileName, languageVersion, onError);
      if (source) sources.set(file, source);
      return source;
    },
  };
  const program = ts.createProgram({
    rootNames: [protocolFile],
    options,
    host,
    ...(previousProgram ? { oldProgram: previousProgram } : {}),
  });
  for (const [file, text] of overrides) expect(program.getSourceFile(file)?.text).toBe(text);
  previousProgram = program;
  return ts.getPreEmitDiagnostics(program);
}

function rejectsDrift(name: string, ...mutations: Mutation[]) {
  const diagnostics = compile(mutations);
  const messages = ts.formatDiagnostics(diagnostics, originalHost);
  expect(diagnostics.length, `${name}: expected a contract diagnostic\n${messages}`).toBeGreaterThan(0);
  for (const diagnostic of diagnostics) {
    expect(diagnostic.code, `${name}: ${messages}`).toBe(2344);
    expect(path.resolve(diagnostic.file!.fileName)).toBe(protocolFile);
    const source = diagnostic.file!;
    expect(diagnostic.start).toBeGreaterThan(source.text.indexOf('export type ProtocolSchemaMatchesCore'));
    expect(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')).toBe(
      "Type 'false' does not satisfy the constraint 'true'.",
    );
  }
  console.info(`${name}: ${diagnostics.length} contract diagnostic(s)`);
}

describe('real protocol contract compilation', { timeout: 30_000 }, () => {
  it('compiles the unchanged protocol with the pinned project compiler', () => {
    expect(ts.formatDiagnostics(compile(), originalHost)).toBe('');
    console.info(`unchanged protocol: 0 diagnostics (TypeScript ${ts.version})`);
  });

  it('detects a required Core request field as a negative control', () => {
    rejectsDrift('Core required request field', {
      file: coreFile,
      from: 'export interface ProtocolRequest {',
      to: 'export interface ProtocolRequest {\n  readonly drift: string;',
    });
  });

  it('detects optional keys added or removed on either side', () => {
    rejectsDrift('Core optional request field', {
      file: coreFile,
      from: 'export interface ProtocolRequest {',
      to: 'export interface ProtocolRequest {\n  readonly drift?: string;',
    });
    rejectsDrift('Schema optional request field', {
      file: protocolFile,
      from: 'const requestSchema = z.strictObject({',
      to: 'const requestSchema = z.strictObject({ drift: z.string().optional(),',
    });
    rejectsDrift('Core removed optional field', {
      file: coreFile,
      from: '  readonly workingDirectoryUri?: string;\n',
      to: '',
    });
    rejectsDrift('Schema removed optional field', {
      file: protocolFile,
      from: ',\n            workingDirectoryUri: z.string().optional()',
      to: '',
    });
  });

  it('detects required and optional field changes in both directions', () => {
    rejectsDrift('Core required to optional', {
      file: coreFile,
      from: 'export interface ProtocolRequest {\n  readonly protocolVersion: 1;',
      to: 'export interface ProtocolRequest {\n  readonly protocolVersion?: 1;',
    });
    rejectsDrift('Schema optional to required', {
      file: protocolFile,
      from: 'workingDirectoryUri: z.string().optional()',
      to: 'workingDirectoryUri: z.string()',
    });
  });

  it('detects nested object keys and array element keys and types', () => {
    rejectsDrift('Core nested optional field', {
      file: coreFile,
      from: 'export interface SubmitTask {',
      to: 'export interface SubmitTask {\n  readonly drift?: string;',
    });
    rejectsDrift('Schema nested optional field', {
      file: protocolFile,
      from: 'input: z.strictObject({',
      to: 'input: z.strictObject({ drift: z.string().optional(),',
    });
    rejectsDrift('Core array element optional field', {
      file: coreFile,
      from: "{ readonly type: 'text'; readonly text: string }",
      to: "{ readonly type: 'text'; readonly text: string; readonly drift?: string }",
    });
    rejectsDrift('Schema array element field type', {
      file: protocolFile,
      from: "type: z.literal('text'), text: z.string()",
      to: "type: z.literal('text'), text: z.number()",
    });
  });

  it('detects added, removed and renamed command discriminators', () => {
    const coreBranch = {
      file: coreFile,
      from: 'export type HostCommand =',
      to: "export type HostCommand =\n  | { readonly type: 'contract.fixture' }",
    };
    const schemaBranch = {
      file: protocolFile,
      from: "const commandSchema = z.discriminatedUnion('type', [",
      to: "const commandSchema = z.discriminatedUnion('type', [\n  z.strictObject({ type: z.literal('contract.fixture') }),",
    };
    const resultDeclaration = {
      file: resultFile,
      from: 'export interface HostCommandResults {',
      to: "export interface HostCommandResults {\n  readonly 'contract.fixture': null;",
    };
    const resultValidation = {
      file: resultFile,
      from: "switch (command.type) {\n    case 'host.status':",
      to: "switch (command.type) {\n    case 'contract.fixture':\n      return result === null;\n    case 'host.status':",
    };
    const request = [coreBranch, schemaBranch];
    const response = [resultDeclaration, resultValidation];
    expect(ts.formatDiagnostics(compile([...request, ...response]), originalHost)).toBe('');
    for (const [mutation, code] of [
      [resultDeclaration, 2366],
      [resultValidation, 2344],
    ] as const) {
      const diagnostics = compile([...request, mutation]);
      expect(
        diagnostics.map(({ file, code }) => [file && path.resolve(file.fileName), code]),
        ts.formatDiagnostics(diagnostics, originalHost),
      ).toEqual([[resultFile, code]]);
    }
    rejectsDrift('Command branch only in Core', coreBranch, ...response);
    rejectsDrift('Command branch only in schema', schemaBranch);
    rejectsDrift('Schema renamed discriminator', {
      file: protocolFile,
      from: "type: z.literal('host.status')",
      to: "type: z.literal('host.health')",
    });
  });

  it('detects optional drift in success and failure reply branches', () => {
    rejectsDrift('Core reply success optional field', {
      file: coreFile,
      from: 'readonly ok: true; readonly result: JsonValue }',
      to: 'readonly ok: true; readonly result: JsonValue; readonly drift?: string }',
    });
    rejectsDrift('Schema reply failure optional field', {
      file: protocolFile,
      from: 'ok: z.literal(false), error: failure',
      to: 'ok: z.literal(false), error: failure, drift: z.string().optional()',
    });
  });

  it('detects wrong ID brands and a brand erased to string', () => {
    rejectsDrift('Schema wrong ID brand', {
      file: protocolFile,
      from: "type: z.literal('session.create'),\n        workspaceId: brandedId<'workspace'>()",
      to: "type: z.literal('session.create'),\n        workspaceId: brandedId<'run'>()",
    });
    rejectsDrift('Schema erased ID brand', {
      file: protocolFile,
      from: "commandId: brandedId<'command'>()",
      to: 'commandId: id',
    });
  });

  it('allows readonly and explicit undefined normalization and open recursive JSON', () => {
    const diagnostics = compile([
      {
        file: coreFile,
        from: '  readonly workingDirectoryUri?: string;',
        to: '  workingDirectoryUri?: string | undefined;',
      },
      {
        file: coreFile,
        from: 'export interface SubmitTask {\n  readonly commandId: CommandId;\n  readonly workspaceId: WorkspaceId;\n  readonly sessionId: SessionId;\n  readonly content: readonly ContentPart[];',
        to: 'export interface SubmitTask {\n  readonly commandId: CommandId;\n  readonly workspaceId: WorkspaceId;\n  readonly sessionId: SessionId;\n  readonly content: ContentPart[];',
      },
      {
        file: protocolFile,
        from: 'export function encodeReply',
        to: "export const openJsonFixture: Extract<ProtocolReply, { ok: true }>['result'] = { arbitrary: [null, { nested: [true, 1, 'value', { anotherKey: [] }] }] };\nexport function encodeReply",
      },
    ]);
    expect(ts.formatDiagnostics(diagnostics, originalHost)).toBe('');
    console.info('readonly/undefined normalization and open recursive JSON: 0 diagnostics');
  });
});
