import { CliError, UsageError } from './cli-diagnostics.js';
import { subcommandOptions } from './subcommand-options.js';
import { compactionOptionUsage } from './compaction-command.js';
import { reconciliationUsage } from './reconcile-command.js';

type HelpTopic = {
  readonly summary: string;
} & (
  | {
      readonly actions: Readonly<
        Record<string, readonly [options: string, summary: string, example?: string]>
      >;
    }
  | { readonly options: string; readonly notes?: string }
);

const promptOptions = '(--text "内容" | --text-file FILE | --stdin)';
const configPlacement = '--config FILE 可以放在子命令前或后。相对路径以命令运行目录为准。';

const topics: Readonly<Record<string, HelpTopic>> = {
  exec: {
    summary: '执行任务并等待结果',
    options: `${promptOptions} [--config FILE] [--mode MODE] [--profile PROFILE] [--permission-mode strict|default|full] [--timeout-ms MS] [--json]`,
    notes: configPlacement + ' --stdin 从管道或重定向读取 UTF-8 文本。',
  },
  submit: {
    summary: '提交任务并返回 Run ID',
    options: `${promptOptions} [--config FILE] [--mode MODE] [--permission-mode strict|default|full] [--non-interactive] [--start-host] [--json]`,
    notes: configPlacement + ' --stdin 从管道或重定向读取 UTF-8 文本。需要启动 Host 时加 --start-host。',
  },
  update: { summary: '检查并安装 Saturn 更新', options: '' },
  hosts: {
    summary: '跨工作区管理本地 Host',
    actions: {
      list: ['[--json]', '查看本机当前用户的 Host、版本、PID 和工作区。'],
      stop: ['<PID> [--json]', '请求指定 Host 在空闲时退出。'],
      prune: ['[--dry-run | --yes] [--json]', '预览旧版 Host。加 --yes 只关闭空闲旧版，不删除工作区数据。'],
    },
  },
  web: {
    summary: '启动本地或组织 Web 网关',
    options:
      '[--port N] [--host ADDRESS] [--workspace DIR] [--org-mode] [--public-origin HTTPS_ORIGIN] [--open] [--json]',
    notes: [
      'WebUI 单独分发。请在同一 npm 安装目录安装与 CLI 配套的 @saturn-universe/web。',
      '在项目目录运行 saturn init --start-host，再用 saturn web --open 打开一次性登录链接（5 分钟内有效）。',
      '默认监听 127.0.0.1 并自动分配端口。可重复指定 --workspace DIR 添加授权目录。',
      '本地模型服务配置保存后自动用于新任务，运行中的任务继续使用原配置。',
      '组织管理员先运行 saturn web org init --org NAME --admin USER，再用 saturn web --org-mode 启动。',
      '使用反向代理时，指定固定端口和 --public-origin https://saturn.example.com，配置见 docs/web-gateway.md。',
      '用 saturn status 查看状态。saturn shutdown web 只关闭网关，Host 和正在执行的任务继续运行。',
    ].join('\n'),
  },
  status: { summary: '查看 Host 和网关状态', options: '[--json]' },
  shutdown: {
    summary: '关闭 Host 或 Web 网关',
    options: '[web] [--json]',
    notes: 'saturn shutdown web 只关闭 Web 网关。',
  },
  steer: {
    summary: '向远程 Run 补充指令',
    options: 'saturn --remote ALIAS steer --run RUN_ID [--member MEMBER_ID] [--token-stdin] "内容"',
  },
  serve: {
    summary: '启动协作网关',
    options: '[--bind HOST:PORT] [--tls-cert FILE --tls-key FILE] [--host-identity UID|SID] [--unsafe-http]',
  },
  access: {
    summary: '管理协作成员和设备',
    actions: {
      invite: ['--name NAME --role observer|collaborator|lead [--ttl 1h]', '生成单次邀请码。'],
      list: ['', '查看成员与设备凭据。'],
      revoke: ['--device ID', '撤销设备。'],
      grant: [
        '--member NAME [--session ID ... | --all-sessions] [--agent ID ... | --all-agents]',
        '设置或扩展成员的授权范围。',
      ],
      'revoke-scope': [
        '--member NAME [--session ID ...] [--agent ID ...]',
        '移除成员的指定会话或子代理授权。',
      ],
      audit: ['[--limit N] [--member NAME]', '按时间倒序查看协作审计。'],
      login: ['--remote URL --as ALIAS [--token-stdin]', '通过隐藏输入兑换邀请码。'],
    },
  },
  provider: {
    summary: '管理 AI 服务和默认模型',
    actions: {
      add: [
        '[<provider>] [--name NAME] [--base-url URL] [--protocol openai-responses|openai-chat|anthropic|gemini] [--models ID[,ID...]] [--default ID | --model ID] [--api-key-stdin | --credential-ref env:NAME | --no-auth] [--no-probe] [--offline | --online] [--json]',
        '空格勾选模型，Enter 保存。已有默认模型会保留，使用 --default 可指定新默认模型。GLM 国内套餐选 zhipu-coding，按量选 zhipu，海外选 zai-coding 或 zai。--no-auth 适用于本机回环端点。默认自动查询 models.dev（缓存 24 小时）。--offline 或 --no-probe 仅查本地，不请求网关。--no-probe --online 只刷新公开目录，不消耗模型 token。',
        'saturn provider add',
      ],
      list: ['[--json]', '列出已配置的 Provider 和模型。--json 包含上下文、输出、推理、图片能力及其来源。'],
      use: ['[<provider/model>]', '设置默认模型。'],
      test: [
        '[<provider/model>] [--config FILE] [--vision] [--json]',
        '测试模型连接。纯推理耗尽输出预算时，文本测试至多重试一次（最多 8192 token，受模型输出上限约束）。使用 --vision 发送合成图片验证视觉输入。',
      ],
      remove: [
        '<provider> [--keep-config]',
        '移除服务时保留其他服务仍在用的密钥。--keep-config 仅移除独占密钥。',
      ],
      rename: ['<old> <new>', '重命名 Provider 并保留密钥引用。'],
    },
  },
  config: {
    summary: '查看和检查配置',
    actions: {
      show: ['[--json]', '查看生效的配置。'],
      check: ['[--json]', '检查当前工作区配置。'],
      init: ['[--force] [--json]', '创建用户配置。'],
    },
  },
  mcp: {
    summary: '连接和管理外部工具',
    actions: {
      list: ['[--json]', '查看服务和连接状态。'],
      get: ['<name> [--json]', '查看服务详情。'],
      test: ['<name> [--timeout-ms MS] [--json]', '测试 MCP 服务连通性并统计发现的工具数。'],
      tools: ['<name> [--timeout-ms MS] [--json]', '连接 MCP 服务并列出可用工具清单。'],
      auth: [
        '<name> [--header NAME] [--env-ref VAR | --token-stdin] [--json]',
        '更新 HTTP MCP 凭据（支持隐藏输入、环境变量引用或 stdin）并重新连接。',
      ],
      add: [
        '[--scope user|project] [--transport stdio|http] [--env KEY=VAL ...] [--header "Key: Value" ...] [--timeout-ms MS] [--read-only-tools a,b] <name> [--] <url-or-command> [args...]',
        '添加 HTTP 服务或本地命令。',
        'saturn mcp add example https://example.com/mcp --scope project',
      ],
      'add-json': [
        "<name> '<json>' [--scope user|project] [--json]",
        '从单条配置或 mcpServers 对象导入指定名称的服务。',
      ],
      remove: ['<name> [--scope user|project]', '移除服务。'],
      trust: ['', '信任当前工作区的项目级 MCP 配置。'],
      untrust: ['', '撤销对当前工作区 MCP 配置的信任。'],
    },
  },
  skill: {
    summary: '查看和管理 Skill',
    actions: {
      list: ['[--json]', '列出已安装的 Skill。'],
      show: ['<name> [--json]', '查看指定 Skill 的元信息、资源与 SKILL.md 内容。'],
      check: ['[path] [--json]', '校验指定目录或所有本地 Skill 的 SKILL.md。'],
      add: [
        '<local-path | git-url | github:owner/repo[/subpath]> [--scope user|project] [--name <alias>] [--force] [--json]',
        '从目录或仓库安装 Skill。',
      ],
      remove: ['<name> [--scope user|project] [--json]', '移除 Skill。'],
    },
  },
  mode: {
    summary: '查看和管理 Mode 包',
    actions: {
      list: ['[--json]', '列出内置 Mode 和已安装的 Mode 包。'],
      show: ['<name|ref> [--json]', '查看内置或已安装 Mode 的详细信息、插件与 Sandbox 配置。'],
      create: [
        '<name> [--dir <path>] [--mode-id <id>] [--json]',
        '创建包含清单、提示词、插件和 Skill 的 Mode 包骨架。',
      ],
      check: ['[path] [--json]', '离线检查指定目录或所有已安装的 Mode 包。'],
      install: [
        '<local-dir | git-url | github:owner/repo[/subpath]> [--ref <branch-or-tag>] [--name <dir-name>] [--force] [--json]',
        '从本地目录或 Git 仓库安装 Mode 包。--ref 仅用于 Git 仓库。',
      ],
      remove: ['<name> [--json]', '按目录名移除已安装的 Mode 包（别名 rm）。'],
    },
  },
  permissions: {
    summary: '查看或收紧工作区权限',
    actions: {
      list: ['', '查看本地权限和文件授权。'],
      set: ['read-only|auto|full', '设置权限上限，并撤销旧文件授权。'],
      grant: [
        'run|session|workspace <id|.> <mode@version> write_file|edit_file <file> host|sandbox "<purpose>"',
        '在 Auto 下为 main 授权一个文件。',
      ],
      revoke: ['<id>', '撤销单条授权。'],
      audit: ['', '查看最近 100 条授权和策略变更。'],
    },
  },
  artifacts: {
    summary: '校验与导出工作成果',
    actions: {
      list: ['[--session ID] [--limit N] [--offset N] [--json]', '查看交付清单。'],
      verify: ['<id> [--json]', '逐个校验文件大小与 SHA-256。'],
      export: ['<id> --to DIR [--json]', '导出到新目录，保留已有文件。'],
      usage: ['[--json]', '统计已引用内容的去重大小。'],
      save: ['<copy-id> --file <path> [--json]', '单独保存已停止副本中的文件，不解除保护。'],
      retry: ['<copy-id> [--json]', '离线重试已停止副本的成果保存。'],
      discard: ['<copy-id> [--confirm ID] [--json]', '预览丢弃副本，重复 ID 确认永久删除。'],
      upgrade: ['[--legacy] [--json]', '离线升级成果记录的文件名，--legacy 恢复旧格式，保留 ID 和内容。'],
      recover: [
        '<copy-id> --file <path> --to DIR [--session ID] [--run ID] [--member ID] [--json]',
        '从工作副本取回单个文件。原件和清理保护保持不变。',
      ],
      inventory: [
        '[--session ID] [--run ID] [--member ID] [--details] [--json]',
        '只读检查现有沙箱、待保存工作与旧目录。',
      ],
    },
  },
  sandbox: {
    summary: '查看和清理 Sandbox',
    actions: {
      doctor: ['[--json]', '在临时目录中验证 Native 沙箱可用性。'],
      list: ['[--session <id>] [--json]', '查看 Sandbox 与磁盘占用。'],
      clean: [
        '[--all | --older-than <hours>] [--dry-run] [--yes] [--session <id>] [--json]',
        '清理 Sandbox。用 --dry-run 预览；非交互强制清理运行中的容器需 --yes。',
      ],
    },
  },
  doctor: { summary: '检查环境、配置和 Mode', options: '[--json]' },
  session: {
    summary: '查看或新建 Session',
    actions: {
      list: ['[--json]', '查看最近的 Session。'],
      new: ['[--title <title>] [--json]', '新建 Session。', 'saturn session new --title "New session"'],
    },
  },
  run: {
    summary: '查看和管理 Run',
    actions: {
      list: ['[--json]', '查看最近 50 个 Session 各自的最后一个 Run。'],
      show: ['<id> [--json]', '查看任务详情。'],
      attach: ['<id> [--json]', '跟踪任务进度。'],
      wait: ['<id> [--timeout-ms <ms>] [--json]', '等待任务结束。'],
      cancel: ['<id> [--json]', '取消任务。'],
    },
  },
};

type HelpSection = { title: string; rows: readonly (readonly [string, string])[] };
function group(title: string, ...names: string[]): HelpSection {
  return { title, rows: names.map((name) => [name, topics[name]!.summary]) };
}

export const helpSections: HelpSection[] = [
  {
    title: 'Quick start',
    rows: [
      ['saturn', '打开 TUI'],
      ['saturn provider add', '连接 Provider'],
      ['saturn --session ID', '打开 Session'],
      ['saturn --remote ALIAS', '远程连接'],
      ['saturn --version, -v', '显示版本'],
    ],
  },
  {
    title: 'Options',
    rows: [
      ['-C, --workspace DIR', '指定工作区'],
      ['--mode MODE', '选择 Mode'],
      ['--profile PROFILE', '选择 Profile'],
      ['--task-profile NAME', 'Task Profile'],
      ['--skill SKILL', '可重复指定 Skill'],
      ['--config FILE', '指定 TOML 配置'],
    ],
  },
  group('Session & Run', 'session', 'run', 'exec', 'submit', 'steer'),
  group(
    'Host & Workspace',
    'hosts',
    'web',
    'status',
    'shutdown',
    'sandbox',
    'artifacts',
    'permissions',
    'doctor',
  ),
  group('Configuration', 'provider', 'config', 'mode', 'skill', 'mcp'),
  group('Remote & Updates', 'serve', 'access', 'update'),
];

export const help = [
  'Saturn · 本地 AI 工作台',
  '',
  ...helpSections.flatMap(({ title, rows }, i) => [
    title,
    ...rows.map(([name, summary]) => '  ' + (i < 2 ? name : 'saturn ' + name).padEnd(24) + summary),
    '',
  ]),
  '运行 saturn help mcp 或 saturn mcp --help 查看命令用法。',
  '脚本参数和退出码见 saturn --advanced-help。',
].join('\n');

export function hasHelpTopic(topic: string | undefined): topic is string {
  return topic !== undefined && Object.hasOwn(topics, topic);
}

export function closestCommand(input: string, choices: readonly string[]): string | undefined {
  if (input.length === 0 || input.length > 64 || !/^[a-z_-]+$/i.test(input)) return undefined;
  const source = input.toLowerCase();
  let best: string | undefined;
  let distance = 3;
  for (const choice of choices) {
    let row = Array.from({ length: choice.length + 1 }, (_, index) => index);
    for (let i = 1; i <= source.length; i++) {
      const next = [i];
      for (let j = 1; j <= choice.length; j++) {
        next.push(
          Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(source[i - 1] !== choice[j - 1])),
        );
      }
      row = next;
    }
    if (row[choice.length]! < distance) {
      distance = row[choice.length]!;
      best = choice;
    }
  }
  return best;
}

export function unknownCommand(input: string, choices: readonly string[], prefix = 'saturn'): UsageError {
  const suggestion = closestCommand(input, choices);
  return new UsageError(
    `未知命令。${suggestion ? `你是想运行 ${prefix} ${suggestion} 吗？` : ''}运行 ${prefix} --help 查看用法。`,
  );
}

export function helpTarget(args: readonly string[]): string[] {
  const [topic, action] = args;
  if (!hasHelpTopic(topic)) return [];
  const entry = topics[topic]!;
  if (topic === 'shutdown' && action === 'web') return [topic, action];
  return action && 'actions' in entry && Object.hasOwn(entry.actions, action) ? [topic, action] : [topic];
}

export function topicHelp(topic?: string, action?: string): string {
  if (topic === undefined) return help;
  if (!hasHelpTopic(topic)) throw unknownCommand(topic, Object.keys(topics));
  const entry = topics[topic]!;
  const { summary } = entry;
  const command = `saturn ${topic}`;
  if (topic === 'shutdown' && action === 'web') return '关闭 Web 网关\n\n  saturn shutdown web [--json]';
  if ('options' in entry) {
    if (action !== undefined) throw new CliError('USAGE');
    return [
      summary,
      '',
      `  ${command} ${entry.options}`.trimEnd(),
      ...(entry.notes ? ['', entry.notes] : []),
    ].join('\n');
  }
  const { actions } = entry;
  if (action !== undefined) {
    if (!Object.hasOwn(actions, action)) throw unknownCommand(action, Object.keys(actions), command);
    const [options, description, example] = actions[action]!;
    return [
      description,
      '',
      `  ${command} ${action} ${options}`.trimEnd(),
      ...(example ? ['', `示例  ${example}`] : []),
    ].join('\n');
  }
  const width = Math.max(...Object.keys(actions).map((name) => name.length)) + 3;
  return [
    summary,
    '',
    ...Object.entries(actions).map(
      ([name, [, description]]) => `  ${command} ${name.padEnd(width)}${description}`,
    ),
    '',
    `运行 ${command} <子命令> --help 查看参数。`,
  ].join('\n');
}

export const advancedHelp = [
  '添加服务：saturn provider add 服务名 --base-url URL --models 模型 --api-key-stdin',
  '智谱 GLM：saturn provider add zhipu-coding（国内套餐）或 zhipu（按量），海外选 zai-coding 或 zai。',
  '也可用 --credential-ref env:变量名 引用已有密钥。默认自动查 models.dev。--offline 或 --no-probe 仅使用本地目录，不请求网关。--no-probe --online 仅联网更新公开目录，不消耗模型 token。',
  '工作区选项：-C 目录。查询结果可使用 --json。',
  '终端动画：设置 SATURN_REDUCED_MOTION=1 可关闭动画。',
  '运行观察：progress、attach、wait。单次命令可指定 --start-host。',
  '无人值守：saturn exec --text "任务" --permission-mode strict。默认不限观察时间。工作区空闲后可用 saturn shutdown 关闭 Host。',
  '幂等重试：--command-id ID。进度分页：--after CURSOR。',
  '退出码：0 成功，1 请求被拒绝，2 参数错误，3 连接失败，4 任务失败，5 已取消，6 已暂停（exec），124 超时（exec），130 已中断，143 已终止（exec）。',
  reconciliationUsage('reconcile RUN'),
  'compact RUN ' + compactionOptionUsage,
].join('\n');

// The generic commands share their parser's arity. These additional switches belong to the
// specialized settings, provider and gateway parsers; every other bare option consumes a value.
const helpSwitches = new Set([
  ...Object.entries(subcommandOptions)
    .filter(([, option]) => option.type === 'boolean')
    .map(([name]) => '--' + name),
  '--all',
  '--all-agents',
  '--all-sessions',
  '--api-key-stdin',
  '--dry-run',
  '--force',
  '--keep-config',
  '--no-auth',
  '--no-probe',
  '--offline',
  '--online',
  '--token-stdin',
  '--unsafe-http',
  '--vision',
  '--yes',
]);

export function requestedHelp(args: readonly string[]): string | undefined {
  const end = args.indexOf('--');
  const options = args.slice(0, end < 0 ? args.length : end);
  const isHelpFlag = (arg: string | undefined) => arg === '--help' || arg === '-h';
  const first = options.findIndex((arg) => arg !== '--json');
  const head = options[first];
  const tail = options.slice(first + 1);
  if (head === '--advanced-help' && tail.every((arg) => arg === '--json')) return advancedHelp;
  if (head === 'help') {
    const [topic, action, ...extra] = tail.filter((arg) => arg !== '--json');
    if (extra.length) throw new CliError('USAGE');
    return topicHelp(isHelpFlag(topic) ? undefined : topic, action);
  }
  if (isHelpFlag(head)) return help;
  if (!hasHelpTopic(head)) return undefined;

  // Bare "help" is the legacy immediate alias (e.g. provider help add), not a trailing flag.
  const firstArgument = tail.findIndex((arg) => arg !== '--json');
  if (tail[firstArgument] === 'help')
    return topicHelp(
      head,
      tail.slice(firstArgument + 1).find((arg) => arg !== '--json'),
    );

  let action: string | undefined;
  let mcpAddPositionals = 0;
  for (let i = 0; i < tail.length; i++) {
    const arg = tail[i]!;
    if (isHelpFlag(arg)) return topicHelp(head, action);
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && !helpSwitches.has(arg)) i++;
    } else if (action === undefined && 'actions' in topics[head]!) {
      action = arg;
    } else if (head === 'mcp' && action === 'add' && ++mcpAddPositionals === 2) {
      // After NAME and COMMAND/URL, the MCP command parser owns trailing arguments.
      // A stdio command's --help or -h is not Saturn CLI help.
      return undefined;
    }
  }
  return undefined;
}
