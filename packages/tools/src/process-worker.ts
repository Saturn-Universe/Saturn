// Run the same supervisor from source tests and packaged builds.
export const processWorkerSource = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const filename = process.argv[1];
const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
const limit = 256 * 1024;
let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0);
let stdoutOffset = 0, stderrOffset = 0;
let child, stopping, timer, finished = false;
let capture, captureResult;
const sockets = new Set();
const appliedWrites = new Map();
function persist() {
  record.stdout = stdout.toString('base64'); record.stderr = stderr.toString('base64');
  record.stdoutOffset = stdoutOffset; record.stderrOffset = stderrOffset;
  record.updatedAt = Date.now();
  const temporary = filename + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(temporary, filename);
}
function collect(stream, chunk) {
  if (stream === 'stdout') {
    stdout = Buffer.concat([stdout, chunk]);
    if (stdout.length > limit) { stdoutOffset += stdout.length - limit; stdout = stdout.subarray(-limit); }
  } else {
    stderr = Buffer.concat([stderr, chunk]);
    if (stderr.length > limit) { stderrOffset += stderr.length - limit; stderr = stderr.subarray(-limit); }
  }
  const write = capture?.append(chunk, stream === 'stdout' ? 0 : 1);
  if (write) {
    child.stdout.pause(); child.stderr.pause();
    void write.then(() => {
      if (capture.outputLimitExceeded) void stop('output_limit');
      else { child.stdout.resume(); child.stderr.resume(); }
    });
  }
  persist();
}
function finishCapture() {
  if (capture) captureResult ??= capture.finish().then(value => { record.capturedOutput = value; });
  return captureResult;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function groupAlive() {
  try { process.kill(-child.pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function runStopCommand(cmd) {
  const timeoutMs = cmd.timeoutMs || 6000;
  return new Promise(resolve => {
    let settled = false;
    let helper;
    try {
      helper = spawn(cmd.program, [...(cmd.args || [])], {
        cwd: cmd.cwd || process.cwd(),
        env: cmd.env || record.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch {
      resolve(false);
      return;
    }
    const errChunks = [];
    let errBytes = 0;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(stopTimer);
      resolve(ok);
    };
    const stopTimer = setTimeout(() => {
      try { helper.kill('SIGKILL'); } catch {}
      finish(false);
    }, timeoutMs);
    if (helper.stderr) {
      helper.stderr.on('data', chunk => {
        if (errBytes < 4096) {
          const slice = chunk.subarray(0, 4096 - errBytes);
          errChunks.push(slice);
          errBytes += slice.length;
        }
      });
    }
    helper.once('error', () => finish(false));
    helper.once('close', code => {
      const stderr = Buffer.concat(errChunks).toString('utf8');
      finish(code === 0 || /no such container|is not running/i.test(stderr));
    });
  });
}
async function stop(reason) {
  if (stopping) return stopping;
  if (finished) { await captureResult; return record; }
  stopping = (async () => {
    record.stopReason = reason;
    let stopCommandConfirmed = true;
    if (record.stopCommand) {
      stopCommandConfirmed = await runStopCommand(record.stopCommand);
      for (let i = 0; i < 15 && child.exitCode === null && child.signalCode === null; i++) await sleep(20);
    }
    let confirmed = false;
    if (process.platform === 'win32') {
      if (child.exitCode !== null || child.signalCode !== null) {
        confirmed = true;
      } else {
        // taskkill owns Windows descendants. It cannot prove termination inside WSL.
        confirmed = await new Promise(resolve => {
          const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          const timeout = setTimeout(() => { killer.kill(); resolve(false); }, 3000);
          killer.once('error', () => { clearTimeout(timeout); resolve(false); });
          killer.once('close', code => { clearTimeout(timeout); resolve(code === 0); });
        });
        if (!record.stopCommand && path.basename(record.program).toLowerCase() === 'wsl.exe') confirmed = false;
        if (!confirmed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    } else {
      if ((child.exitCode === null && child.signalCode === null) || groupAlive()) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') record.stopError = error.message; }
        for (let i = 0; i < 40 && groupAlive(); i++) await sleep(20);
      }
      confirmed = !groupAlive();
    }
    for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await sleep(10);
    confirmed = stopCommandConfirmed && confirmed && (child.exitCode !== null || child.signalCode !== null);
    record.terminationConfirmed = confirmed;
    record.exitCode = child.exitCode; record.signal = child.signalCode;
    finished = true; clearTimeout(timer);
    // A descendant can keep inherited pipes open; this must not claim it exited.
    child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy();
    await finishCapture();
    record.status = confirmed ? 'exited' : 'unknown';
    persist();
    setTimeout(shutdown, 100);
    return record;
  })();
  return stopping;
}
function shutdown() { for (const socket of sockets) socket.end(); server.close(); }
const server = net.createServer(socket => {
  socket.setEncoding('utf8');
  sockets.add(socket); socket.on('close', () => sockets.delete(socket));
  socket.setTimeout(5000, () => socket.destroy());
  let data = '';
  socket.on('data', chunk => {
    data += chunk.toString('utf8');
    if (Buffer.byteLength(data) > 96 * 1024) { socket.destroy(); return; }
    if (!data.includes('\n')) return;
    socket.pause();
    (async () => {
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      if (request.token !== record.token || request.processId !== record.processId) { socket.destroy(); return; }
      if (request.action === 'stop') { socket.setTimeout(0); await stop('requested'); }
      else if (request.action === 'write') {
        const fingerprint = JSON.stringify([request.input, request.eof]);
        const prior = appliedWrites.get(request.executionKey);
        if (prior && prior.fingerprint !== fingerprint) throw new Error('Execution key input changed');
        if (prior) await prior.operation;
        else {
          if (appliedWrites.size >= 2048) throw new Error('Process input operation limit reached');
          if (finished || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('Process stdin is closed');
          // Reserve before awaiting a stream callback: concurrent retries share it.
          const operation = (async () => {
            if (request.input) await new Promise((resolve, reject) => child.stdin.write(request.input, error => error ? reject(error) : resolve()));
            if (request.eof) child.stdin.end();
          })();
          appliedWrites.set(request.executionKey, { fingerprint, operation });
          await operation;
        }
      }
      // Reads observe the state already persisted by lifecycle/output events.
      // Avoid blocking the supervisor on redundant synchronous disk writes.
      if (request.action !== 'read') persist();
      socket.end(JSON.stringify({ token: record.token, record }) + '\n');
    })().catch(error => socket.end(JSON.stringify({ token: record.token, error: error.message }) + '\n'));
  });
});
server.on('error', () => process.exit(1));
const emergencyStop = () => { if (child) void stop('supervisor-shutdown').finally(() => process.exit(1)); else process.exit(1); };
process.on('SIGTERM', emergencyStop);
process.on('SIGINT', emergencyStop);
process.on('uncaughtException', emergencyStop);
const startCapture = record.outputCapture
  ? import(process.argv[2]).then(({ ProcessOutput }) => {
      capture = new ProcessOutput(record.outputCapture.root, record.outputCapture.key);
    })
  : Promise.resolve();
function scheduleDeadline() {
  if (record.deadlineAt === null) return;
  const remaining = record.deadlineAt - Date.now();
  if (remaining <= 0) void stop('deadline');
  else timer = setTimeout(scheduleDeadline, Math.min(remaining, 2147483647));
}
void startCapture.then(() => server.listen(0, '127.0.0.1', () => {
  record.port = server.address().port;
  record.supervisorPid = process.pid;
  try {
    child = spawn(record.program, record.args, { cwd: record.cwd, env: record.env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    record.status = 'exited'; record.startError = error.message; record.terminationConfirmed = true; persist(); shutdown(); return;
  }
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => collect('stdout', chunk));
  child.stderr.on('data', chunk => collect('stderr', chunk));
  child.once('spawn', () => { record.pid = child.pid; record.status = 'running'; persist(); });
  child.once('error', error => { record.status = 'exited'; record.startError = error.message; record.terminationConfirmed = true; finished = true; clearTimeout(timer); persist(); shutdown(); });
  child.once('close', async (code, signal) => {
    if (stopping || finished) return;
    if (process.platform !== 'win32' && groupAlive()) {
      // A direct child may leave same-group descendants with closed pipes.
      // Retain ownership and the hard deadline until that group is stopped.
      record.exitCode = code; record.signal = signal; record.directExited = true;
      persist(); return;
    }
    finished = true; clearTimeout(timer);
    await finishCapture();
    record.status = 'exited'; record.exitCode = code; record.signal = signal;
    // Normal completion proves the direct process exited, not detached grandchildren.
    record.terminationConfirmed = false;
    persist(); setTimeout(shutdown, 100);
  });
  persist();
  scheduleDeadline();
})).catch(error => {
  record.status = 'exited'; record.startError = error.message; record.terminationConfirmed = true;
  persist();
});
`;
