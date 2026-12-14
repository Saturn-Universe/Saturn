import { fork } from 'node:child_process';
import { saturnHomeDir } from '@saturn-universe/protocol';
import { commandInput, commandMessage, type CommandInput, type PluginPrompt } from './plugin-command-wire.js';
export type { PluginPrompt } from './plugin-command-wire.js';

// TUI-only IPC. Never expose a plugin invocation over the remote Host API.
export function executePluginCommand(
  input: CommandInput,
  prompt: (request: PluginPrompt) => Promise<string | null>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const data = commandInput.parse(input);
  const env: NodeJS.ProcessEnv = { SATURN_HOME: saturnHomeDir() };
  for (const key of [
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LOCALAPPDATA',
    'APPDATA',
    'LANG',
    'PATH',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise<void>((resolve, reject) => {
    const child = fork(new URL('./plugin-command-worker.js', import.meta.url), [], {
      execArgv: [],
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let finished = false,
      pending = false;
    let timer: ReturnType<typeof setTimeout>;
    function abort() {
      finish(new Error('插件命令已取消'));
    }
    function timeout() {
      finish(new Error('插件命令超时，请确认操作结果'));
    }
    function failed() {
      finish(new Error('插件命令不可用，请检查 Mode 安装和配置'));
    }
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      child.kill('SIGKILL');
      if (error) reject(error);
      else resolve();
    }
    signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(timeout, 15000);
    child.on('exit', failed);
    child.on('error', failed);
    child.on('message', (message) => {
      if (finished) return;
      const result = commandMessage.safeParse(message);
      if (!result.success || pending) return failed();
      const request = result.data;
      if (request.kind === 'done') return finish();
      if (request.kind === 'error') return failed();
      pending = true;
      clearTimeout(timer);
      void Promise.resolve()
        .then(() => prompt(request))
        .then((answer) => {
          if (finished) return;
          pending = false;
          // A progress notification can precede a long local operation such as rebuilding an index.
          timer = setTimeout(timeout, request.kind === 'notify' ? 300000 : 30000);
          child.send(answer ?? false);
        })
        .catch(failed);
    });
    child.send(data);
  });
}
