// Concurrent taskkill /T calls can take over 3s on Windows. Reserve time for
// child exit, journal flush and the IPC reply inside shell's 5s abort grace.
export const windowsStopReplyMs = 4650;
const windowsTreeKillMs = windowsStopReplyMs - 550;

// Run the same supervisor from source tests and packaged builds.
export const processWorkerSource = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const filename = process.argv[1];
const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
const limit = 256 * 1024;
let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0);
let stdoutOffset = 0, stderrOffset = 0;
let child, stopping, timer, completion, shuttingDown = false;
let capture, pendingWrite, dirty = false;
const sockets = new Set();
const appliedWrites = new Map();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let stopWindowsTree;
function currentRecord() {
  return {
    ...record, stdout: stdout.toString('base64'), stderr: stderr.toString('base64'),
    stdoutOffset, stderrOffset, updatedAt: Date.now(),
  };
}
function noteError(phase, error) {
  if (record.supervisorError && phase.startsWith('publish-')) return;
  record.supervisorError = {
    phase, name: error?.name || 'Error', message: String(error?.message || error).slice(0, 1024),
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
  };
}
async function publish(target, snapshot) {
  const temporary = filename + '.' + process.pid + '.tmp';
  const body = JSON.stringify(snapshot);
  let staged = false;
  try {
    for (const delay of [25, 75, 150, 0]) {
      try {
        if (!staged) {
          if (snapshot.status === 'running') {
            await fs.promises.writeFile(temporary, body, { mode: 0o600 });
          } else {
            const handle = await fs.promises.open(temporary, 'w', 0o600);
            try {
              await handle.writeFile(body);
              await handle.sync();
            } finally {
              await handle.close();
            }
          }
          staged = true;
        }
        await fs.promises.rename(temporary, target);
        return;
      } catch (error) {
        if (!delay || !['EACCES', 'EBUSY', 'EPERM', 'EAGAIN'].includes(error.code)) throw error;
        await sleep(delay);
      }
    }
  } finally {
    await fs.promises.unlink(temporary).catch(() => {});
  }
}
function persist() {
  dirty = true;
  pendingWrite ??= (async () => {
    let saved = false;
    try {
      while (dirty) {
        dirty = false;
        const snapshot = currentRecord();
        try {
          await publish(filename, snapshot);
          saved = true;
        } catch (error) {
          noteError('publish-record', error);
          saved = false;
          if (snapshot.status === 'exited' || snapshot.status === 'unknown') {
            // A reader or antivirus can hold the old Windows file open.
            // Publish the terminal result alongside it without replacing that file.
            try {
              await publish(filename + '.result', { ...snapshot, supervisorError: record.supervisorError });
              saved = true;
            } catch (fallbackError) {
              noteError('publish-result', fallbackError);
            }
          }
        }
      }
      return saved;
    } finally {
      pendingWrite = undefined;
    }
  })();
  return pendingWrite;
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
      child.stdout.resume(); child.stderr.resume();
    });
  }
  void persist();
}
function finish(status, outputComplete) {
  if (completion) return completion;
  clearTimeout(timer);
  completion = (async () => {
    record.outputComplete = outputComplete && record.outputComplete !== false;
    try {
      if (capture) record.capturedOutput = await capture.finish();
    } catch (error) {
      record.outputComplete = false;
      noteError('finish-output', error);
    }
    record.status = status;
    await persist();
    setTimeout(shutdown, 100);
    return currentRecord();
  })();
  return completion;
}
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
  if (completion) return completion;
  if (!child) {
    shuttingDown = true;
    record.stopReason = reason;
    record.terminationConfirmed = true;
    return finish('exited', true);
  }
  stopping = (async () => {
    record.stopReason = reason;
    if (child.exitCode !== null || child.signalCode !== null) record.exitedBeforeStop = true;
    let stopCommandConfirmed = true;
    if (record.stopCommand) {
      stopCommandConfirmed = await runStopCommand(record.stopCommand);
      for (let i = 0; i < 15 && child.exitCode === null && child.signalCode === null; i++) await sleep(20);
    }
    let confirmed = false;
    if (process.platform === 'win32') {
      if (stopWindowsTree) {
        confirmed = await stopWindowsTree().catch(() => false);
        if (!confirmed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } else if (child.exitCode !== null || child.signalCode !== null) {
        confirmed = true;
      } else {
        // taskkill owns Windows descendants. It cannot prove termination inside WSL.
        confirmed = await new Promise(resolve => {
          const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          const timeout = setTimeout(() => { killer.kill(); resolve(false); }, ${windowsTreeKillMs});
          killer.once('error', () => { clearTimeout(timeout); resolve(false); });
          killer.once('close', code => { clearTimeout(timeout); resolve(code === 0); });
        });
        if (!confirmed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      if (!record.stopCommand && path.basename(record.program).toLowerCase() === 'wsl.exe') confirmed = false;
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
    // A descendant can keep inherited pipes open; this must not claim it exited.
    child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy();
    return finish(confirmed ? 'exited' : 'unknown', record.outputComplete === true);
  })();
  return stopping;
}
function shutdown() { for (const socket of sockets) socket.end(); server.close(); }
const server = net.createServer(socket => {
  socket.setEncoding('utf8');
  sockets.add(socket); socket.on('close', () => sockets.delete(socket));
  // An interrupted Host request only owns this connection.
  socket.on('error', () => socket.destroy());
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
          if (completion || stopping || !child || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('Process stdin is closed');
          // Reserve before awaiting a stream callback: concurrent retries share it.
          const operation = (async () => {
            if (request.input) await new Promise((resolve, reject) => child.stdin.write(request.input, error => error ? reject(error) : resolve()));
            if (request.eof) await new Promise((resolve, reject) => child.stdin.end(error => error ? reject(error) : resolve()));
            (record.stdinApplied ??= []).push(createHash('sha256').update(request.executionKey).digest('hex'));
            if (!await persist()) throw new Error('Process input acknowledgement could not be saved');
          })();
          appliedWrites.set(request.executionKey, { fingerprint, operation });
          await operation;
        }
      }
      if (completion) await completion;
      socket.end(JSON.stringify({ token: record.token, record: currentRecord() }) + '\n');
    })().catch(error => socket.end(JSON.stringify({ token: record.token, error: error.message }) + '\n'));
  });
});
function failStart(error) {
  record.startError = error.message;
  record.terminationConfirmed = true;
  return finish('exited', true);
}
function emergencyStop(phase, error) {
  if (shuttingDown) return;
  shuttingDown = true;
  noteError(phase, error);
  const result = child ? stop('supervisor-shutdown') : failStart(error);
  void result.then(persist, persist).finally(() => process.exit(1));
}
server.on('error', error => emergencyStop('supervisor-listener', error));
process.on('SIGTERM', () => emergencyStop('supervisor-signal', new Error('SIGTERM')));
process.on('SIGINT', () => emergencyStop('supervisor-signal', new Error('SIGINT')));
process.on('uncaughtException', error => emergencyStop('supervisor-exception', error));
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
async function launch() {
  record.port = server.address().port;
  record.supervisorPid = process.pid;
  if (!(await persist())) return failStart(new Error('Could not publish the process supervisor endpoint'));
  if (shuttingDown) return;
  if (process.platform === 'win32' && !record.nativeWorkspace) {
    const { createWindowsJob } = await import(process.argv[3]);
    if (shuttingDown) return;
    const job = createWindowsJob();
    if (job?.assign()) stopWindowsTree = job.stop;
    else job?.close();
  }
  try {
    child = spawn(record.program, record.args, { cwd: record.cwd, env: record.env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    return failStart(error);
  }
  child.stdin.on('error', () => {});
  const outputError = error => {
    record.outputComplete = false;
    noteError('collect-output', error);
    void persist();
  };
  child.stdout.on('error', outputError);
  child.stderr.on('error', outputError);
  child.stdout.on('data', chunk => collect('stdout', chunk));
  child.stderr.on('data', chunk => collect('stderr', chunk));
  child.once('spawn', () => { record.pid = child.pid; record.status = 'running'; void persist(); });
  child.on('error', error => {
    if (record.pid) emergencyStop('supervisor-child', error);
    else void failStart(error);
  });
  child.once('exit', (code, signal) => {
    record.exitCode = code; record.signal = signal;
    if (!stopping) record.exitedBeforeStop = true;
    void persist();
  });
  child.once('close', () => {
    if (stopping || completion) return;
    if (process.platform !== 'win32' && groupAlive()) {
      // A direct child may leave same-group descendants with closed pipes.
      // Retain ownership and the hard deadline until that group is stopped.
      record.outputComplete = true;
      void persist(); return;
    }
    // Only our isolated runners own the whole job or PID namespace. A generic
    // Host child may leave detached grandchildren. Runner failures remain unconfirmed.
    record.terminationConfirmed = !!record.nativeWorkspace && record.exitCode !== null && record.exitCode !== 125 && !record.signal;
    void finish('exited', true);
  });
  scheduleDeadline();
}
void startCapture.then(
  () => server.listen(0, '127.0.0.1', () => {
    void launch().catch(error => emergencyStop('supervisor-launch', error));
  }),
  error => { void failStart(error); },
);
`;
