<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-pixel-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-pixel-light.svg">
  <img src="docs/assets/saturn-pixel-light.svg" width="128" height="128" alt="">
</picture>

<h1>Saturn</h1>

<p><strong>中文</strong> · <a href="README.en.md">English</a></p>

<p><strong>一切安全框架皆 Mode</strong></p>

<p>
  Saturn 是一个面向安全与工程工作流的本地多智能体运行时。你可以直接用内置 Mode 处理日常开发与团队远程协作，也可以基于 <a href="https://github.com/cordiverse/cordis">Cordis</a> 插件系统，把安全分析、CTF、知识库等工作流所需的提示词、工具、沙箱策略和看板打包成可安装的 Mode。
</p>

<p>
  <a href="https://saturn-universe.github.io/Saturn-docs/"><img src="https://img.shields.io/badge/docs-Saturn%20Docs-d97706" alt="Saturn Docs"></a>
  <img src="https://img.shields.io/badge/license-AGPL--3.0%20%C2%B7%20SDK%20Apache--2.0-0284c7" alt="License">
  <img src="https://img.shields.io/badge/node-%3E%3D26-d97706" alt="Node 26+">
  <img src="https://img.shields.io/badge/sandboxes-Docker%20%C2%B7%20gVisor%20%C2%B7%20Sysbox-0891b2" alt="Sandboxes">
  <img src="https://img.shields.io/badge/state-SQLite%20EventLog-1e293b" alt="SQLite EventLog">
</p>

<p>
  <a href="https://saturn-universe.github.io/Saturn-docs/">官方文档站</a> ·
  <a href="#3-分钟快速开始">快速开始</a> ·
  <a href="#mode-与扩展包">Mode 与扩展包</a> ·
  <a href="#远程团队协作">远程协作</a> ·
  <a href="#运行架构">运行架构</a> ·
  <a href="#配置说明">配置说明</a> ·
  <a href="docs/mode-development.md">开发自定义 Mode（英文）</a> ·
  <a href="#安全隔离与信任边界">安全隔离</a> ·
  <a href="#常见问题">FAQ</a> ·
  <a href="#文档">文档</a>
</p>

</div>

```bash
saturn
```

默认以 `default@1` 在宿主机上运行，无需 Docker。需要容器隔离或特定领域工作流时，通过 `--mode` 选择对应 Mode；配置了 `per_run_and_worker` 时，每个 worker 独享一个容器。

<!-- TUI Demo Preview: 将终端录制文件保存为 docs/assets/tui-demo.gif 后取消下方注释即可展示 -->
<!-- ![Saturn Braille 3D TUI Demo](docs/assets/tui-demo.gif) -->

## 为什么是 Saturn

- **一切皆 Mode，基于 [Cordis](https://github.com/cordiverse/cordis) 自由组装**：把提示词、工具集、容器镜像、Worker 独立模型路由与预算、完成守卫（Completion Guards）、权限策略和 Web 看板打包成独立 Mode。不同领域的安全与工程工作流共享同一套本地运行时，并在隔离的 Cordis 作用域中按需热切换。
- **可选容器隔离与严格出站控制**：Mode 可使用 Docker、gVisor 或 Sysbox，容器不可用时默认 `fail_closed` 阻止执行；支持 `strict_proxy` 隔离网桥白名单出站、插件级动态代理与 `/readonly/` CA 证书挂载、主容器单 GPU 透传及离线确定性沙箱作业。
- **多模态交互、并行协作与持久恢复**：内置工作区读图工具（`view_image`）与 MCP 图像输入，主控可拆解任务并调度多个子智能体，会话事件经压缩去重写入本地 SQLite。支持只读快照快速 `/resume`、占用会话自动重连附着、运行中直接回车（或 `/steer`）实时纠偏、`/btw` 旁白提问，以及可跨重启恢复的 `ask_operator` / `/respond` 人机协同请求。
- **多角色远程团队协作**：通过 `saturn serve` 发布工作区网关，支持 `observer` / `collaborator` / `lead` 三级角色、会话与子代理白名单授权、远程审批与人工请求响应、Run 级授权看板操作（`board.action`）及独立审计日志，模型配置与凭据始终留在 Host 侧。

## Mode 与扩展包

Saturn 核心内置 `default@1`，用于通用开发。Saturn Universe 以独立的 Mode Bundle v1 仓库分发领域工作流。

- **[CTF Mode](https://github.com/Saturn-Universe/ctf-mode)**（`ctf@1`）是从核心迁出的竞赛扩展包。可以在实时看板上查看各题进度，按题归集记录与证据。它使用 Docker，并为每个 worker 分配独立容器。
- **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** 用原始资料构建本地知识库，支持审核条目，并能从查询结果追溯到来源。

通过 `saturn mode install <git-url>` 可从 Git 安装扩展包。以 Knowledge Wiki 为例，在项目目录安装后进入建库模式：

```bash
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn --mode wiki-build@1
```

请 Saturn 初始化知识库，把一份原始资料放入 `.saturn-wiki/raw/`，然后让它根据资料生成并审核条目。发布后，输入 `/mode wiki-query@1`，问一个能从这份资料中找到答案的问题。

## 运行架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn 运行架构图" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

## 3 分钟快速开始

先安装 Node.js 26 或更高版本，然后在想了解的项目目录中安装并启动 Saturn：

```bash
npm install -g @saturn-universe/cli
saturn
```

首次启动后，在 TUI 中输入 `/provider` 即可通过交互向导选择模型服务商（内置 OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、OpenCode Go / Zen 及自定义端点）、自动探测并测试模型；也可以在终端提前执行 `saturn provider add`。

进入 Saturn 后，试着输入「列出这个项目的顶层目录，说明每个目录放了什么」。你会看到一份基于当前工作区的说明。

<details>
<summary>其他安装方式</summary>

**安装 CLI 和容器镜像**。先启动 Docker。在 macOS 或 Linux 上运行：

```bash
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
```

在 Windows PowerShell 中运行：

```powershell
irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex
```

**从源码构建**。先安装 Git 和 pnpm `12.18.0`，然后运行：

```bash
git clone https://github.com/Saturn-Universe/Saturn.git
cd Saturn
pnpm install --frozen-lockfile
pnpm build
pnpm link:cli
```

</details>

用 `saturn --version` 确认版本，用 `saturn doctor` 检查环境和配置，用 `saturn provider test --vision` 验证模型的视觉输入能力，用 `saturn update`（或 TUI 内 `/update`）检查并升级 CLI。通过 Git 安装扩展包时还需要安装 Git。

## 远程团队协作

在服务器工作区运行 `saturn serve` 发布协作网关，通过 `saturn access invite --name <名称> --role <observer|collaborator|lead>` 签发单次邀请码。队员登录后使用 `saturn --remote ALIAS` 按角色接入：

- **`observer`**：查看授权会话、代理状态、运行进度与审批结果；
- **`collaborator`**：新建会话、派发任务、向子代理发言、`/btw` 旁白提问、定向纠偏（也支持 CLI `saturn --remote ALIAS steer`）及在授权看板提交 `planner_hint`；
- **`lead`**：拥有完整运行控制权，可远程批准/拒绝工具审批、通过 `/respond` 回应 `ask_operator` 人工请求、经授权看板停用 Worker，以及取消或恢复运行。

模型配置与凭据始终留在 Host 侧；网关支持按会话与子代理维度配置白名单作用域（`saturn access grant`）、独立审计日志（`saturn access audit`）、Mode 级 `remote_write` 门禁、Run 级短期看板授权（`board.action`）以及双低权限 OS 账户隔离部署。详见[远程协作与部署指南](docs/remote-access.md)或[在线文档](https://saturn-universe.github.io/Saturn-docs/guide/remote-collaboration)。

## 配置说明

通过 TUI `/provider`、`saturn provider add` 或 `saturn config init` 初始化后，核心配置保存在 `~/.saturn/config.toml`：

```toml
version = 1
default_profile = "example/example-model"

[providers.example]
base_url = "https://api.example.com/v1"
protocol = "openai-responses"
credential_ref = "env:SATURN_PROVIDER_API_KEY"
models = ["example-model"]

[run_defaults]
mode_ref = "default@1"
permission_mode = "default"

[modes."custom@1".plugins.my_plugin]
enabled = true
entry = "./plugins/my-plugin/index.mjs"
allowed_tools = ["my_tool"]

[modes."custom@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "ghcr.io/saturn-universe/saturn/saturn-sandbox:latest"
network = "none"
fallback_policy = "fail_closed"
```

<details>
<summary>完整配置项与扩展说明（模型覆盖、MCP、Web Search、团队与沙箱限额、更新检查）</summary>

完整模板见 [`config.example.toml`](config.example.toml)，包含：
- `[providers.<id>.model_overrides."<model>"]`：自定义上下文窗口、输出上限、定价与推理强度档位；支持多实例命名与 `saturn provider rename`；
- `[mcp_servers.<name>]`：配置全局 stdio / Streamable HTTP MCP 服务与只读工具白名单；
- `[web_search]`：在 Host 侧开启在线检索与网页抓取（容器沙箱仍保持各自独立的网络策略）；
- `[modes."<ref>".team]`、`[modes."<ref>".worker]` 与 `[modes."<ref>".sandbox]`：团队并发/深度上限、Worker 独立模型路由与 `max_total_tokens` / `max_turns` 预算、`per_run_and_worker` 容器生命周期、`strict_proxy` 严格出站白名单与 `extra_hosts`、`/readonly/...` 只读挂载、`gpu_device` 单 GPU 透传、资源配额与 `ttl` 保留策略；
- `check_updates = false`：关闭启动时的静默更新提示。

</details>

## 安全隔离与信任边界

| 安全机制 | 默认行为与保障 |
| --- | --- |
| **容器隔离** | Mode 可使用 Docker、gVisor 或 Sysbox。配置 `per_run_and_worker` 时，每个 worker 独享容器；支持主容器单 GPU 透传与插件离线确定性作业。 |
| **宿主机回退** | 容器不可用时默认阻止执行。Mode 可通过 `fallback_policy = "allow_host_fallback"` 允许回退；CLI 也可通过 `--allow-unsafe-sandbox-fallback` 显式放行。 |
| **工作区快照** | 容器快照跳过 `.saturn`、名为 `.env` 或以 `.env.` 开头的文件以及符号链接。工作区中的 `.git` 可能进入快照。Saturn 管理的模型凭据保存在宿主机。 |
| **配额、网络与 MCP** | Mode 可配置团队并发与 Worker 独立预算及 CPU、内存、PID、磁盘软限额；网络模式可选 `none`、`internal`、`proxy`、`strict_proxy`（隔离网桥 + 托管白名单代理，代理退出即断网）或 `bridge`。项目级 `.mcp.json` 服务须经 `saturn mcp trust` 放行。 |
| **远程接入与治理** | 网关与 Host 支持双低权限账户隔离，设备令牌仅保存 SHA-256 摘要；外部 Mode 默认禁止远程写入（须显式声明 `remote_write = true`），并支持按会话/子代理白名单、Run 级短期看板操作授权（`board.action`）与独立审计。 |

## 常用交互与管理命令

- **配置与会话控制**：`/provider` 交互配置服务商与模型，`/model` 与 `/effort [worker]` 切换模型和思考强度，`/mode [名称]` 查看或热切换 Mode，`/resume` 快速打开历史会话或继续暂停的任务，`/permission [strict|default|full]` 调整审批级别。
- **实时干预、团队与工具**：运行中直接输入并按 `Enter`（或 `/steer`）实时纠偏，`/respond` 回应或取消 Agent 发起的人工请求，`/btw` 零污染旁白提问，`/team` 调度多智能体团队，`/skill` 与 `/mcp` 管理技能与外部工具，`/board` 显示当前 Mode 看板地址，`/usage` 查看用量，`/export` 导出 JSONL，`/update` 检查并升级 Saturn。

```bash
# Provider · 视觉测试 · 自更新 · Skills · MCP · 沙箱生命周期管理
saturn provider test --vision
saturn provider rename old-name new-name
saturn update
saturn skill add github:owner/repo/path/to/skill --scope user
saturn mcp trust
saturn sandbox list && saturn sandbox clean --older-than 24
```

用 `saturn mode list` 列出 Mode，用 `saturn mode check <本地目录>` 校验本地扩展包。卸载时使用安装目录名，例如 `saturn mode remove knowledge-wiki`。

## 常见问题

1. **Mode、Plugin、Skill、MCP 这四个概念有什么区别？**
   一句话分清：**Skill** 是教 Agent 干活的指令手册，**MCP** 是外部工具服务，**Plugin** 是挂载在 Host 里的 Cordis 扩展代码，而 **Mode** 是把提示词、Plugin、沙箱策略和看板打包在一起的工作流。日常使用只需要选 `--mode`，加零散能力用 Skill / MCP，封装整套工作流就写 Mode。
2. **什么时候需要 Docker？**
   `default@1` 可直接在宿主机上运行。使用 Docker Mode 时，请启动 Docker，拉取该 Mode 配置的镜像。安装脚本拉取的是 `ghcr.io/saturn-universe/saturn/saturn-sandbox:latest`。如果 Mode 使用运行时默认的短镜像名，执行 `docker tag ghcr.io/saturn-universe/saturn/saturn-sandbox:latest saturn-sandbox:latest` 即可使用已下载的镜像。
3. **怎么把自己的工具、MCP 工具或完整工作流接进 Saturn？**
   轻量场景可以直接把技能放进 `~/.saturn/skills/`，或用 `saturn mcp add` 挂载已有 MCP 服务；如果想把一整套领域工作流（提示词 + 专用工具 + 沙箱策略 + 看板）封装成独立 Mode，运行 `pnpm mode:create <name>` 生成 Bundle 模板，再用 `saturn mode install ./modes/<name>` 安装，详见 [Mode 开发指南（英文）](docs/mode-development.md)。

## 负责任使用

使用 Saturn 和外部 Mode 时，请遵守适用法律并取得所需授权。严禁任何未经授权的网络探测、攻击或数据窃取活动。使用本项目即表示你确认已获得目标系统的明确合法授权，并独立承担遵守所在司法辖区法律法规的全部责任。

## 文档

完整中英文在线文档请参阅 **[Saturn Docs（saturn-universe.github.io/Saturn-docs）](https://saturn-universe.github.io/Saturn-docs/)**；仓库内对应参考文档如下：

- **[Saturn Docs 官方文档站](https://saturn-universe.github.io/Saturn-docs/)**：快速开始、TUI 工作台与多模态交互、容器沙箱与严格出站、远程协作、CLI/配置参考与 Mode 开发全套双语指南。
- **[远程协作与部署指南](docs/remote-access.md)**：三角色协作流程、看板操作授权、成员作用域与审计、双账户隔离生产部署与 HTTP v1 接口。
- **[Mode 快速入门](docs/mode-quickstart.zh-CN.md)**：使用 `pnpm mode:create` 从零生成并验证第一个只读 Mode。
- **[Mode 开发指南（英文）](docs/mode-development.md)**：`ModeDefinition` Schema、`@saturn-universe/plugin-sdk` v1、严格出站代理与动态 CA 挂载、Worker 路由与预算、完成守卫、`ask_operator`、离线沙箱作业及测试规范。
- **[配置模板](config.example.toml)**：Provider、权限默认项、MCP、Web Search、插件与自定义 Mode 完整配置示例。

报告安全漏洞请参阅 [SECURITY.md](SECURITY.md)；参与代码贡献与边界校验请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源许可

- **核心运行时与内置插件**：采用 `AGPL-3.0-only` 开源（见 [LICENSE](LICENSE)），修改后对外提供网络服务须遵循相应开源义务。
- **插件开发包（`@saturn-universe/plugin-sdk`）**：采用 `Apache-2.0` 开源（见 [packages/plugin-sdk/LICENSE](packages/plugin-sdk/LICENSE)），允许自由编写与分发独立插件及自定义 Mode。
- **署名与商业授权**：衍生分发须保留 [NOTICE](NOTICE) 中的版权与署名声明；闭源嵌入、OEM 分发或商业 SaaS 豁免请参阅 [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)。
