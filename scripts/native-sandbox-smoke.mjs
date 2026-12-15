// Opt-in OS test, independent of model credentials, Docker, and the user's project.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createSandboxManager } from '../apps/runtime-host/dist/sandbox-manager.js';
import { createWorkspaceTools } from '../packages/tools/dist/index.js';
import { workspaceDataDir } from '../packages/storage/dist/workspace-paths.js';
import { listDeliveries, verifyDelivery } from '../packages/storage/dist/deliverables.js';

const files = Number(process.argv[2] ?? 101);
if (!Number.isSafeInteger(files) || files < 1 || files > 10000)
  throw new Error('Expected a sample size of 1 to 10000 files');
const temp = await mkdtemp(path.join(await realpath(os.tmpdir()), 'saturn-native-test-'));
const root = path.join(temp, 'example');
process.env.SATURN_HOME = path.join(temp, 'home');
process.env.SATURN_TEST_PRIVATE_CANARY = 'not-for-child';
const win = process.platform === 'win32';
const target = { runId: 'test-run', agentSessionId: 'main' };
const config = {
  root,
  mode: { ref: 'fixture@1', sandbox: { backend: 'auto', scope: 'per_run_and_worker', network: 'none' } },
  logger: console,
};
const timings = {};
await mkdir(root);
let manager = createSandboxManager(config);
const action = async (name, fn) => {
  const start = performance.now();
  const result = await fn();
  timings[name] = Math.round(performance.now() - start);
  return result;
};
function bindings(phase2 = true) {
  const tools = createWorkspaceTools(root, false, {
    phase2,
    executionBackend: manager.executionBackend,
    ...(!phase2 ? { compactFiles: true } : {}),
  });
  return async (name, input, agent = target) => {
    const { handler } = tools.find((t) => t.definition.name === name);
    const ctx = {
      ...agent,
      agentId: agent.agentSessionId,
      workingDirectory: root,
      sessionId: 's',
      workspaceId: 'w',
      signal: AbortSignal.timeout(15000),
      executionKey: crypto.randomUUID(),
      attemptId: 'a',
      fileSnapshots: new Map(),
    };
    const resources = await handler.resolveResources(input, root, ctx);
    const result = await handler.invoke(input, { ...ctx, resources });
    assert.equal(result.outcome.status, 'success', JSON.stringify(result.outcome).slice(0, 500));
    return result.outcome;
  };
}
try {
  await writeFile(path.join(root, '.env'), 'not-for-child');
  await writeFile(path.join(root, 'input.txt'), 'hello');
  for (let i = 0; i < files - 1; i++)
    await writeFile(path.join(root, 'input-' + i + '.txt'), 'x'.repeat(4096));
  await action('activate', () => manager.activate());
  assert.equal(manager.status().backend, 'native');
  await action('snapshot', () => manager.ensureMainSandbox('test-run', 'main', 's'));
  const call = bindings();
  const sandbox = manager.executionBackend.resolveContext(root, target).effectiveRoot;
  await assert.rejects(access(path.join(sandbox, '.env')));
  await assert.rejects(call('read_file', { path: '../input.txt' }));
  await assert.rejects(call('read_file', { path: 'input.txt' }, { ...target, runId: 'unrelated' }));
  const command = win
    ? 'if ($env:SATURN_TEST_PRIVATE_CANARY) {exit 6}; Get-Content input.txt | Set-Content -Encoding ascii answer.txt; Get-Content answer.txt'
    : 'test -z "$SATURN_TEST_PRIVATE_CANARY" && cat input.txt >answer.txt && cat answer.txt';
  const out = await action('shell', () => call('shell', { command, description: 'Copy a test document' }));
  assert.match(JSON.stringify(out), /hello/);
  assert.match(JSON.stringify(await call('read_file', { path: 'answer.txt' })), /hello/);
  await assert.rejects(access(path.join(root, 'answer.txt')));
  assert.match(JSON.stringify(await call('read_file', { path: '/workspace/answer.txt' })), /hello/);
  if (win && process.argv.includes('--compat')) {
    const matrix = {};
    const direct = (program, args, timeout = 7000) => {
      const launch = manager.executionBackend.wrapStartProcess({ program, args, cwd: sandbox }, target);
      return execFileSync(launch.program, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        encoding: 'utf8',
        windowsHide: true,
        timeout,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    };
    for (const name of ['git', 'node', 'python', 'powershell']) {
      try {
        const bin = execFileSync('where.exe', [name + '.exe'], { encoding: 'utf8', windowsHide: true }).split(
          /\r?\n/,
        )[0];
        const args =
          name === 'powershell' ? "-NoProfile -NonInteractive -Command 'Write-Output ps-ok'" : '--version';
        try {
          const out = direct(
            bin,
            name === 'powershell'
              ? ['-NoProfile', '-NonInteractive', '-Command', 'Write-Output ps-ok']
              : ['--version'],
          );
          matrix[name + 'Direct'] = /git version|Python 3|v\d+\.\d+|ps-ok/.test(out);
        } catch {
          matrix[name + 'Direct'] = false;
        }
        const result = await call('shell', {
          command: "& '" + bin.replaceAll("'", "''") + "' " + args,
          description: 'Check version in native view',
        });
        matrix[name] = /git version|Python 3|v\d+\.\d+|ps-ok/.test(JSON.stringify(result));
      } catch {
        matrix[name] = false;
      }
    }
    console.log('Windows compatibility', matrix);
    const cmd = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const launch = manager.executionBackend.wrapStartProcess(
      {
        program: cmd,
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "[IO.File]::WriteAllText('started.flag','ok');Start-Sleep -Seconds 3;[IO.File]::WriteAllText('late.flag','late')",
        ],
        cwd: sandbox,
      },
      target,
    );
    const { spawn } = await import('node:child_process');
    const child = spawn(launch.program, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      windowsHide: true,
      stdio: 'pipe',
    });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    try {
      for (let i = 0; i < 200; i++) {
        if (
          await access(path.join(sandbox, 'started.flag')).then(
            () => true,
            () => false,
          )
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await access(path.join(sandbox, 'started.flag'));
    } finally {
      child.kill();
      await closed;
    }
    await new Promise((resolve) => setTimeout(resolve, 3300));
    await assert.rejects(access(path.join(sandbox, 'late.flag')));
    await rm(path.join(sandbox, 'started.flag'));
    const { createServer } = await import('node:net');
    let accepted = false;
    const server = createServer((socket) => {
      accepted = true;
      socket.destroy();
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const check = await call('shell', {
        command:
          "$c=New-Object Net.Sockets.TcpClient; try {if($c.ConnectAsync('127.0.0.1'," +
          server.address().port +
          ").Wait(1200) -and $c.Connected){Write-Output 'allowed'}else{Write-Output 'blocked'}} catch {Write-Output 'blocked'} finally {$c.Dispose()}",
        description: 'Check private loopback isolation',
      });
      assert.match(JSON.stringify(check), /blocked/);
      assert.equal(accepted, false);
    } finally {
      server.close();
    }
  }
  const compact = bindings(false);
  const managed = await action('managed', () =>
    compact('shell', {
      command: win ? 'Get-Content answer.txt' : 'cat answer.txt',
      description: 'Read output',
      yield_ms: 5000,
    }),
  );
  assert.match(JSON.stringify(managed), /hello/);
  await manager.dispose();
  manager = createSandboxManager(config);
  await manager.activate();
  await action('resume', () => manager.ensureMainSandbox('test-run', 'main', 's'));
  assert.match(JSON.stringify(await bindings()('read_file', { path: 'answer.txt' })), /hello/);
  const w = { ...target, agentSessionId: 'worker' };
  await manager.ensureWorkerSandbox({ ...w, memberId: 'other', sessionId: 's', sandboxProfile: 'readonly' });
  const readOnly = bindings();
  await assert.rejects(readOnly('write_file', { path: 'no.txt', content: 'value' }, w));
  const cmd = win ? 'Set-Content -Path no.txt -Value bad -ErrorAction Stop' : 'echo no >no.txt';
  assert.match(JSON.stringify(await readOnly('read_file', { path: 'input.txt' }, w)), /hello/);
  await assert.rejects(
    access(path.join(manager.executionBackend.resolveContext(root, w).effectiveRoot, 'answer.txt')),
  );
  const denied = await readOnly('shell', { command: cmd, description: 'Test read only mount' }, w);
  assert.match(JSON.stringify(denied), /denied|read-only|unauthorized|权限|拒绝/i);
  await assert.rejects(
    access(path.join(manager.executionBackend.resolveContext(root, w).effectiveRoot, 'no.txt')),
  );
  const scoped = {
    ...target,
    agentSessionId: 'scoped',
    sessionId: 's',
    memberId: 'scoped',
    sandboxProfile: 'readonly',
    parentAgentSessionId: 'main',
  };
  await assert.rejects(manager.ensureWorkerSandbox({ ...scoped, workSubpath: 'missing' }));
  await assert.rejects(access(path.join(root, 'missing')));
  await mkdir(path.join(root, 'assigned'));
  await writeFile(path.join(root, 'assigned', 'source.txt'), 'worker only');
  await manager.ensureWorkerSandbox({ ...scoped, workSubpath: 'assigned' });
  assert.match(JSON.stringify(await readOnly('read_file', { path: 'source.txt' }, scoped)), /worker only/);
  await assert.rejects(readOnly('read_file', { path: 'input.txt' }, scoped));
  await assert.rejects(
    manager.ensureWorkerSandbox({
      ...scoped,
      agentSessionId: 'other',
      parentAgentSessionId: 'scoped',
      workSubpath: 'different',
    }),
  );
  await manager.teardownWorker('test-run', 'scoped', 'completed');
  await action('publish', () => manager.teardownRun('test-run', 'cancelled'));
  const data = workspaceDataDir(root);
  const receipts = await Array.fromAsync(listDeliveries(data));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'cancelled');
  assert.deepEqual(
    receipts[0].files.map((f) => f.name),
    ['answer.txt'],
  );
  const dest = path.join(temp, 'export');
  await verifyDelivery(data, receipts[0].id, dest);
  assert.equal((await readFile(path.join(dest, 'answer.txt'), 'utf8')).trim(), 'hello');
  const cli = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../apps/cli/dist/index.js', import.meta.url)),
          '-C',
          root,
          'artifacts',
          ...args,
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      ),
    ).result;
  assert.equal(cli('list', '--session', 's').items[0].id, receipts[0].id);
  assert.equal(cli('usage').objects, 1);
  assert.equal(cli('inventory').length, 0);
  assert.equal(cli('verify', receipts[0].id).files[0].name, 'answer.txt');
  cli('export', receipts[0].id, '--to', 'recovered');
  assert.equal((await readFile(path.join(root, 'recovered', 'answer.txt'), 'utf8')).trim(), 'hello');
  // The working copy must survive even if its index is lost before teardown.
  const recovery = { runId: 'damaged-index', agentSessionId: 'other-main' };
  await manager.ensureMainSandbox(recovery.runId, recovery.agentSessionId, 's');
  const copy = manager.executionBackend.resolveContext(root, recovery).effectiveRoot;
  await writeFile(path.join(copy, 'result.txt'), 'preserve me');
  await writeFile(path.join(path.dirname(copy), 'inputs.json'), 'invalid index');
  await assert.rejects(manager.teardownRun(recovery.runId, 'failed'), { code: 'ARTIFACT_SAVE_FAILED' });
  assert.equal(await readFile(path.join(copy, 'result.txt'), 'utf8'), 'preserve me');
  const pending = cli('inventory', '--session', 's')[0];
  assert.equal(pending.state, 'pending');
  assert.equal(cli('inventory', '--session', 'another').length, 0);
  assert.equal(
    cli('inventory', '--run', recovery.runId, '--member', pending.memberId)[0].copyId,
    pending.copyId,
  );
  assert.equal(cli('inventory', '--member', 'unrelated').length, 0);
  assert.equal(cli('inventory', '--run', 'unrelated').length, 0);
  cli(
    'recover',
    pending.copyId,
    '--session',
    's',
    '--run',
    recovery.runId,
    '--member',
    pending.memberId,
    '--file',
    'result.txt',
    '--to',
    'rescue',
  );
  assert.equal(await readFile(path.join(root, 'rescue', 'result.txt'), 'utf8'), 'preserve me');
  assert.equal(cli('inventory')[0].state, 'pending');
  const details = cli('inventory', '--details')[0];
  assert.ok(details.retryable && details.bytes > 0);
  const selected = cli('save', pending.copyId, '--file', 'result.txt');
  assert.equal(cli('verify', selected.receipt).files[0].name, 'result.txt');
  assert.equal(cli('inventory')[0].state, 'pending');
  const preview = cli('discard', pending.copyId);
  assert.equal(preview.preview, true);
  assert.equal(await readFile(path.join(copy, 'result.txt'), 'utf8'), 'preserve me');
  assert.equal(cli('discard', pending.copyId, '--confirm', pending.copyId).discarded, true);
  assert.equal(cli('inventory')[0].state, 'missing');
  console.log({
    platform: process.platform,
    timings,
    fixture: files + ' files',
    rss: process.resourceUsage().maxRSS,
  });
} finally {
  await manager.dispose();
  await rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
