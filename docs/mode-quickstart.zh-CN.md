# 第一个 Mode：让 notes 返回一条只读状态

本例创建 `notes@1`。Mode 配置决定何时加载 Plugin、允许使用哪些工具。Plugin 的 JavaScript 入口实现一个工具（手写示例中为 `notes_status`），每次调用都返回同一段文字。启动检查不需要 Docker、模型密钥或模型请求。

## 1. 准备配置目录

先从仓库根目录构建并链接 CLI，参见 [README](../README.md#快速开始)。在一个空目录中运行 `saturn config init`。这会补齐用户配置，已有文件会保留。默认配置目录为 `~/.saturn`，设置过 `SATURN_HOME` 时使用该目录。

以下三种方式任选一种。使用 CLI 脚手架时，在空工作区运行以下命令，然后跳到第 4 步。

```sh
saturn mode create notes
saturn mode install ./notes
```

使用源码脚手架时，在仓库根目录运行 `pnpm mode:create notes --output "<配置目录>/modes/notes"`，将 `<配置目录>` 换成 `saturn config init` 输出的目录，然后跳到第 4 步。手动创建时，在配置目录下创建 `modes/notes/plugin/`，按第 2 和第 3 步编写文件。

## 2. 在 Mode 中绑定 Plugin

将下面的表保存到 `modes/notes/mode.toml`。入口路径相对于这份 Mode 配置文件。

Mode 也可以在 `themes/` 中附带可选的终端主题。配置示例见[随 Mode 分发主题](themes.zh-CN.md#随-mode-分发主题)。

```toml
[modes."notes@1"]
display_name = "Notes"
description = "显示笔记工具的就绪状态"

[modes."notes@1".tools]
permission_mode = "default"

[modes."notes@1".plugins.notes]
enabled = true
entry = "./plugin/index.mjs"
allowed_tools = ["notes_status"]
read_only_tools = ["notes_status"]
```

## 3. 实现工具

将以下完整内容保存为 `modes/notes/plugin/index.mjs`。工具声明中的 `sourceId` 与 Plugin 的 `id` 一致。`invoke` 返回工具输出，`effect: 'none'` 表示这次调用没有产生副作用。

```js
export default {
  id: 'notes',
  version: '0.1.0',
  kind: 'saturn-registrar',
  apiVersion: 1,
  setup(api) {
    api.registerTool(
      {
        name: 'notes_status',
        version: '1',
        source: { kind: 'plugin', sourceId: 'notes' },
        description: 'Report whether the notes tool is ready.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        effects: 'read',
        supportsIdempotencyKey: true,
        supportsReconcile: false,
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      {
        async invoke() {
          return {
            effect: 'none',
            outcome: { status: 'success', content: [{ type: 'text', text: 'Notes is ready.' }] },
          };
        },
      },
    );
  },
};
```

## 4. 验证 Host 已加载 Plugin

在一个空工作区中打开终端，运行以下命令。Host 输出一行就绪信息后会继续运行。

```sh
saturn config check
saturn mode check
saturn host --mode notes@1
```

在同一工作区打开第二个终端。

```sh
saturn status --json
saturn shutdown --json
```

在状态输出中确认 `result.activeMode.ref` 为 `notes@1`，并检查 `result.plugins` 中对应插件的状态为 `active`。配置模型后，打开 `saturn --mode notes@1`，请它调用下表中对应的工具。

| 创建方式 | 插件 ID | 工具名 | 工具返回值 |
| --- | --- | --- | --- |
| 手动编写 | `notes` | `notes_status` | `Notes is ready.` |
| `pnpm mode:create notes` | `notes` | `notes_status` | `notes Mode is ready.` |
| `saturn mode create notes` | `notes_helper` | `notes_helper_status` | `notes ready.` |

如果 `saturn mode check` 报告 `PLUGIN_CORDIS_INSTANCE_MISMATCH`，对照提示中的两处依赖路径。在另一份安装目录之外设置独立的 `SATURN_HOME`，重新初始化并安装 Mode。两个终端应使用同一配置目录。

若出现 `INVALID_PLUGIN_TOOL_SOURCE`，检查入口是否保存了第 3 步的完整定义。若出现 `PLUGIN_TRUST_REQUIRED`，检查入口绑定是否写在用户级配置或显式选择的受信配置中。Plugin 在 Host 进程内执行，请先审阅其代码。[Mode 开发指南](mode-development.md)
