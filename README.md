<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-pixel-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-pixel-light.svg">
  <img src="docs/assets/saturn-pixel-light.svg" width="128" height="128" alt="">
</picture>

<h1>Saturn</h1>

<p><strong>中文</strong> · <a href="README.en.md">English</a></p>

<p><strong>一切安全框架皆Mode</strong></p>

<p>
  Saturn 是一个在本地运行的多智能体运行时。你可以直接用内置 Mode 处理开发任务，也可以基于 <a href="https://github.com/cordiverse/cordis">Cordis</a> 插件系统，把安全工作流所需的提示词、工具、沙箱策略和看板打包成可安装的 Mode。
</p>

<p>
  <img src="https://img.shields.io/badge/license-AGPL--3.0%20%C2%B7%20SDK%20Apache--2.0-0284c7" alt="License">
  <img src="https://img.shields.io/badge/node-%3E%3D26-d97706" alt="Node 26+">
  <img src="https://img.shields.io/badge/sandboxes-Docker%20%C2%B7%20gVisor%20%C2%B7%20Sysbox-0891b2" alt="Sandboxes">
  <img src="https://img.shields.io/badge/state-SQLite%20EventLog-1e293b" alt="SQLite EventLog">
</p>

<p>
  <a href="#3-分钟快速开始">快速开始</a> ·
  <a href="#mode-与扩展包">Mode 与扩展包</a> ·
  <a href="#运行架构">运行架构</a> ·
  <a href="#配置说明">配置说明</a> ·
  <a href="docs/mode-development.md">开发自定义 Mode（英文）</a> ·
  <a href="#安全隔离与信任边界">安全隔离</a> ·
  <a href="#常见问题">FAQ</a> ·
  <a href="#文档">文档</a>
</p>

</div>

```bash
saturn --mode default@1
```

`default@1` 在宿主机上运行，无需 Docker。需要容器隔离时，选择配置了容器后端的 Mode。使用 `per_run_and_worker` 时，每个 worker 独享一个容器。

<!-- TUI Demo Preview: 将终端录制文件保存为 docs/assets/tui-demo.gif 后取消下方注释即可展示 -->
<!-- ![Saturn Braille 3D TUI Demo](docs/assets/tui-demo.gif) -->

## 为什么是 Saturn

- **一切皆 Mode，基于 [Cordis](https://github.com/cordiverse/cordis) 自由组装**：把提示词、工具集、容器镜像、权限策略和 Web 看板打包成独立 Mode。不同领域的工作流共享同一套运行时。
- **可选容器隔离**。Mode 可使用 Docker、gVisor 或 Sysbox。容器不可用时，`fail_closed` 默认阻止执行。
- **并行任务与会话恢复**。主控拆解任务并交给多个智能体，Saturn 将会话记录保存在本地 SQLite 中。用 `/resume` 打开历史会话或继续暂停的任务，用 `/steer` 调整进行中的工作，用 `/btw` 临时提问。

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

先安装 Node.js 26 或更高版本，然后在想了解的项目目录中运行以下命令。`saturn provider add` 会引导你连接模型服务并选择模型。

```bash
npm install -g @saturn-universe/cli
saturn provider add
saturn --mode default@1
```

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

用 `saturn --version` 确认版本，用 `saturn doctor` 检查环境和配置。通过 Git 安装扩展包时还需要安装 Git。

## 远程只读协作

在服务器工作区运行 `saturn serve`，队员登录后使用 `saturn --remote ALIAS` 查看会话、代理和运行进度。邀请码、设备撤销和分账户部署见[远程接入指南](docs/remote-access.md)。

## 配置说明

执行 `saturn provider add` 或 `saturn config init` 后，核心配置保存在 `~/.saturn/config.toml`：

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
<summary>完整配置项与扩展说明（按模型覆盖参数、MCP、Web Search、只读挂载、重型沙箱）</summary>

完整模板见 [`config.example.toml`](config.example.toml)，包含：
- `[providers.<id>.model_overrides."<model>"]`：自定义上下文窗口、输出上限与推理强度档位；
- `[mcp_servers.<name>]`：配置全局 stdio / Streamable HTTP MCP 服务与只读工具白名单；
- `[web_search]`：在 Host 侧开启在线检索与网页抓取（容器沙箱仍保持各自独立的网络策略）；
- `[modes."<ref>".sandbox]`：`per_run_and_worker` 容器生命周期、`/readonly/...` 只读挂载、资源配额与 `ttl` 保留策略。

</details>

## 安全隔离与信任边界

| 安全机制 | 默认行为与保障 |
| --- | --- |
| **容器隔离** | Mode 可使用 Docker、gVisor 或 Sysbox。配置 `per_run_and_worker` 时，每个 worker 独享容器。 |
| **宿主机回退** | 容器不可用时默认阻止执行。Mode 可通过 `fallback_policy = "allow_host_fallback"` 允许回退；CLI 也可通过 `--allow-unsafe-sandbox-fallback` 显式放行。 |
| **工作区快照** | 容器快照跳过 `.saturn`、名为 `.env` 或以 `.env.` 开头的文件以及符号链接。工作区中的 `.git` 可能进入快照。Saturn 管理的模型凭据保存在宿主机。 |
| **配额、网络与 MCP** | Mode 可配置 CPU、内存、PID 和磁盘软限额，网络模式可选 `none`、`internal`、`proxy` 或 `bridge`。项目级 `.mcp.json` 服务须经 `saturn mcp trust` 放行。 |

## 常用交互与管理命令

- **会话与模式控制**。`/mode` 查看当前和可用 Mode，`/mode <名称>` 切换 Mode，`/resume` 打开历史会话或继续暂停的任务，`/permission [strict|default|full]` 调整审批级别。
- **实时干预与看板**：`/steer` 运行中纠偏，`/btw` 零污染临时提问，`/board` 显示当前 Mode 插件提供的 WebUI 地址，`/usage` 查看用量。

```bash
# Skills · MCP · 沙箱生命周期管理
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

需要查阅 Mode 开发接口、完整配置模板或外部 Mode 安装说明，请参阅仓库内对应文档：

- **[Mode 快速入门](docs/mode-quickstart.zh-CN.md)**：使用 `pnpm mode:create` 从零生成并验证第一个只读 Mode。
- **[Mode 开发指南（英文）](docs/mode-development.md)**：`ModeDefinition` Schema、`@saturn-universe/plugin-sdk` v1、Cordis 插件注册与自定义 Mode 的编写与测试。
- **[配置模板](config.example.toml)**：Provider、权限默认项、MCP、Web Search、插件与自定义 Mode 完整配置示例。

报告安全漏洞请参阅 [SECURITY.md](SECURITY.md)；参与代码贡献与边界校验请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源许可

- **核心运行时与内置插件**：采用 `AGPL-3.0-only` 开源（见 [LICENSE](LICENSE)），修改后对外提供网络服务须遵循相应开源义务。
- **插件开发包（`@saturn-universe/plugin-sdk`）**：采用 `Apache-2.0` 开源（见 [packages/plugin-sdk/LICENSE](packages/plugin-sdk/LICENSE)），允许自由编写与分发独立插件及自定义 Mode。
- **署名与商业授权**：衍生分发须保留 [NOTICE](NOTICE) 中的版权与署名声明；闭源嵌入、OEM 分发或商业 SaaS 豁免请参阅 [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)。
