import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { terminalManagedShellObservation } from './managed-shell-fixture.js';
import type { JsonValue, ToolBinding, ToolContext, ToolObservation } from '@saturn-universe/core';
import {
  createHostExecutionBackend,
  createProcessManager,
  createWorkspaceTools,
  readonlyCommandAllowlist,
  Registry,
} from '../dist/index.js';

const tempDirs: string[] = [];
const foregroundProcesses = new Map<AbortController, Promise<ToolObservation>>();
const pendingManagedShellCleanup = new Set<() => Promise<void>>();

async function stopPendingManagedShells() {
  await Promise.all([...pendingManagedShellCleanup].map((close) => close()));
}

async function stopPendingForegroundProcesses() {
  // Vitest can time out while PowerShell still owns the fixture cwd; join it before deleting files.
  const pending = [...foregroundProcesses];
  for (const [controller] of pending) controller.abort(new Error('Foreground process fixture ended'));
  await Promise.allSettled(pending.map(([, result]) => result));
}

afterEach(async () => {
  await stopPendingForegroundProcesses();
  // The test body may still be waiting on a managed process when Vitest starts this hook.
  await stopPendingManagedShells();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    const relative = path.relative(path.resolve('.tmp'), path.resolve(dir));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('Unsafe fixture cleanup');
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace() {
  await mkdir(path.resolve('.tmp'), { recursive: true });
  const root = await mkdtemp(path.resolve('.tmp/tools-workspace-'));
  tempDirs.push(root);
  const bindings = createWorkspaceTools(root);
  const byName = new Map(bindings.map((b) => [b.definition.name, b]));
  return { root, bindings, byName };
}

async function makeManagedShellWorkspace() {
  const { root } = await makeWorkspace();
  const manager = createProcessManager({ directory: path.join(root, '.saturn/processes') });
  const bindings = new Map(
    createWorkspaceTools(root, false, { processManager: manager, streamlined: true }).map((b) => [
      b.definition.name,
      b,
    ]),
  );
  const scope = { workspaceId: 'workspace', runId: 'run', agentId: 'main' };
  const invoke = async (
    name: string,
    input: Record<string, JsonValue>,
    executionKey: string,
    signal = new AbortController().signal,
    agentId = scope.agentId,
  ) => {
    const tool = bindings.get(name)!;
    return tool.handler.invoke(input, {
      ...scope,
      agentId,
      executionKey,
      workingDirectory: root,
      signal,
      resources: await tool.handler.resolveResources!(input, root),
    } as unknown as ToolContext);
  };
  return { root, manager, bindings, scope, invoke };
}

// Each independent contract gets its own process manager and the original per-case ceiling.
function testManagedShell(
  name: string,
  check: (workspace: Awaited<ReturnType<typeof makeManagedShellWorkspace>>) => Promise<void>,
) {
  it(
    name,
    async () => {
      const workspace = await makeManagedShellWorkspace();
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= workspace.manager.close());
      pendingManagedShellCleanup.add(close);
      try {
        await check(workspace);
      } finally {
        try {
          await close();
        } finally {
          pendingManagedShellCleanup.delete(close);
        }
      }
    },
    20_000,
  );
}

async function runTool(
  binding: ToolBinding,
  input: Record<string, JsonValue>,
  cwd: string,
  fileSnapshots?: Map<string, string>,
) {
  const controller = new AbortController();
  const result = (async () => {
    const resources = binding.handler.resolveResources
      ? await binding.handler.resolveResources(input, cwd)
      : [];
    return binding.handler.invoke(input, {
      workingDirectory: cwd,
      resources,
      signal: controller.signal,
      executionKey: 'fixture-execution',
      attemptId: 'fixture-attempt',
      fileSnapshots,
    } as unknown as ToolContext);
  })();
  if (binding.definition.name !== 'shell' && binding.definition.name !== 'run_process') return result;
  foregroundProcesses.set(controller, result);
  try {
    return await result;
  } finally {
    foregroundProcesses.delete(controller);
  }
}

const traceWindowsShell = process.platform === 'win32' && process.env.CI === 'true';
const installedPowerShell7 = traceWindowsShell
  ? path.join(
      process.env.ProgramW6432 ?? process.env.ProgramFiles ?? 'C:\\Program Files',
      'PowerShell',
      '7',
      'pwsh.exe',
    )
  : undefined;

function markPowerShell(phase: string) {
  return `[Console]::WriteLine('SATURN_PS_${phase}:' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())`;
}

function reportPowerShellTiming(observation: ToolObservation, label: string, startedAt: number) {
  const { outcome } = observation;
  const output =
    outcome.status === 'success'
      ? outcome.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
      : ((outcome.data as { stdout?: string } | undefined)?.stdout ?? '');
  const mark = (name: string) => Number(output.match(new RegExp(`SATURN_PS_${name}:(\\d+)`))?.[1]);
  const elapsed = (start: number, end: number) =>
    Number.isFinite(start) && Number.isFinite(end) ? end - start : null;
  console.info('Windows PowerShell cmdlet A/B', {
    probe: label,
    startupMs: elapsed(startedAt, mark('BEGIN')),
    rawFileReadMs: elapsed(mark('BEGIN'), mark('RAW_END')),
    firstCmdletMs: elapsed(mark('RAW_END'), mark('FIRST_END')),
    sameProcessRepeatMs: elapsed(mark('FIRST_END'), mark('REPEAT_END')),
    pipelineMs: elapsed(mark('REPEAT_END'), mark('PIPELINE_END')),
    totalMs: Date.now() - startedAt,
    outcome: outcome.status,
    errorCode: outcome.status === 'error' ? outcome.error.code : null,
  });
}

async function checkShellFileTransform(
  probe: 'winps-default' | 'winps-qualified' | 'pwsh7' = 'winps-default',
) {
  const { root, byName } = await makeWorkspace();
  const filename = path.join(root, 'sub', 'input.txt');
  await mkdir(path.dirname(filename));
  await writeFile(filename, 'shell payload');
  let shell = byName.get('shell')!;
  if (probe === 'pwsh7') {
    const backend = createHostExecutionBackend(() => root);
    const originalInvocation = backend.shellInvocation.bind(backend);
    // Vary only the installed interpreter, not the tool implementation, arguments, cwd, or environment.
    backend.shellInvocation = (command, target) => ({
      ...originalInvocation(command, target),
      program: installedPowerShell7!,
    });
    shell = createWorkspaceTools(root, false, { executionBackend: backend }).find(
      ({ definition }) => definition.name === 'shell',
    )!;
  }
  const cmdlet = probe === 'winps-qualified' ? 'Microsoft.PowerShell.Management\\Get-Content' : 'Get-Content';
  const windowsScript = traceWindowsShell
    ? [
        markPowerShell('BEGIN'),
        `$fixtureRaw = [System.IO.File]::ReadAllText('${filename.replaceAll("'", "''")}')`,
        markPowerShell('RAW_END'),
        `$fixtureFirst = ${cmdlet} -LiteralPath input.txt`,
        markPowerShell('FIRST_END'),
        `$fixtureRepeat = ${cmdlet} -LiteralPath input.txt`,
        markPowerShell('REPEAT_END'),
        'if ($fixtureRaw -cne $fixtureFirst -or $fixtureFirst -cne $fixtureRepeat) { exit 8 }',
        '$fixtureFirst | ForEach-Object { $_.ToUpperInvariant() }',
        markPowerShell('PIPELINE_END'),
        'exit 7',
      ].join('; ')
    : 'Get-Content input.txt | ForEach-Object { $_.ToUpperInvariant() }; exit 7';
  const command =
    process.platform === 'win32' ? windowsScript : "cat input.txt | tr '[:lower:]' '[:upper:]'; exit 7";
  const startedAt = Date.now();
  const result = await runTool(shell, { command, cwd: 'sub', description: 'Transform text' }, root);
  if (traceWindowsShell) reportPowerShellTiming(result, probe, startedAt);
  expect(result).toMatchObject({
    effect: 'applied',
    outcome: {
      status: 'success',
      content: [{ text: expect.stringContaining('SHELL PAYLOAD') }],
      data: { exitCode: 7 },
    },
  });
  if (probe === 'winps-default') {
    await expect(runTool(shell, { command, cwd: '..' }, root)).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_INVALID',
    });
  }
}

describe('workspace discovery and implicit revisions', () => {
  it('lists an immediate directory and creates only new files in the compact tool set', async () => {
    const { root } = await makeWorkspace();
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src', 'existing.txt'), 'old\n');
    const tools = new Map(
      createWorkspaceTools(root, false, { compactFiles: true }).map((tool) => [tool.definition.name, tool]),
    );
    const reader = tools.get('read_file')!;
    const writer = tools.get('write_file')!;
    expect(reader.definition.version).toBe('6');
    expect(writer.definition.version).toBe('3');
    await expect(runTool(reader, { path: 'src' }, root)).resolves.toMatchObject({
      outcome: { data: { entries: [{ name: 'existing.txt', type: 'file' }] } },
    });
    await expect(runTool(reader, { path: 'src', limit: 1 }, root)).resolves.toMatchObject({
      outcome: { error: { code: 'INVALID_ARGUMENTS' } },
    });
    await expect(runTool(writer, { path: 'src/new.txt', content: 'new' }, root)).resolves.toMatchObject({
      effect: 'applied',
      outcome: { data: { created: true } },
    });
    await expect(
      runTool(writer, { path: 'src/existing.txt', content: 'replaced' }, root),
    ).resolves.toMatchObject({
      effect: 'none',
      outcome: { error: { code: 'FILE_ALREADY_EXISTS' } },
    });
    expect(await readFile(path.join(root, 'src', 'existing.txt'), 'utf8')).toBe('old\n');
  });

  it('returns recent glob matches relative to the workspace and excludes protected trees', async () => {
    const { root } = await makeWorkspace();
    const tools = createWorkspaceTools(root, false, { phase2: true });
    const glob = tools.find(({ definition }) => definition.name === 'glob')!;
    for (const directory of ['src', 'src/sub', '.git', 'node_modules', '.saturn']) {
      await mkdir(path.join(root, directory), { recursive: true });
      await writeFile(path.join(root, directory, 'sample.ts'), directory);
    }
    const older = new Date('2024-01-01T00:00:00Z');
    const newer = new Date('2024-01-02T00:00:00Z');
    await utimes(path.join(root, 'src/sample.ts'), older, older);
    await utimes(path.join(root, 'src/sub/sample.ts'), newer, newer);
    const outside = await realpath(path.dirname(root));
    await symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(runTool(glob, { pattern: '**/*.ts', limit: 1 }, root)).resolves.toMatchObject({
      outcome: { data: { paths: ['src/sub/sample.ts'], totalMatched: 2, truncated: true } },
    });
    await expect(runTool(glob, { pattern: '*.ts', path: 'src' }, root)).resolves.toMatchObject({
      outcome: { data: { paths: ['src/sample.ts'], totalMatched: 1, truncated: false } },
    });
    for (const target of ['..', 'escape', 'node_modules'])
      await expect(runTool(glob, { path: target, pattern: '**/*' }, root)).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_INVALID',
      });
  });

  it.each(['ripgrep', 'Node'] as const)('searches workspace text with the %s backend', async (backend) => {
    const { root } = await makeWorkspace();
    if (backend === 'ripgrep') {
      const { status } = await import('node:child_process').then(({ spawnSync }) =>
        spawnSync('rg', ['--version'], { windowsHide: true }),
      );
      if (status !== 0) return;
    } else {
      vi.stubEnv('PATH', '');
    }
    try {
      const grep = createWorkspaceTools(root, false, { phase2: true }).find(
        ({ definition }) => definition.name === 'grep',
      )!;
      for (const directory of ['src', '.saturn', 'node_modules']) await mkdir(path.join(root, directory));
      await writeFile(path.join(root, 'src', 'test space.ts'), 'around\r\n-MaTcH42\r\nnext\r\n');
      await writeFile(path.join(root, 'src', 'other.txt'), '-match12\n');
      await writeFile(
        path.join(root, 'binary.ts'),
        Buffer.concat([Buffer.from('-match30\n'), Buffer.alloc(70_000, 0x61), Buffer.from([0])]),
      );
      await writeFile(path.join(root, 'invalid-utf8.ts'), Buffer.from([0xff, 0x0a]));
      await writeFile(path.join(root, '.env'), '-match11\n');
      await writeFile(path.join(root, '.saturn', 'private.ts'), '-match12\n');
      await writeFile(path.join(root, 'node_modules', 'noise.ts'), '-match13\n');
      await expect(
        runTool(
          grep,
          {
            pattern: '-match[0-9]+',
            include: '*.ts',
            ignore_case: true,
            context_lines: 1,
          },
          root,
        ),
      ).resolves.toMatchObject({
        outcome: {
          data: {
            matchCount: 1,
            truncated: false,
            lines: [
              { path: 'src/test space.ts', line: 1, kind: 'context', text: 'around' },
              { path: 'src/test space.ts', line: 2, kind: 'match', text: '-MaTcH42' },
              { path: 'src/test space.ts', line: 3, kind: 'context', text: 'next' },
            ],
          },
        },
      });
      await expect(runTool(grep, { pattern: '[', path: 'src/test space.ts' }, root)).resolves.toMatchObject({
        outcome: { error: { code: 'INVALID_REGEX' } },
      });
      const literalGrep = createWorkspaceTools(root, false, { streamlined: true }).find(
        ({ definition }) => definition.name === 'grep',
      )!;
      await writeFile(path.join(root, 'src', 'literal.ts'), '[abc]+ $x?\nabc x\n');
      await expect(
        runTool(literalGrep, { pattern: '[ABC]+ $X?', literal: true, ignore_case: true }, root),
      ).resolves.toMatchObject({
        outcome: {
          data: {
            matchCount: 1,
            lines: [{ path: 'src/literal.ts', line: 1, kind: 'match', text: '[abc]+ $x?' }],
          },
        },
      });
      await expect(runTool(grep, { pattern: 'match', path: '../' }, root)).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_INVALID',
      });
      await writeFile(path.join(root, 'minified.ts'), ('x'.repeat(80_000) + 'needle\n').repeat(48));
      const match = await runTool(grep, { path: 'minified.ts', pattern: 'needle', limit: 2 }, root);
      expect(match.outcome).toMatchObject({
        status: 'success',
        data: {
          matchCount: 2,
          truncated: true,
          lines: [
            { line: 1, text: 'x'.repeat(500) },
            { line: 2, text: 'x'.repeat(500) },
          ],
        },
      });
      const capped = await runTool(grep, { path: 'minified.ts', pattern: 'needle' }, root);
      expect(capped.outcome).toMatchObject({ status: 'success', data: { truncated: true } });
      expect(Buffer.byteLength(JSON.stringify(capped.outcome))).toBeLessThanOrEqual(32 * 1024);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('guards existing edits and overwrites, updates snapshots after writes and shares canonical aliases', async () => {
    const { root } = await makeWorkspace();
    const files = createWorkspaceTools(root, false, { phase2: true });
    const snapshots = new Map<string, string>();
    const invoke = (name: string, input: Record<string, JsonValue>, state = snapshots) =>
      runTool(files.find(({ definition }) => definition.name === name)!, input, root, state);
    await mkdir(path.join(root, 'source'));
    const file = path.join(root, 'source', 'shared.txt');
    await writeFile(file, 'before\n');
    await symlink(
      path.dirname(file),
      path.join(root, 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const edit = { path: 'source/shared.txt', old_text: 'before', new_text: 'edited' };
    const overwrite = { path: edit.path, content: 'replaced\n' };
    for (const [name, input] of [
      ['edit_file', edit],
      ['write_file', overwrite],
    ] as const) {
      await expect(invoke(name, input)).resolves.toMatchObject({
        outcome: { error: { code: 'FILE_READ_REQUIRED' } },
      });
    }
    await expect(invoke('read_file', { path: 'alias/shared.txt', byte_offset: 0 })).resolves.toMatchObject({
      outcome: { status: 'success' },
    });
    await expect(invoke('edit_file', edit, new Map())).resolves.toMatchObject({
      outcome: { error: { code: 'FILE_READ_REQUIRED' } },
    });
    await expect(invoke('edit_file', edit)).resolves.toMatchObject({ effect: 'applied' });
    await expect(invoke('write_file', overwrite)).resolves.toMatchObject({ effect: 'applied' });
    const newer = { ...edit, old_text: 'replaced' };
    const externalTime = new Date('2024-01-02T00:00:00Z');
    await writeFile(file, 'replaced but changed elsewhere\n');
    await utimes(file, externalTime, externalTime);
    for (const [name, input] of [
      ['edit_file', newer],
      ['write_file', overwrite],
    ] as const) {
      await expect(invoke(name, input)).resolves.toMatchObject({
        outcome: { error: { code: 'FILE_VERSION_CONFLICT' } },
      });
    }
    await expect(invoke('read_file', { path: edit.path })).resolves.toMatchObject({
      outcome: { status: 'success' },
    });
    await expect(invoke('edit_file', newer)).resolves.toMatchObject({ effect: 'applied' });
    await expect(invoke('write_file', { path: 'new/deep.txt', content: 'new' })).resolves.toMatchObject({
      effect: 'applied',
      outcome: { data: { created: true } },
    });
    await expect(
      invoke('edit_file', { path: 'new/deep.txt', old_text: 'new', new_text: 'done' }),
    ).resolves.toMatchObject({ effect: 'applied' });
    await expect(readFile(file, 'utf8')).resolves.toBe('edited but changed elsewhere\n');
  });

  it('refreshes snapshots across chmod, apply_patch, and same-size external edits', async () => {
    const { root } = await makeWorkspace();
    const files = createWorkspaceTools(root, false, { phase2: true, patchTools: true });
    const snapshots = new Map<string, string>();
    const invoke = (name: string, input: Record<string, JsonValue>, state = snapshots) =>
      runTool(files.find(({ definition }) => definition.name === name)!, input, root, state);

    await expect(
      invoke('write_file', { path: 'exploit/solve.py', content: 'payload = "AAAA"\n' }),
    ).resolves.toMatchObject({ effect: 'applied', outcome: { data: { created: true } } });
    // Metadata-only chmod changes ctimeMs without modifying file content.
    await chmod(path.join(root, 'exploit/solve.py'), 0o755);
    await expect(
      invoke('edit_file', {
        path: 'exploit/solve.py',
        old_text: 'payload = "AAAA"',
        new_text: 'payload = "BBBB"',
      }),
    ).resolves.toMatchObject({ effect: 'applied' });

    // apply_patch add + update refresh snapshots for immediate follow-up edit_file
    await expect(
      invoke('apply_patch', {
        input: [
          '*** Begin Patch',
          '*** Add File: exploit/notes.txt',
          '+alpha',
          '*** Update File: exploit/solve.py',
          '@@',
          '-payload = "BBBB"',
          '+payload = "CCCC"',
          '*** End Patch',
        ].join('\n'),
      }),
    ).resolves.toMatchObject({ effect: 'applied' });
    await expect(
      invoke('edit_file', { path: 'exploit/notes.txt', old_text: 'alpha', new_text: 'beta' }),
    ).resolves.toMatchObject({ effect: 'applied' });

    // Same-size external modification keeping mtime still triggers FILE_VERSION_CONFLICT via SHA-256
    const solveFile = path.join(root, 'exploit/solve.py');
    const fixedTime = new Date('2024-02-03T04:05:06Z');
    await writeFile(solveFile, 'payload = "XXXX"\n');
    await utimes(solveFile, fixedTime, fixedTime);
    await expect(invoke('read_file', { path: 'exploit/solve.py' })).resolves.toMatchObject({
      outcome: { status: 'success' },
    });
    await writeFile(solveFile, 'payload = "YYYY"\n');
    await utimes(solveFile, fixedTime, fixedTime);
    await expect(
      invoke('edit_file', {
        path: 'exploit/solve.py',
        old_text: 'payload = "YYYY"',
        new_text: 'payload = "ZZZZ"',
      }),
    ).resolves.toMatchObject({ outcome: { error: { code: 'FILE_VERSION_CONFLICT' } } });
  });
});

describe('workspace tools', () => {
  it('preflights the entire patch, preserves CRLF and never overwrites an Add File target', async () => {
    const { root } = await makeWorkspace();
    const patch = createWorkspaceTools(root, false, { patchTools: true }).find(
      ({ definition }) => definition.name === 'apply_patch',
    )!;
    const file = path.join(root, 'main.txt');
    await writeFile(file, 'one\r\n  before\r\nthree\r\n');
    await writeFile(path.join(root, 'ambiguous.txt'), 'same\nsame\n');
    const update = ['*** Update File: main.txt', '@@', ' one', '-  before', '+  after', ' three'];
    function input(...tail: string[]) {
      return { input: ['*** Begin Patch', ...update, ...tail, '*** End Patch'].join('\n') };
    }
    await expect(
      runTool(patch, input('*** Update File: ambiguous.txt', '@@', '-same', '+new'), root),
    ).resolves.toMatchObject({ effect: 'none', outcome: { error: { code: 'PATCH_AMBIGUOUS' } } });
    await expect(readFile(file, 'utf8')).resolves.toBe('one\r\n  before\r\nthree\r\n');
    await expect(runTool(patch, input('*** Add File: ambiguous.txt', '+new'), root)).resolves.toMatchObject({
      effect: 'none',
      outcome: { error: { code: 'FILE_VERSION_CONFLICT' } },
    });
    await expect(runTool(patch, input('*** Add File: docs/new.txt', '+你好'), root)).resolves.toMatchObject({
      effect: 'applied',
      outcome: { data: { written: ['main.txt', 'docs/new.txt'] } },
    });
    await expect(readFile(file, 'utf8')).resolves.toBe('one\r\n  after\r\nthree\r\n');
    await expect(readFile(path.join(root, 'docs/new.txt'), 'utf8')).resolves.toBe('你好\n');
    await expect(
      runTool(patch, input('*** Add File: .saturn/private.txt', '+new'), root),
    ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_INVALID' });
  });

  it('distinguishes edit context errors and requires an explicit replacement', async () => {
    const { root } = await makeWorkspace();
    const edit = createWorkspaceTools(root, false, { patchTools: true }).find(
      ({ definition }) => definition.name === 'edit_file',
    )!;
    await writeFile(path.join(root, 'example.txt'), 'same\nsame\nremove\n');
    const registry = new Registry('6', ['6']);
    registry.register(edit.definition, edit.handler, ['6']);
    expect(
      registry.describeInvalidInput('edit_file', '3', { path: 'example.txt', old_text: 'remove' }),
    ).toContain('Missing required field new_text');
    const apply = (old_text: string) => runTool(edit, { path: 'example.txt', old_text, new_text: '' }, root);
    await expect(apply('missing')).resolves.toMatchObject({ outcome: { error: { code: 'EDIT_NOT_FOUND' } } });
    await expect(apply('same')).resolves.toMatchObject({ outcome: { error: { code: 'EDIT_AMBIGUOUS' } } });
    await expect(apply('remove\n')).resolves.toMatchObject({ effect: 'applied' });
    await expect(readFile(path.join(root, 'example.txt'), 'utf8')).resolves.toBe('same\nsame\n');
  });
  it('registers all workspace tools cleanly including write_file and run_readonly_command', () => {
    const bindings = createWorkspaceTools(path.resolve('.tmp'));
    const registry = new Registry('4', ['4']);
    for (const b of bindings) registry.register(b.definition, b.handler, ['4']);

    const names = bindings.map((b) => b.definition.name);
    expect(names).toEqual([
      'read_file',
      'search_files',
      'edit_file',
      'write_file',
      'run_process',
      'run_readonly_command',
      'list_dir',
      'shell',
      'start_process',
      'read_process',
      'write_process',
      'stop_process',
    ]);
    expect(bindings.find((b) => b.definition.name === 'write_file')?.definition).toMatchObject({
      effects: 'non_idempotent_write',
      concurrency: 'serial_per_run',
      version: '1',
    });
    expect(bindings.find((b) => b.definition.name === 'run_readonly_command')?.definition).toMatchObject({
      effects: 'read',
      concurrency: 'parallel',
      timeoutMs: 30000,
    });
    const readonlyDesc = bindings.find((b) => b.definition.name === 'run_readonly_command')?.definition
      .description;
    expect(readonlyDesc).toContain(
      'strings, objdump, readelf, nm, file, size, ldd, checksec, rg, grep, findstr, wc, head, tail, stat, ls, tree, where, which, or read-only git subcommands',
    );
    expect(readonlyDesc).toContain(
      'For commands outside this allowlist (such as python, node, docker, wsl, builds, or tests), use run_process (<=30s) or start_process (>30s/interactive).',
    );
    expect(readonlyCommandAllowlist.has('objdump')).toBe(true);
    expect(readonlyCommandAllowlist.has('git')).toBe(true);
    expect(bindings.find((b) => b.definition.name === 'run_process')?.definition.timeoutMs).toBe(30000);
    expect(bindings.find((b) => b.definition.name === 'run_process')?.definition).toMatchObject({
      version: '4',
      abortGraceMs: 5000,
    });
    const legacy = createWorkspaceTools(path.resolve('.tmp'), false, { legacyProcessTools: true });
    expect(legacy).toHaveLength(7);
    expect(legacy.find((b) => b.definition.name === 'run_process')?.definition).toMatchObject({
      version: '1',
      timeoutMs: 30000,
    });
    expect(legacy.find((b) => b.definition.name === 'run_process')?.definition).not.toHaveProperty(
      'abortGraceMs',
    );
  });

  it('write_file creates nested directories, overwrites atomically, and blocks escapes/oversized payloads', async () => {
    const { root, byName } = await makeWorkspace();
    const writer = byName.get('write_file')!;

    const created = await runTool(writer, { path: 'nested/dir/hello.txt', content: 'first-content' }, root);
    expect(created).toMatchObject({
      effect: 'applied',
      outcome: { status: 'success', data: { created: true } },
    });
    expect(await readFile(path.join(root, 'nested/dir/hello.txt'), 'utf8')).toBe('first-content');

    const overwritten = await runTool(
      writer,
      { path: 'nested/dir/hello.txt', content: 'second-content' },
      root,
    );
    expect(overwritten).toMatchObject({
      effect: 'applied',
      outcome: { status: 'success', data: { created: false } },
    });
    expect(await readFile(path.join(root, 'nested/dir/hello.txt'), 'utf8')).toBe('second-content');

    const tooLarge = await runTool(writer, { path: 'big.txt', content: 'x'.repeat(256 * 1024 + 1) }, root);
    expect(tooLarge).toMatchObject({
      effect: 'none',
      outcome: { status: 'error', error: { code: 'FILE_TOO_LARGE' } },
    });

    const outside = await mkdtemp(path.resolve('.tmp/tools-outside-'));
    tempDirs.push(outside);
    await symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const input = { path: 'escape/nested/result.txt', content: 'approved content' };
    const target = path.join(await realpath(outside), 'nested', 'result.txt');
    await expect(writer.handler.resolveResources!(input, root)).resolves.toEqual([
      `outside_workspace:${target}`,
    ]);
    await expect(runTool(writer, input, root)).resolves.toMatchObject({ effect: 'applied' });
    await expect(readFile(target, 'utf8')).resolves.toBe('approved content');
    await expect(runTool(writer, { path: '.saturn/secret.txt', content: 'bad' }, root)).rejects.toMatchObject(
      { code: 'WORKSPACE_PATH_INVALID' },
    );
  });

  it('run_process captures up to 64 KiB of output', async () => {
    const { root, byName } = await makeWorkspace();
    const runner = byName.get('run_process')!;
    const out = await runTool(
      runner,
      {
        program: process.execPath,
        args: ['-e', "process.stdout.write('A'.repeat(65529)); process.stdout.write('END_64K')"],
        cwd: '.',
      },
      root,
    );
    expect(out.outcome.status).toBe('success');
    if (out.outcome.status === 'success') {
      const text = out.outcome.content[0]?.type === 'text' ? out.outcome.content[0].text : '';
      expect(text).toContain('END_64K');
      expect(out.outcome.data).toMatchObject({ exitCode: 0, truncated: false, totalBytes: 65536 });
    }
  });

  it('retains an exact 8 KiB head and 56 KiB tail and exposes the complete output to read_file', async () => {
    const { root, byName } = await makeWorkspace();
    const head = 'H'.repeat(8191) + '\n';
    const middle = 'omitted line\n'.repeat(23000);
    const tail = 'T'.repeat(57343) + '\n';
    await writeFile(
      path.join(root, 'output.cjs'),
      "process.stdout.write('H'.repeat(8191) + '\\n' + 'omitted line\\n'.repeat(23000), () => {\n" +
        "  setTimeout(() => process.stderr.write('T'.repeat(57343) + '\\n'), 100);\n" +
        '});',
    );
    const { outcome } = await runTool(
      byName.get('run_process')!,
      { program: process.execPath, args: ['output.cjs'], cwd: '.' },
      root,
    );
    const spillPath = path.join(
      await realpath(root),
      '.saturn',
      'tmp',
      'saturn-output-' +
        createHash('sha256')
          .update(JSON.stringify(['fixture-execution', 'fixture-attempt']))
          .digest('hex') +
        '.log',
    );
    expect(outcome).toMatchObject({
      status: 'success',
      content: [
        {
          type: 'text',
          text:
            'Process exit: 0\nOutput truncated (364536 bytes, 23002 lines). Use read_file at ' +
            spillPath +
            ' for the bounded spill output.\nstdout:\n' +
            head +
            '\nstderr:\n' +
            tail,
        },
      ],
      data: { exitCode: 0, truncated: true, totalBytes: 364536, totalLines: 23002, spillPath },
    });
    await expect(readFile(spillPath, 'utf8')).resolves.toBe(head + middle + tail);
    await expect(
      runTool(byName.get('read_file')!, { path: spillPath, offset: 23000, limit: 2 }, root),
    ).resolves.toMatchObject({
      outcome: {
        content: [{ text: '23000: omitted line\n23001: omitted line' }],
        data: { totalLines: 23002, startLine: 23000, endLine: 23001, hasMore: true },
      },
    });
    const reader = byName.get('read_file')!;
    const privatePath = path.join(root, '.saturn', 'private.txt');
    await writeFile(privatePath, 'private data');
    await expect(runTool(reader, { path: privatePath }, root)).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_INVALID',
    });
    const spillDirectory = path.dirname(spillPath);
    const redirectedDirectory = path.join(root, '.saturn', 'other');
    await rename(spillDirectory, redirectedDirectory);
    await symlink(redirectedDirectory, spillDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(runTool(reader, { path: spillPath }, root)).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_INVALID',
    });
  });

  it('runs shell syntax with a workspace-only cwd and returns its non-zero exit', () =>
    checkShellFileTransform());

  it.runIf(process.platform === 'win32')(
    'runs built-in Windows shell cmdlets without module discovery',
    async () => {
      const { root, byName } = await makeWorkspace();
      await writeFile(path.join(root, 'input.txt'), 'shell payload');
      const command = [
        "$PSModuleAutoLoadingPreference = 'None'",
        "$payload = Get-Content -ErrorAction Stop -LiteralPath 'input.txt'",
        'Write-Output -ErrorAction Stop $payload.ToUpperInvariant()',
        'exit 7',
      ].join('; ');
      await expect(runTool(byName.get('shell')!, { command }, root)).resolves.toMatchObject({
        effect: 'applied',
        outcome: {
          status: 'success',
          content: [{ text: expect.stringContaining('SHELL PAYLOAD') }],
          data: { exitCode: 7 },
        },
      });
    },
  );

  it.runIf(traceWindowsShell)('matches the same shell result with a module-qualified WinPS built-in', () =>
    checkShellFileTransform('winps-qualified'),
  );

  it.runIf(!!installedPowerShell7 && existsSync(installedPowerShell7))(
    'matches the same shell result with the installed PowerShell 7',
    () => checkShellFileTransform('pwsh7'),
  );

  it('terminates a sleeping foreground shell at the shorter explicit timeout', async () => {
    const { root, byName } = await makeWorkspace();
    const shell = byName.get('shell')!;
    const timeoutCommand = process.platform === 'win32' ? 'Start-Sleep -Seconds 10' : 'exec sleep 10';
    await expect(runTool(shell, { command: timeoutCommand, timeout_ms: 800 }, root)).resolves.toMatchObject({
      effect: 'applied',
      outcome: { status: 'error', error: { code: 'TIMEOUT' }, data: { terminationConfirmed: true } },
    });
  });

  it('joins a pending foreground process before the fixture directory is removed', async () => {
    const { root, byName } = await makeWorkspace();
    // Use the same real child on both platforms; this tests cleanup, not shell startup time.
    const running = runTool(
      byName.get('run_process')!,
      {
        program: process.execPath,
        args: ['-e', "require('node:fs').writeFileSync('shell-ready','READY'); setInterval(() => {}, 1000)"],
        cwd: '.',
      },
      root,
    );
    await expect
      .poll(async () => {
        try {
          return (await readFile(path.join(root, 'shell-ready'), 'utf8')).trim();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return '';
        }
      })
      .toBe('READY');
    await stopPendingForegroundProcesses();
    await expect(running).resolves.toMatchObject({
      effect: 'applied',
      outcome: { status: 'cancelled', error: { code: 'CANCELLED' }, data: { terminationConfirmed: true } },
    });
  });

  it('defaults shell to 30 seconds and accepts explicit timeouts through five minutes', async () => {
    const { root } = await makeWorkspace();
    const executionBackend = createHostExecutionBackend(() => root);
    const runCommand = vi.spyOn(executionBackend, 'runCommand').mockResolvedValue({
      effect: 'applied',
      outcome: { status: 'success', content: [] },
    });
    const shell = createWorkspaceTools(root, false, { executionBackend }).find(
      ({ definition }) => definition.name === 'shell',
    )!;
    const { definition, handler } = shell;
    const registry = new Registry();
    registry.register(definition, handler);
    const input = { command: 'echo ok' };
    const maximum = { ...input, timeout_ms: 300_000 };
    const excessive = { ...input, timeout_ms: 300_001 };
    expect(registry.validateInput('shell', definition.version, maximum)).toBe(true);
    expect(registry.validateInput('shell', definition.version, excessive)).toBe(false);
    await expect(runTool(shell, excessive, root)).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' });

    expect(runCommand).not.toHaveBeenCalled();
    await runTool(shell, input, root);
    await runTool(shell, maximum, root);
    expect(runCommand.mock.calls.map(([request]) => request.timeoutMs)).toEqual([30_000, 300_000]);
  });

  it('validates process arguments using OS length limits and actionable messages', async () => {
    const { root, byName } = await makeWorkspace();
    const registry = new Registry();
    const longArg = 'x'.repeat(3000);
    const input = {
      program: process.execPath,
      cwd: '.',
      args: ['-e', 'console.log(process.argv[1].length)', longArg],
    };
    for (const name of ['run_process', 'run_readonly_command', 'start_process']) {
      const { definition, handler } = byName.get(name)!;
      registry.register(definition, handler);
      expect(registry.validateInput(name, definition.version, input)).toBe(true);
      expect(registry.describeInvalidInput(name, definition.version, { ...input, args: [42] })).toBe(
        'Expected string for args.0',
      );
      await expect(handler.resolveResources!({ ...input, args: ['bad\0arg'] }, root)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENTS',
        message: 'args.0 cannot contain a NUL character',
      });
    }
    await expect(runTool(byName.get('run_process')!, input, root)).resolves.toMatchObject({
      outcome: { status: 'success', content: [{ text: expect.stringContaining('3000') }] },
    });
  });

  it('paginates large UTF-8 files with bounded numbered lines and rejects binary input', async () => {
    const { root, byName } = await makeWorkspace();
    const reader = byName.get('read_file')!;
    const file = path.join(root, 'lines.txt');
    await writeFile(file, 'first\r\n\r\n' + '界'.repeat(60).concat('\r\n').repeat(1600) + 'last');
    await expect(runTool(reader, { path: 'lines.txt', limit: 3 }, root)).resolves.toMatchObject({
      outcome: {
        content: [{ text: '1: first\n2: \n3: ' + '界'.repeat(60) }],
        data: { totalLines: 1603, startLine: 1, endLine: 3, truncated: true, hasMore: true },
      },
    });
    await expect(runTool(reader, { path: 'lines.txt', offset: 1603 }, root)).resolves.toMatchObject({
      outcome: {
        content: [{ text: '1603: last' }],
        data: { totalLines: 1603, startLine: 1603, endLine: 1603, truncated: false, hasMore: false },
      },
    });
    await expect(runTool(reader, { path: 'lines.txt', offset: 1604 }, root)).resolves.toMatchObject({
      outcome: { data: { totalLines: 1603, startLine: null, endLine: null, hasMore: false } },
    });
    const sourceLine = 'x'.repeat(120);
    await writeFile(file, (sourceLine + '\n').repeat(200));
    await expect(runTool(reader, { path: 'lines.txt' }, root)).resolves.toMatchObject({
      outcome: {
        content: [{ text: Array.from({ length: 200 }, (_, i) => `${i + 1}: ${sourceLine}`).join('\n') }],
        data: { totalLines: 200, endLine: 200, hasMore: false },
      },
    });
    await writeFile(file, '界'.repeat(24_000) + '\nlast');
    await expect(runTool(reader, { path: 'lines.txt' }, root)).resolves.toMatchObject({
      outcome: {
        content: [{ text: '1: ' + '界'.repeat(10_921) }],
        data: { totalLines: 2, endLine: 1, hasMore: true, next_byte_offset: 32_763 },
      },
    });
    await expect(runTool(reader, { path: 'lines.txt', byte_offset: 32_763 }, root)).resolves.toMatchObject({
      outcome: {
        content: [{ text: '界'.repeat(10_922) }],
        data: { truncated: true, next_byte_offset: 65_529 },
      },
    });
    await expect(runTool(reader, { path: 'lines.txt', byte_offset: 65_529 }, root)).resolves.toMatchObject({
      outcome: { content: [{ text: '界'.repeat(2_157) + '\nlast' }], data: { truncated: false } },
    });
    await writeFile(file, Buffer.concat([Buffer.from('looks like text\n'), Buffer.from([0])]));
    await expect(runTool(reader, { path: 'lines.txt', limit: 1 }, root)).resolves.toMatchObject({
      outcome: { status: 'error', error: { code: 'BINARY_FILE' } },
    });
  });

  it('run_process pipes optional stdin to the child process and closes stdin', async () => {
    const { root, byName } = await makeWorkspace();
    const runner = byName.get('run_process')!;
    const out = await runTool(
      runner,
      {
        program: process.execPath,
        args: [
          '-e',
          "let buf=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => buf += c); process.stdin.on('end', () => process.stdout.write('ECHO:' + buf));",
        ],
        cwd: '.',
        stdin: 'hello-from-stdin\nsecond-line',
      },
      root,
    );
    expect(out.outcome.status).toBe('success');
    if (out.outcome.status === 'success') {
      const text = out.outcome.content[0]?.type === 'text' ? out.outcome.content[0].text : '';
      expect(text).toContain('ECHO:hello-from-stdin\nsecond-line');
      expect(out.outcome.data).toMatchObject({ exitCode: 0, truncated: false });
    }
  });

  it('returns structured timeout output and confirmed applied effect after abort cleanup', async () => {
    const { root, byName } = await makeWorkspace();
    const runner = byName.get('run_process')!;
    const controller = new AbortController();
    const input = {
      program: process.execPath,
      args: ['-e', "console.log('BEFORE_TIMEOUT'); setInterval(() => {}, 1000)"],
      cwd: '.',
    };
    const resources = await runner.handler.resolveResources!(input, root);
    const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), 400);
    try {
      const result = await runner.handler.invoke(input, {
        workingDirectory: root,
        resources,
        signal: controller.signal,
      } as unknown as ToolContext);
      expect(result).toMatchObject({
        effect: 'applied',
        outcome: {
          status: 'error',
          error: { code: 'TIMEOUT' },
          data: { stdout: 'BEFORE_TIMEOUT\n', terminationConfirmed: true },
        },
      });
    } finally {
      clearTimeout(timer);
    }
  });

  it('starts a server without retaining the workspace write queue or aborting it after start returns', async () => {
    const { root } = await makeWorkspace();
    const manager = createProcessManager({ directory: path.join(root, '.saturn/processes') });
    const bindings = new Map(
      createWorkspaceTools(root, false, { processManager: manager }).map((b) => [b.definition.name, b]),
    );
    const controller = new AbortController();
    const call = async (name: string, input: Record<string, JsonValue>, key: string) => {
      const tool = bindings.get(name)!;
      const resources = await tool.handler.resolveResources!(input, root);
      return tool.handler.invoke(input, {
        workspaceId: 'workspace',
        runId: 'run',
        agentId: 'main',
        executionKey: key,
        workingDirectory: root,
        signal: controller.signal,
        resources,
      } as unknown as ToolContext);
    };
    try {
      const started = await call(
        'start_process',
        {
          program: process.execPath,
          args: ['-e', "console.log('READY'); setInterval(() => {}, 1000)"],
          cwd: '.',
        },
        'start',
      );
      expect(started).toMatchObject({
        effect: 'applied',
        outcome: { status: 'success', data: { status: 'running' } },
      });
      const write = await call('write_file', { path: 'after-start.txt', content: 'continued' }, 'write');
      expect(write.effect).toBe('applied');
      controller.abort();
      const recovered = await manager.recover({ runId: 'run' });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.status).toBe('running');
    } finally {
      await manager.close();
    }
  });

  for (const yieldMs of [undefined, 0] as const) {
    testManagedShell(
      `retains the stdout and non-zero exit of a short shell with ${yieldMs === undefined ? 'default' : 'immediate'} yield`,
      async ({ invoke }) => {
        const dependsOnRelease =
          process.platform === 'win32'
            ? 'while (!(Test-Path short-release)) { Start-Sleep -Milliseconds 25 }; '
            : 'while [ ! -f short-release ]; do sleep 0.025; done; ';
        const command = (yieldMs === 0 ? dependsOnRelease : '') + 'echo SUCCESS; exit 7';
        const started = await invoke(
          'shell',
          { command, ...(yieldMs === undefined ? {} : { yield_ms: yieldMs }) },
          'short',
        );
        expect(started.effect).toBe('applied');
        if (yieldMs === 0) {
          // Prevent an already-exited child from making the continuation branch disappear on quick runners.
          expect(started.outcome).toMatchObject({ status: 'success', data: { status: 'running' } });
          await expect(
            invoke('write_file', { path: 'short-release', content: 'go' }, 'release'),
          ).resolves.toMatchObject({
            effect: 'applied',
          });
        }
        const final = await terminalManagedShellObservation(started, (id) =>
          invoke('read_process', { process_id: id, wait_ms: 1000 }, 'read-short'),
        );
        expect(final.outcome).toMatchObject({
          status: 'success',
          data: { status: 'exited', exit_code: 7, stdout: expect.stringContaining('SUCCESS') },
        });
      },
    );
  }

  testManagedShell('honors an explicit long foreground wait', async ({ manager, invoke }) => {
    const read = vi.spyOn(manager, 'read');
    const quietCommand =
      process.platform === 'win32'
        ? 'Start-Sleep -Milliseconds 400; echo LONG_WAIT'
        : 'sleep 0.4; echo LONG_WAIT';
    await expect(
      invoke('shell', { command: quietCommand, yield_ms: 60_000 }, 'long-wait'),
    ).resolves.toMatchObject({
      outcome: {
        status: 'success',
        data: { status: 'exited', stdout: expect.stringContaining('LONG_WAIT') },
      },
    });
    expect(read.mock.lastCall?.[2]?.waitMs).toBeGreaterThan(30_000);
  });

  testManagedShell('resumes the background process after the caller stops waiting', async ({ invoke }) => {
    const controller = new AbortController();
    const command =
      process.platform === 'win32' ? 'echo READY; Start-Sleep -Seconds 30' : 'echo READY; sleep 30';
    const started = await invoke('shell', { command, yield_ms: 0 }, 'long', controller.signal);
    expect(started).toMatchObject({
      effect: 'applied',
      outcome: {
        status: 'success',
        content: [{ text: expect.stringContaining('Read more with read_process') }],
      },
    });
    const id = (started.outcome.data as { process_id: string }).process_id;
    controller.abort();
    await expect(
      invoke('write_file', { path: 'after-yield.txt', content: 'continued' }, 'write'),
    ).resolves.toMatchObject({
      effect: 'applied',
    });
    await expect
      .poll(() => invoke('read_process', { process_id: id, wait_ms: 1500 }, 'read'), { timeout: 10_000 })
      .toMatchObject({
        outcome: {
          status: 'success',
          data: { stdout: expect.stringContaining('READY'), next_stdout_offset: expect.any(Number) },
        },
      });
    await expect(invoke('stop_process', { process_id: id }, 'stop')).resolves.toMatchObject({
      outcome: { status: 'success', data: { status: 'exited' } },
    });
  });

  testManagedShell(
    'lets a second agent write while an explicit shell wait is pending',
    async ({ manager, invoke }) => {
      const read = vi.spyOn(manager, 'read');
      const waitForOtherAgent =
        process.platform === 'win32'
          ? 'while (!(Test-Path parallel.txt)) { Start-Sleep -Milliseconds 25 }; echo CONTINUED'
          : 'while [ ! -f parallel.txt ]; do sleep 0.025; done; echo CONTINUED';
      const waiting = invoke('shell', { command: waitForOtherAgent, yield_ms: 2000 }, 'parallel');
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      await invoke(
        'write_file',
        { path: 'parallel.txt', content: 'updated' },
        'parallel-write',
        undefined,
        'worker',
      );
      expect(await waiting).toMatchObject({
        outcome: {
          status: 'success',
          data: { status: 'exited', stdout: expect.stringContaining('CONTINUED') },
        },
      });
    },
  );

  testManagedShell(
    'drains a known live managed process before workspace cleanup',
    async ({ root, manager, scope }) => {
      const started = await manager.start(
        {
          program: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000)'],
          cwd: root,
        },
        scope,
        'teardown-control',
      );
      expect(started.status).toBe('running');
      await stopPendingManagedShells();
      await expect(manager.read(started.processId, scope)).resolves.toMatchObject({
        status: 'exited',
        terminationConfirmed: true,
      });
    },
  );

  testManagedShell(
    'cancels the wait without cancelling its resumable process',
    async ({ manager, bindings, scope, invoke }) => {
      const read = vi.spyOn(manager, 'read');
      const command =
        process.platform === 'win32' ? 'echo READY; Start-Sleep -Seconds 30' : 'echo READY; sleep 30';
      const cancelled = new AbortController();
      const wait = invoke('shell', { command, yield_ms: 2000 }, 'cancelled', cancelled.signal).catch(
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      const reason = new Error('Stop waiting for the process');
      cancelled.abort(reason);
      expect(await wait).toBe(reason);
      await expect(
        bindings.get('shell')!.handler.reconcile!('cancelled', scope as unknown as ToolContext, { command }),
      ).resolves.toMatchObject({
        kind: 'completed',
        result: {
          outcome: { status: 'success', data: { status: 'running', process_id: expect.any(String) } },
        },
      });
    },
  );

  it('distinguishes caller cancellation from a process timeout while preserving partial output', async () => {
    const { root, byName } = await makeWorkspace();
    const runner = byName.get('run_process')!;
    const controller = new AbortController();
    const input = {
      program: process.execPath,
      args: ['-e', "console.log('BEFORE_CANCEL'); setInterval(() => {}, 1000)"],
      cwd: '.',
    };
    const resources = await runner.handler.resolveResources!(input, root);
    const timer = setTimeout(() => controller.abort(new Error('user requested cancellation')), 400);
    try {
      expect(
        await runner.handler.invoke(input, {
          workingDirectory: root,
          resources,
          signal: controller.signal,
        } as unknown as ToolContext),
      ).toMatchObject({
        effect: 'applied',
        outcome: {
          status: 'cancelled',
          error: { code: 'CANCELLED' },
          data: { stdout: 'BEFORE_CANCEL\n', terminationConfirmed: true },
        },
      });
    } finally {
      clearTimeout(timer);
    }
  });

  it('stopping a naturally exited process reports its known direct exit without inventing tree confirmation', async () => {
    const { root } = await makeWorkspace();
    const manager = createProcessManager({ directory: path.join(root, '.saturn/processes') });
    const bindings = new Map(
      createWorkspaceTools(root, false, { processManager: manager }).map((b) => [b.definition.name, b]),
    );
    try {
      const started = await manager.start(
        { program: process.execPath, args: ['-e', 'console.log("DONE")'], cwd: root },
        { workspaceId: 'workspace', runId: 'run', agentId: 'main' },
        'natural',
      );
      const deadline = Date.now() + 4000;
      while (
        (await manager.read(started.processId, { workspaceId: 'workspace', runId: 'run', agentId: 'main' }))
          .status !== 'exited'
      ) {
        if (Date.now() >= deadline) throw new Error('Expected natural process exit');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const stopper = bindings.get('stop_process')!;
      const input = { process_id: started.processId };
      const resources = await stopper.handler.resolveResources!(input, root);
      expect(
        await stopper.handler.invoke(input, {
          workspaceId: 'workspace',
          runId: 'run',
          agentId: 'main',
          executionKey: 'stop-natural',
          workingDirectory: root,
          signal: new AbortController().signal,
          resources,
        } as unknown as ToolContext),
      ).toMatchObject({
        effect: 'none',
        outcome: {
          status: 'success',
          data: { status: 'exited', termination_confirmed: false, exit_code: 0 },
        },
      });
    } finally {
      await manager.close();
    }
  });

  it('run_readonly_command rejects non-allowlisted programs, dangerous flags, git writes, and workspace binary shadows', async () => {
    const { root, byName } = await makeWorkspace();
    const ro = byName.get('run_readonly_command')!;

    await expect(
      runTool(ro, { program: 'node', args: ['-e', 'console.log(1)'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: './strings', args: ['file.bin'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'objdump', args: ['-o', 'out.txt', 'a.bin'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'strings', args: ['--output=out.txt', 'a.bin'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'strings', args: ['--in-place', 'a.bin'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'objdump', args: ['-d', '-Mintel', '-o', 'out.txt', 'a.bin'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    const fakeBinDir = await mkdtemp(path.resolve('.tmp/tools-fakebin-'));
    tempDirs.push(fakeBinDir);
    const exeExt = process.platform === 'win32' ? '.exe' : '';
    for (const cmdName of ['objdump', 'strings']) {
      const binPath = path.join(fakeBinDir, `${cmdName}${exeExt}`);
      await writeFile(binPath, 'dummy');
      if (process.platform !== 'win32') await chmod(binPath, 0o755);
    }
    const previousPath = process.env.PATH;
    const previousWinPath = process.env.Path;
    process.env.PATH = `${fakeBinDir}${path.delimiter}${previousPath ?? ''}`;
    if (process.platform === 'win32') process.env.Path = process.env.PATH;
    try {
      const objdumpResolved = await ro.handler.resolveResources!(
        { program: 'objdump', args: ['-d', '-Mintel', 'a.bin'], cwd: '.' },
        root,
      );
      expect(objdumpResolved.slice(2)).toEqual(['-d', '-Mintel', 'a.bin']);

      const objdumpAttResolved = await ro.handler.resolveResources!(
        { program: 'objdump', args: ['-d', '-Matt', 'a.bin'], cwd: '.' },
        root,
      );
      expect(objdumpAttResolved.slice(2)).toEqual(['-d', '-Matt', 'a.bin']);

      const stringsResolved = await ro.handler.resolveResources!(
        { program: 'strings', args: ['-i', 'a.bin'], cwd: '.' },
        root,
      );
      expect(stringsResolved.slice(2)).toEqual(['-i', 'a.bin']);
    } finally {
      process.env.PATH = previousPath;
      if (process.platform === 'win32') {
        if (previousWinPath === undefined) delete process.env.Path;
        else process.env.Path = previousWinPath;
      }
    }

    await expect(
      runTool(ro, { program: 'rg', args: ['--pre=sh', 'pat', '.'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'tail', args: ['-f', 'app.log'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'git', args: ['commit', '-m', 'x'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'git', args: ['-c', 'core.fsmonitor=evil', 'status'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'git', args: ['branch', '-D', 'main'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    await expect(
      runTool(ro, { program: 'git', args: ['tag', '-d', 'v1'], cwd: '.' }, root),
    ).rejects.toMatchObject({ code: 'READONLY_COMMAND_DENIED' });

    // Execute a safe read-only command against the repository workspace
    await writeFile(path.join(root, 'sample.txt'), 'alpha\nREADONLY_OK\nomega\n');
    const cmd = process.platform === 'win32' ? 'findstr' : 'grep';
    const args =
      process.platform === 'win32'
        ? ['/N', 'READONLY_OK', 'sample.txt']
        : ['-n', 'READONLY_OK', 'sample.txt'];
    const result = await runTool(ro, { program: cmd, args, cwd: '.' }, root);
    expect(result.effect).toBe('none');
    expect(result.outcome.status).toBe('success');
    if (result.outcome.status === 'success') {
      const text = result.outcome.content[0]?.type === 'text' ? result.outcome.content[0].text : '';
      expect(text).toContain('READONLY_OK');
    }
  });
});

it('accepts one team writer per file revision and requires the other to read again', async () => {
  const { root } = await makeWorkspace();
  const filename = path.join(root, 'shared.txt');
  await writeFile(filename, 'one\ntwo\n');
  const files = createWorkspaceTools(root, true);
  const invoke = (name: string, input: Record<string, JsonValue>) =>
    runTool(files.find((binding) => binding.definition.name === name)!, input, root);
  const read = await invoke('read_file', { path: 'shared.txt' });
  const version = createHash('sha256').update('one\ntwo\n').digest('hex');
  expect(read.outcome).toMatchObject({ status: 'success', data: { sha256: version } });
  const updates = await Promise.all(
    ['one', 'two'].map((old) =>
      invoke('edit_file', {
        path: 'shared.txt',
        old_text: old,
        new_text: old.toUpperCase(),
        expected_sha256: version,
      }),
    ),
  );
  expect(updates.filter((result) => result.effect === 'applied')).toHaveLength(1);
  expect(updates.find((result) => result.effect === 'none')?.outcome).toMatchObject({
    error: { code: 'FILE_VERSION_CONFLICT' },
  });
  expect(['ONE\ntwo\n', 'one\nTWO\n']).toContain(await readFile(filename, 'utf8'));
});
