import { createInterface } from 'node:readline';
import { UsageError } from './cli-diagnostics.js';
import { terminalPrompt, pickAction } from './menu.js';
import { listMcpServersInfo, runMcpCommand } from './mcp-cli.js';
import { runProviderCommand } from './provider.js';
import { runConfigCommand } from './config-cli.js';
import { listDiscoveredSkillsCli, runSkillCommand } from './skill-cli.js';
import { runSandboxCommand } from './sandbox-cli.js';
import { syncUserConfigDefaults } from './user-config.js';

async function field(label: string) {
  const prompt = terminalPrompt(process.stdin, process.stdout);
  try {
    return await prompt.question(label);
  } finally {
    prompt.close();
  }
}

export async function readMcpJsonInput(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const reader = createInterface({ input, output, historySize: 0 });
  reader.on('SIGINT', () => reader.close());
  output.write('JSON（可粘贴多行，完整后按 Enter 提交。单独输入 . 检查未完成的输入）\n');
  let json = '';
  try {
    for await (const line of reader) {
      if (line.trim() === '.') return json;
      json += line + '\n';
      try {
        JSON.parse(json);
        return json;
      } catch {
        // Continue collecting lines until the JSON is complete or submitted.
      }
    }
    throw new UsageError('已取消 MCP 导入。');
  } finally {
    reader.close();
  }
}

export async function manageSettings(group: string, root: string) {
  switch (group) {
    case 'provider':
      return runProviderCommand([], { root });
    case 'config': {
      const choice = await pickAction('Saturn 设置', [
        '查看当前设置',
        '检查设置',
        '管理 AI 服务',
        '修改默认审批设置',
        '返回',
      ]);
      if (choice === 2) return runProviderCommand([], { root });
      if (choice === 3) {
        const mode = await pickAction('工具审批', ['严格审批', '默认审批', '返回']);
        if (mode < 2) {
          const saved = await syncUserConfigDefaults(
            { permissionMode: mode === 0 ? 'strict' : 'default' },
            { workdir: root },
          );
          process.stdout.write(
            saved.workspaceConfigOverrides
              ? '已保存用户设置，此工作区有单独的配置。\n'
              : '已保存默认审批设置。\n',
          );
        }
      } else if (choice < 2) return runConfigCommand([choice === 0 ? 'show' : 'check', '-C', root]);
      return;
    }
    case 'mcp': {
      const choice = await pickAction('外部工具服务', [
        '查看连接状态',
        '添加 HTTP 服务',
        '添加本地命令服务 (stdio)',
        '从 JSON 导入服务',
        '测试服务连接',
        '移除服务',
        '返回',
      ]);
      if (choice === 0) return runMcpCommand(['list'], root);
      if (choice === 6) return;
      if (choice === 4) {
        const info = await listMcpServersInfo(root);
        if (!info.servers.length) {
          process.stdout.write('当前没有已配置的 MCP 服务。\n');
          return;
        }
        const picked = await pickAction('选择要测试的 MCP 服务', [
          ...info.servers.map((srv) => `[${srv.scope}] ${srv.id} (${srv.config.transport})`),
          '返回',
        ]);
        if (picked < info.servers.length) {
          await runMcpCommand(['test', info.servers[picked]!.id], root);
        }
        return;
      }
      if (choice === 5) {
        const info = await listMcpServersInfo(root);
        const removable = info.servers.filter((srv) => srv.scope === 'user' || srv.scope === 'project');
        if (!removable.length) {
          process.stdout.write('当前没有可移除的用户级或项目级 MCP 服务。\n');
          return;
        }
        const picked = await pickAction('选择要移除的 MCP 服务', [
          ...removable.map((srv) => `[${srv.scope}] ${srv.id} (${srv.config.transport})`),
          '返回',
        ]);
        if (picked >= removable.length) return;
        const target = removable[picked]!;
        if ((await field(`确认移除 [${target.scope}] ${target.id}？输入 y 确认：`)).toLowerCase() === 'y') {
          await runMcpCommand(['remove', target.id, '--scope', target.scope], root);
        }
        return;
      }
      const scopeChoice = await pickAction('保存范围', [
        '用户全局 (~/.saturn/config.toml)',
        '当前项目 (.mcp.json)',
        '返回',
      ]);
      if (scopeChoice === 2) return;
      const scope = scopeChoice === 1 ? 'project' : 'user';
      const name = await field('服务名称：');
      if (choice === 1) {
        const address = await field('EndPoint (https://...): ');
        return runMcpCommand(['add', '--scope', scope, '--transport', 'http', name, address], root);
      }
      if (choice === 2) {
        const command = await field('命令（如 npx）：');
        const rawArgs = await field('参数（空格分隔，可留空）：');
        const extraArgs = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
        return runMcpCommand(
          ['add', '--scope', scope, '--transport', 'stdio', name, '--', command, ...extraArgs],
          root,
        );
      }
      const json = await readMcpJsonInput(process.stdin, process.stdout);
      return runMcpCommand(['add-json', name, json, '--scope', scope], root);
    }
    case 'skill': {
      const choice = await pickAction('技能', [
        '已安装的技能',
        '查看技能详情',
        '检查本地技能',
        '安装技能（本地目录 / Git URL / github:）',
        '移除技能',
        '返回',
      ]);
      if (choice === 0) return runSkillCommand(['list'], root);
      if (choice === 5) return;
      if (choice === 1) {
        const skills = await listDiscoveredSkillsCli(root);
        if (!skills.length) {
          process.stdout.write('尚未发现已安装的技能。\n');
          return;
        }
        const picked = await pickAction('选择要查看的技能', [
          ...skills.map((s) => `[${s.scope}] ${s.name} — ${s.description}`),
          '返回',
        ]);
        if (picked < skills.length) {
          await runSkillCommand(['show', skills[picked]!.name], root);
        }
        return;
      }
      if (choice === 2) return runSkillCommand(['check'], root);
      if (choice === 3) {
        const scopeChoice = await pickAction('安装范围', [
          '用户全局 (~/.saturn/skills)',
          '当前项目 (.saturn/skills)',
          '返回',
        ]);
        if (scopeChoice === 2) return;
        const scope = scopeChoice === 1 ? 'project' : 'user';
        const source = await field('技能来源（本地目录 / Git URL / github:owner/repo[/subpath]）：');
        return runSkillCommand(['add', source, '--scope', scope], root);
      }
      if (choice === 4) {
        const skills = (await listDiscoveredSkillsCli(root)).filter(
          (s) => s.scope === 'user' || s.scope === 'project',
        );
        if (!skills.length) {
          process.stdout.write('尚未发现可移除的本地技能。\n');
          return;
        }
        const picked = await pickAction('选择要移除的技能', [
          ...skills.map((s) => `[${s.scope}] ${s.name} (${s.rootDir})`),
          '返回',
        ]);
        if (picked >= skills.length) return;
        const target = skills[picked]!;
        if ((await field(`确认移除 [${target.scope}] ${target.name}？输入 y 确认：`)).toLowerCase() === 'y') {
          await runSkillCommand(['remove', target.name, '--scope', target.scope], root);
        }
      }
      return;
    }
    case 'sandbox':
      return runSandboxCommand(['list'], root);
  }
}
