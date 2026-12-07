import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { hostStatusFixture } from '../apps/cli/test-fixtures/host-status.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  parseProviderToml,
} from '../apps/runtime-host/src/provider-catalog.js';
import { stringDisplayWidth, stripAnsi } from '../apps/cli/src/terminal-text.js';
import {
  renderBanner,
  renderCompactSaturnLogo,
  renderConversationEvent,
  renderProgressEvent,
  renderReplHelp,
  renderRunDetails,
  renderSaturnLogo,
  renderTeamBoard,
} from '../apps/cli/src/renderer.js';
import { createTerminalInput } from '../apps/cli/src/terminal-input.js';
import { renderOrbitalFrame } from '../apps/cli/src/tui.js';
import { sendHostCommand } from '../apps/cli/src/host-command.js';
import type { OrbitalViewModel } from '../apps/cli/src/tui.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

const execFileAsync = promisify(execFile);
const cliEntry = path.resolve('apps/cli/dist/index.js');

function lastUserText(body: Record<string, unknown>): string {
  const input = Array.isArray(body.input) ? body.input : [];
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const content = JSON.stringify(record.content ?? '');
    if (record.role === 'user' && !content.includes('<environment_context>')) return content;
  }
  return JSON.stringify(input);
}

function hasFunctionCallOutput(body: Record<string, unknown>, callId: string): boolean {
  const input = Array.isArray(body.input) ? body.input : [];
  return input.some(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).type === 'function_call_output' &&
      (item as Record<string, unknown>).call_id === callId,
  );
}

async function runCliOnce(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const result = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      timeout: 20000,
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof err.code !== 'number') throw error;
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: err.code };
  }
}

it('auto-starts the Host, chats and approves tools, and preserves another client’s run across reload and exit', async () => {
  const secretValue = 'v01-repl-super-secret-value';
  const mainRequests: Record<string, unknown>[] = [];
  let onPeerStarted!: () => void;
  let finishPeer!: () => void;
  const peerStarted = new Promise<void>((resolve) => {
    onPeerStarted = resolve;
  });
  const blockedPeer = new Promise<void>((resolve) => {
    finishPeer = resolve;
  });

  const fixture = await modelFixture(async (body) => {
    const record = body as unknown as Record<string, unknown>;
    const promptText = lastUserText(record);
    if (promptText.includes('PEER_TASK')) {
      onPeerStarted();
      await blockedPeer;
      return { response: nativeResponse([textItem('PEER_DONE')]) };
    }

    if (promptText.includes('WORKER_TASK')) {
      return { response: nativeResponse([textItem('WORKER_DONE')]) };
    }

    if (promptText.includes('All team workers have completed their tasks')) {
      return { response: nativeResponse([textItem('TEAM_MAIN_FINAL')]) };
    }

    mainRequests.push(record);
    if (promptText.includes('TEAM_TASK')) {
      if (!hasFunctionCallOutput(record, 'call_spawn_team')) {
        return {
          response: nativeResponse([
            callItem(
              'spawn_team',
              JSON.stringify({
                reason: 'Split work across a helper',
                concurrency: 2,
                members: [{ id: 'worker', parent: 'main', task: 'WORKER_TASK' }],
              }),
              'call_spawn_team',
            ),
          ]),
        };
      }
      return { response: nativeResponse([textItem('Team spawned.')]) };
    }
    if (promptText.includes('LIST_DIRECTORY')) {
      const mode = promptText.includes('LIST_DIRECTORY_FULL') ? 'full' : 'default';
      const callId = `call_list_${mode}`;
      if (!hasFunctionCallOutput(record, callId)) {
        return { response: nativeResponse([callItem('read_file', JSON.stringify({ path: '.' }), callId)]) };
      }
      return { response: nativeResponse([textItem(`LISTING_${mode.toUpperCase()}_DONE`)]) };
    }
    if (promptText.includes('APPROVE_EDIT')) {
      if (!hasFunctionCallOutput(record, 'call_read_1')) {
        return {
          response: nativeResponse([
            callItem('glob', JSON.stringify({ pattern: 'notes*.txt' }), 'call_glob_1'),
            callItem('grep', JSON.stringify({ pattern: '^status=', path: 'notes.txt' }), 'call_grep_1'),
            callItem('read_file', JSON.stringify({ path: 'notes.txt' }), 'call_read_1'),
          ]),
        };
      }
      if (!hasFunctionCallOutput(record, 'call_edit_1')) {
        return {
          response: nativeResponse([
            callItem(
              'edit_file',
              JSON.stringify({ path: 'notes.txt', old_text: 'status=draft', new_text: 'status=ready' }),
              'call_edit_1',
            ),
          ]),
        };
      }
      if (!hasFunctionCallOutput(record, 'call_verify_edit_1')) {
        return {
          response: nativeResponse([
            callItem('read_file', JSON.stringify({ path: 'notes.txt' }), 'call_verify_edit_1'),
          ]),
        };
      }
      return { response: nativeResponse([textItem('EDIT_APPROVED_DONE')]) };
    }
    if (promptText.includes('WRITE_FILE_DEFAULT')) {
      if (!hasFunctionCallOutput(record, 'call_write_1')) {
        return {
          response: nativeResponse([
            callItem(
              'write_file',
              JSON.stringify({ path: 'created.txt', content: 'written-ok\n' }),
              'call_write_1',
            ),
          ]),
        };
      }
      if (!hasFunctionCallOutput(record, 'call_verify_write_1')) {
        return {
          response: nativeResponse([
            callItem('read_file', JSON.stringify({ path: 'created.txt' }), 'call_verify_write_1'),
          ]),
        };
      }
      return { response: nativeResponse([textItem('WRITE_APPROVED_DONE')]) };
    }
    if (promptText.includes('TURN_TWO')) return { response: nativeResponse([textItem('REPLY_TWO')]) };
    if (promptText.includes('TURN_ONE')) return { response: nativeResponse([textItem('REPLY_ONE')]) };
    return { response: nativeResponse([textItem('FALLBACK_REPLY')]) };
  });

  const workspace = await mkdtemp(path.resolve('.tmp/v01-cli-repl-'));
  const resolvedWorkspace = await realpath(workspace);
  const saturnHome = path.join(workspace, 'saturn-home');
  await mkdir(saturnHome, { recursive: true });
  await writeFile(path.join(workspace, 'notes.txt'), 'status=draft\n', 'utf8');
  await writeFile(
    path.join(saturnHome, 'config.toml'),
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        workspace_tools: true,
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:V01_REPL_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
    'utf8',
  );
  await writeFile(
    path.join(saturnHome, 'credentials.toml'),
    `version = 1\n\n[credentials]\nV01_REPL_KEY = "${secretValue}"\n`,
    'utf8',
  );

  const env = { ...fixtureProcessEnvironment(), SATURN_HOME: saturnHome };
  const child = spawn(process.execPath, [cliEntry], {
    cwd: workspace,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  const waiters: (() => void)[] = [];
  const notify = () => {
    while (waiters.length) waiters.shift()!();
  };
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
    notify();
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
    notify();
  });

  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });

  async function waitForOutput(marker: string, fromOffset: number, timeoutMs = 20000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = stdout.indexOf(marker, fromOffset);
      if (idx >= 0) return idx + marker.length;
      if (child.exitCode !== null) {
        throw new Error(
          `REPL exited early (${child.exitCode}) waiting for "${marker}". stderr=${stderr}\nstdout=${stdout}`,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for "${marker}" from offset ${fromOffset}.\nstdout=${stdout.slice(fromOffset)}\nstderr=${stderr}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  try {
    let cursor = await waitForOutput('Workspace:', 0);
    cursor = await waitForOutput(resolvedWorkspace, cursor);
    cursor = await waitForOutput('saturn> ', cursor);

    child.stdin.write('/effort\n');
    cursor = await waitForOutput('思考强度', cursor);

    child.stdin.write('/config check\n');
    cursor = await waitForOutput('[Config]', cursor);

    child.stdin.write('TURN_ONE\n');
    cursor = await waitForOutput('REPLY_ONE', cursor);

    child.stdin.write('TURN_TWO\n');
    cursor = await waitForOutput('REPLY_TWO', cursor);
    expect(JSON.stringify(mainRequests.at(-1)?.input)).toContain('TURN_ONE');

    child.stdin.write('/team TEAM_TASK\n');
    cursor = await waitForOutput('decision=team', cursor);
    cursor = await waitForOutput('TEAM_MAIN_FINAL', cursor);

    child.stdin.write('/permission strict\n');
    cursor = await waitForOutput('Permission mode: strict (new runs)', cursor);
    child.stdin.write('APPROVE_EDIT\n');
    cursor = await waitForOutput('[Approval Required]', cursor);
    await waitForOutput('[y] 批准 / [n] 拒绝 / [d] 暂缓', cursor);
    child.stdin.write('y\n');
    cursor = await waitForOutput('EDIT_APPROVED_DONE', cursor);
    expect(await readFile(path.join(workspace, 'notes.txt'), 'utf8')).toBe('status=ready\n');
    const inspection = mainRequests.find((record) => hasFunctionCallOutput(record, 'call_grep_1'))!;
    const discoveryResults = new Map(
      (inspection.input as { type: string; call_id?: string; output?: string }[])
        .filter(({ type }) => type === 'function_call_output')
        .map(({ call_id, output }) => [call_id, JSON.parse(output!)]),
    );
    expect(discoveryResults.get('call_glob_1')).toMatchObject({
      status: 'success',
      data: { paths: ['notes.txt'], totalMatched: 1, truncated: false },
    });
    expect(discoveryResults.get('call_grep_1')).toMatchObject({
      status: 'success',
      data: { matchCount: 1, lines: [{ path: 'notes.txt', line: 1, text: 'status=draft' }] },
    });

    child.stdin.write('/permission default\n');
    cursor = await waitForOutput('Permission mode: default (new runs)', cursor);
    child.stdin.write('/permission\n');
    cursor = await waitForOutput('Permission mode: default', cursor);
    child.stdin.write('LIST_DIRECTORY_DEFAULT\n');
    const defaultReadStart = cursor;
    cursor = await waitForOutput('LISTING_DEFAULT_DONE', cursor);
    expect(stdout.slice(defaultReadStart, cursor)).not.toContain('[Approval Required]');

    child.stdin.write('WRITE_FILE_DEFAULT\n');
    const defaultWriteStart = cursor;
    cursor = await waitForOutput('WRITE_APPROVED_DONE', cursor);
    expect(stdout.slice(defaultWriteStart, cursor)).not.toContain('[Approval Required]');
    expect(await readFile(path.join(workspace, 'created.txt'), 'utf8')).toBe('written-ok\n');

    child.stdin.write('/permission full\n');
    cursor = await waitForOutput('Permission mode: full (new runs)', cursor);
    child.stdin.write('LIST_DIRECTORY_FULL\n');
    const fullStart = cursor;
    cursor = await waitForOutput('LISTING_FULL_DONE', cursor);
    expect(stdout.slice(fullStart, cursor)).not.toContain('[Approval Required]');
    const listing = (mainRequests.at(-1)?.input as { call_id?: string; output?: string }[]).find(
      (item) => item.call_id === 'call_list_full' && item.output,
    )?.output;
    expect(listing).toContain('notes.txt');
    expect(listing).toContain('saturn-home');
    expect(listing).not.toContain('runtime.sqlite');
    expect(listing).not.toContain('.saturn');

    const peer = await runCliOnce(['submit', '--text', 'PEER_TASK', '--json'], { cwd: workspace, env });
    expect(peer.exitCode).toBe(0);
    const { runId } = JSON.parse(peer.stdout).result;
    await peerStarted;
    const connected = await sendHostCommand(workspace, { type: 'host.status' });
    await expect(
      sendHostCommand(workspace, { type: 'host.shutdown', ifIdle: true, expectedEpoch: connected.epoch }),
    ).rejects.toMatchObject({ code: 'HOST_ACTIVE_RUNS' });

    child.stdin.write('/exit\n');
    const code = await exited;
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('会话已保存，使用以下命令恢复会话：');
    expect(stdout).toContain('saturn --session ');
    expect(stdout).not.toContain(secretValue);
    expect(stdout).not.toContain('submitted.');

    const afterExit = await runCliOnce(['status', '--json'], { cwd: workspace, env });
    expect(afterExit.exitCode).toBe(0);
    expect(JSON.parse(afterExit.stdout)).toMatchObject({ ok: true, result: { epoch: connected.epoch } });
    expect((await sendHostCommand(workspace, { type: 'run.query', runId })).status).toBe('running');
    finishPeer();
    const completed = await runCliOnce(['wait', runId, '--json'], { cwd: workspace, env });
    expect(completed.exitCode).toBe(0);
    expect(JSON.parse(completed.stdout)).toMatchObject({ ok: true, result: { runId, status: 'completed' } });
  } finally {
    finishPeer();
    if (child.exitCode === null) child.kill();
    await runCliOnce(['shutdown', '--json'], { cwd: workspace, env });
    await fixture.close();
  }
}, 60000);

it('supports config init, one-shot commands in the current directory and an explicit workspace', async () => {
  const workspace = await mkdtemp(path.resolve('.tmp/v01-cli-oneshot-'));
  const saturnHome = path.join(workspace, 'saturn-home');
  const env = { ...fixtureProcessEnvironment(), SATURN_HOME: saturnHome };

  const initFirst = await runCliOnce(['config', 'init', '--json'], { cwd: workspace, env });
  expect(initFirst.exitCode).toBe(0);
  expect(JSON.parse(initFirst.stdout)).toMatchObject({
    ok: true,
    result: { configCreated: true, credentialsCreated: true },
  });

  const initSecond = await runCliOnce(['config', 'init', '--json'], { cwd: workspace, env });
  expect(initSecond.exitCode).toBe(0);
  expect(JSON.parse(initSecond.stdout)).toMatchObject({
    ok: true,
    result: { configCreated: false, credentialsCreated: false },
  });

  const stopped = await runCliOnce(['status', '--json'], { cwd: workspace, env });
  expect(stopped.exitCode).toBe(3);
  expect(JSON.parse(stopped.stdout)).toMatchObject({ ok: false, error: { code: 'HOST_UNAVAILABLE' } });

  const { startHost } = await import(
    pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
  );
  const host = startHost(workspace, path.join(saturnHome, 'config.toml'), env, new Set());
  try {
    await host.ready;
    const pwdStatus = await runCliOnce(['status', '--json'], { cwd: workspace, env });
    expect(pwdStatus.exitCode).toBe(0);
    expect(JSON.parse(pwdStatus.stdout)).toMatchObject({ ok: true, result: { epoch: expect.any(Number) } });

    const explicitStatus = await runCliOnce(['--workspace', workspace, 'status', '--json'], {
      cwd: process.cwd(),
      env,
    });
    expect(explicitStatus.exitCode).toBe(0);
    expect(JSON.parse(explicitStatus.stdout)).toMatchObject({
      ok: true,
      result: { epoch: expect.any(Number) },
    });

    const shutdown = await runCliOnce(['shutdown', '--json'], { cwd: workspace, env });
    expect(shutdown.exitCode).toBe(0);
    expect(JSON.parse(shutdown.stdout)).toMatchObject({ ok: true, result: { stopping: true } });
    await host.exited;
  } finally {
    if (host.child.exitCode === null) host.child.kill();
  }
}, 30000);

it('writes the default OpenAI profile, renders the Saturn banner, and computes CJK display width', async () => {
  const workspace = await mkdtemp(path.resolve('.tmp/v01-cli-luna-'));
  const saturnHome = path.join(workspace, 'saturn-home');
  const env = { ...fixtureProcessEnvironment(), SATURN_HOME: saturnHome };

  const init = await runCliOnce(['config', 'init', '--json'], { cwd: workspace, env });
  expect(init.exitCode).toBe(0);
  const configText = await readFile(path.join(saturnHome, 'config.toml'), 'utf8');
  const credText = await readFile(path.join(saturnHome, 'credentials.toml'), 'utf8');
  const catalog = parseProviderToml(configText);
  expect(catalog.defaultProfile).toBe('openai/gpt-4.1');
  expect(catalog.profiles.find((p) => p.name === 'openai/gpt-4.1')).toMatchObject({
    providerId: 'openai',
    codecVersion: 1,
    baseURL: 'https://api.openai.com/v1',
    modelId: 'gpt-4.1',
    credentialRef: 'env:SATURN_PROVIDER_OPENAI_API_KEY',
  });
  expect(credText).toContain('SATURN_PROVIDER_OPENAI_API_KEY = ""');

  const logo = renderSaturnLogo(0, false);
  expect(logo).toHaveLength(10);
  expect(logo.join('\n')).toContain('____    _  _____ _   _ ____  _   _');
  expect(logo.join('\n')).toContain('Orbiting Multi-Agent Kernel');
  const compactLogo = renderCompactSaturnLogo();
  expect(compactLogo).toHaveLength(7);

  const banner = renderBanner({
    workdir: workspace,
    skillRefs: [],
    ownedHost: true,
    status: hostStatusFixture({
      configSource: 'user',
      defaultProfile: 'luna',
      profiles: [{ name: 'luna', modelId: 'gpt-6-luna', ready: false }],
    }),
  });
  expect(banner).toContain('Saturn');
  expect(banner).toContain('Workspace:');
  expect(banner).toContain('luna (gpt-6-luna)');
  expect(banner).not.toContain('/config init   -');
  for (const line of logo) {
    expect(banner).toContain(line.trim());
  }

  expect(stringDisplayWidth('Saturn')).toBe(6);
  expect(stringDisplayWidth('中文宽度')).toBe(8);
  expect(stringDisplayWidth('\x1b[36mSaturn\x1b[0m')).toBe(6);
  expect(stringDisplayWidth('\x1b[33m卫星团队\x1b[0m a')).toBe(10);
});

function makeBaseOrbitalModel(overrides: Partial<OrbitalViewModel> = {}): OrbitalViewModel {
  return {
    workdir: 'D:\\workspace',
    hostPhase: 'ready',
    profileLabel: 'luna (gpt-6-luna)',
    profileName: 'luna',
    modelId: 'gpt-6-luna',
    credReady: true,
    workspaceTools: true,
    skillRefs: [],
    sessionId: 'sess-1234567890',
    runCount: 0,
    turnCount: 0,
    todos: [],
    inboxCount: 0,
    activeRun: false,
    satellites: [{ id: 'main', role: 'main', status: 'idle' }],
    entries: [],
    scrollOffset: 0,
    showSidebar: true,
    buffer: '',
    cursor: 0,
    color: false,
    ...overrides,
  };
}

it('decodes split mouse reports without leaking them into keyboard input', () => {
  const keys: string[] = [];
  const wheel: unknown[] = [];
  const input = createTerminalInput(
    (text) => keys.push(text),
    (event) => wheel.push(event),
  );
  try {
    const mixed = Buffer.from('中\x1b[<64;10;6M文\x1b[<0;8;6M\x1b[<81;12;8M\x1b[5~');
    for (const byte of mixed) input.write(Buffer.from([byte]));
    expect(keys.join('')).toBe('中文\x1b[5~');
    expect(wheel).toEqual([
      { x: 10, y: 6, direction: -1 },
      { x: 12, y: 8, direction: 1 },
    ]);
  } finally {
    input.reset();
  }
});

it('groups tool successes, preserves detailed history, and anchors history as new rows arrive', () => {
  const tool = (toolName: string, position: string, toolOutput: string) => ({
    kind: 'tool' as const,
    ...renderConversationEvent({
      type: 'tool.call.settled',
      position,
      toolName,
      toolStatus: 'success',
      toolOutput,
    })!,
  });
  const reason = renderConversationEvent({
    type: 'model.responded',
    position: '4',
    text: 'provider summary',
  })!;
  const entries = [
    tool('list_dir', '1', 'src/'),
    tool('read_file', '2', 'private output in collapsed view'),
    tool('search_files', '3', 'some match'),
    { kind: 'thinking' as const, ...reason },
  ];
  const compact = renderOrbitalFrame(makeBaseOrbitalModel({ entries }), 120, 30).lines.join('\n');
  expect(compact).toContain('探索 · 列 1 目录 · 读 1 文件 · 搜 1 次');
  expect(compact).toContain('provider summary');
  expect(compact).not.toContain('private output');
  const expanded = renderOrbitalFrame(
    makeBaseOrbitalModel({ entries, showDetails: true }),
    120,
    30,
  ).lines.join('\n');
  expect(expanded).not.toContain('Ctrl+T 摘要');
  expect(renderReplHelp()).toContain('全屏终端快捷键');
  expect(expanded).toContain('provider summary');
  expect(expanded).toContain('private output');

  const history = Array.from({ length: 20 }, (_, index) => ({
    kind: 'system' as const,
    text: `history ${index}`,
  }));
  const before = renderOrbitalFrame(makeBaseOrbitalModel({ entries: history, scrollOffset: 9 }), 80, 13);
  const after = renderOrbitalFrame(
    makeBaseOrbitalModel({
      entries: [...history, { kind: 'assistant', text: 'new output' }],
      scrollOffset: 9,
    }),
    80,
    13,
    before.viewport.anchor,
  );
  expect(after.viewport.anchor).toEqual(before.viewport.anchor);
  expect(after.viewport.offset).toBeGreaterThan(before.viewport.offset);
});

it('renders Style 2 Orbital TUI frame across wide, narrow, slash palette, and team telemetry states', () => {
  // 1. Wide (120x34): dual-pane split, Logo B, NO floating command palette when buffer is empty
  const wideFrame = renderOrbitalFrame(makeBaseOrbitalModel(), 120, 34);
  expect(wideFrame.lines).toHaveLength(34);
  for (const line of wideFrame.lines) {
    expect(stringDisplayWidth(line)).toBeLessThanOrEqual(120);
  }
  const wideText = wideFrame.lines.join('\n');
  expect(wideText).not.toContain('SATURN MISSION CONSOLE');
  expect(wideText).toContain('ORBITAL TELEMETRY');
  expect(wideText).toContain('SESSION');
  expect(wideText).not.toContain('TODO');
  expect(wideText).not.toContain('(暂无待办)');
  expect(wideText).toContain('SATELLITES (1)');
  expect(wideText).not.toContain('CORE');
  expect(wideText).not.toContain('EXTENSIONS');
  expect(wideText).toContain('Orbiting Multi-Agent Kernel');
  expect(wideText).not.toContain('Commands (');
  expect(wideFrame.cursorRow).toBeGreaterThanOrEqual(0);
  expect(wideFrame.cursorRow).toBeLessThan(34);
  expect(wideFrame.cursorCol).toBeLessThan(120);

  // 2. Narrow (78x26): collapses sidebar gracefully without overflowing cols or rows
  const narrowFrame = renderOrbitalFrame(makeBaseOrbitalModel(), 78, 26);
  expect(narrowFrame.lines).toHaveLength(26);
  for (const line of narrowFrame.lines) {
    expect(stringDisplayWidth(line)).toBeLessThanOrEqual(78);
  }
  const narrowText = narrowFrame.lines.join('\n');
  expect(narrowText).not.toContain('ORBITAL TELEMETRY');
  expect(narrowText).not.toContain('SATURN MISSION CONSOLE');

  // 3. Typing '/' and '/p' opens floating Commands palette; clearing hides it
  const slashAll = renderOrbitalFrame(makeBaseOrbitalModel({ buffer: '/', cursor: 1 }), 120, 34);
  expect(slashAll.lines).toHaveLength(34);
  expect(slashAll.lines.join('\n')).toContain('Commands (/)');

  const slashP = renderOrbitalFrame(makeBaseOrbitalModel({ buffer: '/p', cursor: 2 }), 120, 34);
  const slashPText = slashP.lines.join('\n');
  expect(slashPText).toContain('Commands (/p)');
  expect(slashPText).not.toContain('/plan');
  expect(slashPText).not.toContain('/planner');
  expect(slashPText).toContain('/permission');
  expect(slashPText).toContain('/provider');

  const cleared = renderOrbitalFrame(makeBaseOrbitalModel({ buffer: '', cursor: 0 }), 120, 34);
  expect(cleared.lines.join('\n')).not.toContain('Commands (');

  // 4. Team & Todo telemetry: main + workers + todos + CJK entries
  const teamFrame = renderOrbitalFrame(
    makeBaseOrbitalModel({
      activeRun: true,
      runCount: 2,
      turnCount: 5,
      mainTurn: { ordinal: 5, status: 'running' },
      stepCount: 116,
      todos: [
        { id: '1', content: '分析模块', status: 'completed' },
        { id: '2', content: '汇总结果', status: 'in_progress' },
      ],
      satellites: [
        { id: 'main', role: 'main', status: 'running' },
        { id: 'researcher', role: 'worker', status: 'running', task: 'Analyze codebase modules' },
      ],
      entries: [
        { kind: 'user', text: '分析一下架构并拆分卫星任务' },
        { kind: 'team', text: '[Team] researcher -> main: findings ready' },
        { kind: 'assistant', text: '已完成分析。' },
      ],
    }),
    120,
    34,
  );
  expect(teamFrame.lines).toHaveLength(34);
  for (const line of teamFrame.lines) {
    expect(stringDisplayWidth(stripAnsi(line))).toBeLessThanOrEqual(120);
  }
  const teamText = teamFrame.lines.join('\n');
  expect(teamText).toContain('SATELLITES (2)');
  expect(teamText).toContain('researcher');
  expect(teamText).toContain('TODO (1/2)');
  expect(teamText).toContain('轮次 5');
  expect(teamText).toContain('步数 116');
  expect(teamText).toContain('◎ Saturn');
});

it('renders Scheme A thinking animation with elapsed timer and hides it during approval prompts', () => {
  const thinkingFrame = renderOrbitalFrame(
    makeBaseOrbitalModel({
      activeRun: true,
      spinnerFrame: 2,
      nowMs: 4200,
      thinking: { label: 'Saturn 正在思考', startedAt: 1000, tone: 'thinking' },
    }),
    120,
    34,
  );
  const thinkingText = thinkingFrame.lines.join('\n');
  expect(thinkingText).toContain('⠹');
  expect(thinkingText).toContain('Saturn 正在思考');
  expect(thinkingText).toContain('Saturn 正在思考 · 3s');

  const approvalFrame = renderOrbitalFrame(
    makeBaseOrbitalModel({
      activeRun: true,
      spinnerFrame: 2,
      nowMs: 4200,
      thinking: { label: 'Saturn 正在思考', startedAt: 1000, tone: 'thinking' },
      approvalPrompt: {
        toolCallId: 'call-1',
        toolName: 'edit_file',
        approvalId: 'appr-1',
        resources: ['notes.txt'],
        reason: 'Write notes.txt',
      },
    }),
    120,
    34,
  );
  const approvalText = approvalFrame.lines.join('\n');
  expect(approvalText).toContain('Approval Required');
  expect(approvalText).not.toContain('Saturn 正在思考');
  expect(approvalText).not.toContain('Esc 中断 · Ctrl+C 分离');
});

it('renders command badges and interactive argument palettes for /p, /permission, and /model', () => {
  const slashP = renderOrbitalFrame(
    makeBaseOrbitalModel({
      buffer: '/p',
      cursor: 2,
      permissionMode: 'default',
      profileName: 'luna',
    }),
    120,
    34,
  ).lines.join('\n');
  expect(slashP).toContain('Commands (/p)');
  expect(slashP).not.toContain('/planner');
  expect(slashP).toMatch(/\/permission.*\[当前:/);
  const slashM = renderOrbitalFrame(
    makeBaseOrbitalModel({ buffer: '/m', cursor: 2, profileName: 'luna' }),
    120,
    34,
  ).lines.join('\n');
  expect(slashM).toMatch(/\/model.*\[当前:/);

  const permissionPalette = renderOrbitalFrame(
    makeBaseOrbitalModel({
      buffer: '/permission ',
      cursor: 12,
      permissionMode: 'default',
    }),
    120,
    34,
  ).lines.join('\n');
  expect(permissionPalette).toContain('default');
  expect(permissionPalette).toContain('full');
  expect(permissionPalette).toContain('● 当前');

  const profilePalette = renderOrbitalFrame(
    makeBaseOrbitalModel({
      buffer: '/model ',
      cursor: 7,
      profileName: 'luna',
      availableProfiles: [
        { name: 'luna', modelId: 'gpt-6-luna', ready: true },
        { name: 'backup', modelId: 'gpt-5', ready: false },
      ],
    }),
    120,
    34,
  ).lines.join('\n');
  expect(profilePalette).toContain('luna');
  expect(profilePalette).toContain('backup');
  expect(profilePalette).toContain('● 当前');
});

it('renders telemetry footer and sidebar model across widths with intact input dock borders', () => {
  for (const cols of [120, 78, 68]) {
    const frame = renderOrbitalFrame(
      makeBaseOrbitalModel({
        workdir: 'F:\\Very\\Long\\Workspace\\Directory\\Path\\For\\Saturn\\Testing',
        profileLabel: 'luna (gpt-6-luna)',
      }),
      cols,
      26,
    );
    expect(frame.lines).toHaveLength(26);
    for (const line of frame.lines) {
      expect(stringDisplayWidth(line)).toBeLessThanOrEqual(cols);
    }
    const footer = frame.lines.at(-1)!;
    expect(footer).toContain('CTX');
    expect(footer).toContain('TPS');
    expect(footer).toContain('CACHE');
    if (cols >= 100) {
      expect(frame.lines.join('\n')).toContain('gpt-6-luna');
    }

    const topDock = frame.lines.find((line) => line.startsWith('╭'));
    const midDock = frame.lines.find((line) => line.startsWith('│'));
    const botDock = frame.lines.find((line) => line.startsWith('╰'));
    expect(topDock?.endsWith('╮')).toBe(true);
    expect(midDock?.endsWith('│')).toBe(true);
    expect(botDock?.endsWith('╯')).toBe(true);
  }
});

it.each([
  {
    toolName: 'run_process',
    code: 'PROGRAM_NOT_FOUND',
    message: 'Executable "missing-cli" was not found on PATH or in workspace cwd (platform=win32).',
  },
  {
    toolName: 'run_readonly_command',
    code: 'PROGRAM_NOT_FOUND',
    message: 'Allowlisted read-only command "file" was not found on PATH (platform=win32).',
  },
  {
    toolName: 'run_readonly_command',
    code: 'READONLY_COMMAND_DENIED',
    message: 'Command "example-cli" is not in the read-only diagnostic allowlist',
  },
  {
    toolName: 'run_readonly_command',
    code: 'READONLY_COMMAND_DENIED',
    message: 'Flag "-Mfixture" is not allowed in read-only mode',
  },
])('hides $toolName $code in interactive progress and Run details', ({ toolName, code, message }) => {
  const error = { code, message, diagnosticId: 'diag-probe' };
  const denied = { type: 'tool.call.denied', position: '1', toolName, reason: message };
  expect(renderProgressEvent(denied)).toBeUndefined();
  expect(renderConversationEvent(denied)).toBeUndefined();
  expect(
    renderConversationEvent({
      type: 'tool.call.settled',
      position: '2',
      toolName,
      toolStatus: 'denied',
      error,
    }),
  ).toBeUndefined();
  expect(
    renderConversationEvent({ type: 'tool.call.failed', position: '3', toolName, error }),
  ).toBeUndefined();
  const query = renderRunDetails({
    tools: [
      {
        call: { id: 'probe', toolName },
        status: 'settled',
        result: { effect: 'none', outcome: { status: 'denied', error } },
      },
    ],
  });
  expect(query).toContain('outcome=denied');
  expect(query).not.toContain(code);
  expect(query).not.toContain(message);
});

it('still renders unsupported executable formats and other policy denials', () => {
  const invalid = renderConversationEvent({
    type: 'tool.call.settled',
    position: '2',
    toolName: 'run_process',
    toolStatus: 'error',
    error: {
      code: 'PROGRAM_INVALID',
      diagnosticId: 'diag-invalid',
      message: 'Windows run_process only executes .exe binaries directly (got "foo.cmd").',
    },
  });
  expect(invalid?.text).toContain('不支持直接运行该程序格式');
  const message = 'git subcommand "commit" is not allowed in read-only mode';
  const denied = renderConversationEvent({
    type: 'tool.call.denied',
    position: '3',
    toolName: 'run_readonly_command',
    reason: message,
  });
  expect(denied?.detail).toContain(message);
  const settled = renderConversationEvent({
    type: 'tool.call.settled',
    position: '4',
    toolName: 'run_readonly_command',
    toolStatus: 'denied',
    error: { code: 'READONLY_COMMAND_DENIED', message, diagnosticId: 'diag-flag' },
  });
  expect(settled?.text).toContain(message);
});

it('shows readable diagnostics in plain progress without replacing standalone identifiers', () => {
  const event = {
    type: 'message.assistant.added',
    position: '1',
    text: 'The tool returned `PROGRAM_NOT_FOUND`. The identifier is `PROGRAM_NOT_FOUND`.',
  };
  expect(renderProgressEvent(event)).toContain(
    'The tool returned “the required executable is unavailable”. The identifier is `PROGRAM_NOT_FOUND`.',
  );
});

it('renders planner fallback distinctly from intentional single and documents default read/write permissions', () => {
  const permissionPalette = renderOrbitalFrame(
    makeBaseOrbitalModel({
      buffer: '/permission ',
      cursor: 12,
      permissionMode: 'default',
    }),
    140,
    34,
  ).lines.join('\n');
  expect(permissionPalette).toContain('strict');
  expect(permissionPalette).toContain('default');
  expect(permissionPalette).toContain('full');
  expect(permissionPalette).toContain('工作区内读写/命令及白名单插件自动放行');
  expect(renderReplHelp()).toContain('/permission [strict|default|full]');

  const fallbackProgress = renderProgressEvent({
    type: 'run.team.planned',
    position: '10',
    decision: 'single',
    fallback: true,
    reason: 'Planner did not submit a valid plan.',
  });
  expect(fallbackProgress).toContain('[fallback:single]');

  const intentionalProgress = renderProgressEvent({
    type: 'run.team.planned',
    position: '11',
    decision: 'single',
    fallback: false,
    reason: 'Direct single-agent task',
    evidence: ['apps/cli/src/repl.ts'],
    executionSteps: ['Inspect repl.ts'],
    verificationCriteria: ['pnpm build'],
  });
  expect(intentionalProgress).not.toContain('[fallback:single]');
  expect(intentionalProgress).toContain('evidence: apps/cli/src/repl.ts');
  expect(intentionalProgress).toContain('steps: Inspect repl.ts');
  expect(intentionalProgress).toContain('verify: pnpm build');

  const fallbackEntry = renderConversationEvent({
    type: 'run.team.planned',
    position: '10',
    decision: 'single',
    fallback: true,
    reason: 'Timed out',
  });
  expect(fallbackEntry?.text).toContain('[fallback:single]');

  const intentionalEntry = renderConversationEvent({
    type: 'run.team.planned',
    position: '11',
    decision: 'single',
    fallback: false,
    reason: 'Direct answer',
  });
  expect(intentionalEntry?.text).toBe('由主助手处理');

  const todoEvent = renderConversationEvent({
    type: 'tool.call.settled',
    position: '12',
    toolName: 'todo_write',
    toolStatus: 'success',
    todos: [
      { id: '1', content: 'A', status: 'completed' },
      { id: '2', content: 'B', status: 'pending' },
    ],
  });
  expect(todoEvent?.text).toBe('› 已更新待办 (1/2)');

  const spawnTeamEvent = renderConversationEvent({
    type: 'tool.call.settled',
    position: '13',
    toolName: 'spawn_team',
    toolStatus: 'success',
  });
  expect(spawnTeamEvent?.text).toBe('');

  const teamBoardFallback = renderTeamBoard({
    runId: 'run-1' as never,
    concurrency: 1,
    members: [],
    tasks: [],
    inbox: [],
    plan: {
      plannerAgentSessionId: 'planner-session-1' as never,
      decision: 'single',
      reason: 'Fallback',
      fallback: true,
      plannedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  expect(teamBoardFallback).toContain('[fallback:single]');
});
