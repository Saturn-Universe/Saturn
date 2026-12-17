#!/usr/bin/env node
import { argumentsFor } from './commands.js';
import { workspaceRoot } from './client.js';
import { ensureHost } from './host-launcher.js';
import { ensureHostWorkspace, sendHostCommand } from './host-command.js';
import { openBoardUrl } from './board-url.js';
import { SATURN_WEB_VERSION } from './version.js';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { startWeb, shutdownWebGateway, webGatewayStatus } from './web-service.js';

const help = `saturn-web [--open] [--host ADDRESS] [--port PORT] [--workspace DIR] [--org-mode] [--public-origin URL]
saturn-web org init --org NAME --admin USER
saturn-web status | shutdown | host start | host shutdown
saturn-web --version
默认启动或复用当前目录的 Host 和 Web 网关。shutdown 仅关闭网关。
使用 --json 输出机器可读结果。`;
const argv = process.argv.slice(2);
const json = argv.includes('--json');
function output(result: unknown, text: string) {
  console.log(json ? JSON.stringify({ ok: true, result }) : text);
}
async function run() {
  const command = argv.filter((a) => a !== '--json').join(' ');
  if (argv.includes('--help') || command === 'help' || command === '-h') return output({ help }, help);
  if (command === '--version' || command === '-v')
    return output({ version: SATURN_WEB_VERSION }, SATURN_WEB_VERSION);
  if (command === 'status') {
    const webGateway = await webGatewayStatus();
    return output({ webGateway }, webGateway.status === 'running' ? webGateway.url : 'Web 网关未运行。');
  }
  if (command === 'shutdown') {
    const webShutdown = await shutdownWebGateway();
    return output({ webShutdown }, webShutdown.alreadyStopped ? 'Web 网关未运行。' : 'Web 网关已关闭。');
  }
  const root = await workspaceRoot(process.cwd());
  const start = async () => {
    await ensureHost(root, { detach: true });
    await ensureHostWorkspace(root);
  };
  if (command === 'host start') {
    await start();
    return output({ started: true }, 'Host 已就绪。');
  }
  if (command === 'host shutdown') {
    await sendHostCommand(root, { type: 'host.shutdown' });
    return output({ stopped: true }, 'Host 正在关闭。');
  }
  const args = argumentsFor(['web', ...argv]);
  const result = await startWeb(root, args, start);
  if (result.webOrgInit) {
    const { username, password } = result.webOrgInit;
    return output(result, '管理员 ' + username + '\n一次性初始密码 ' + password);
  }
  if (!result.webLogin) throw new UsageError(help);
  output(result, result.webLogin.url);
  if (args.values.open && !(await openBoardUrl(result.webLogin.url)))
    console.error('无法打开默认浏览器，请使用输出的登录链接。');
}
run().catch((error: unknown) => {
  const code = error instanceof CliError ? error.code : 'WEB_LAUNCH_FAILED';
  const message = error instanceof CommandError ? error.detail : code + '，请查看 saturn-web --help';
  if (json) console.log(JSON.stringify({ ok: false, error: { code, message } }));
  else console.error(message);
  process.exitCode = code === 'USAGE' ? 2 : 1;
});
