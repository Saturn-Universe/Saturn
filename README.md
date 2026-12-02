<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-logo-light.png">
  <img alt="Saturn" src="docs/assets/saturn-logo-light.png" width="220">
</picture>

<p><strong>中文</strong> · <a href="README.en.md">English</a></p>

<p><strong>一切安全框架皆Mode</strong></p>

<p>
  内置多智能体编排能力，基于 <a href="https://github.com/cordiverse/cordis">Cordis</a> 插件系统，将提示词、工具集、沙箱与看板自由组装为可插拔的 Mode。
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
  <a href="docs/mode-development.md">开发自定义 Mode</a> ·
  <a href="#安全隔离与信任边界">安全隔离</a> ·
  <a href="#常见问题">FAQ</a> ·
  <a href="#文档">文档</a>
</p>

</div>

```bash
saturn --mode default@1
```

<!-- TUI Demo Preview: 将终端录制文件保存为 docs/assets/tui-demo.gif 后取消下方注释即可展示 -->
<!-- ![Saturn Braille 3D TUI Demo](docs/assets/tui-demo.gif) -->

## 为什么是 Saturn

- **一切皆 Mode，基于 [Cordis](https://github.com/cordiverse/cordis) 自由组装**：把提示词、工具集、容器镜像、权限策略和 Web 看板打包成独立 Mode。不同领域的工作流共享同一套运行时。
- **真容器强隔离，默认 `fail_closed`**：支持 Docker / gVisor / Sysbox 与 `per_run_and_worker` 隔离（每个并发任务独享容器，自动排除 `.saturn/` 与 `.env*`）。容器不可用时直接拒绝执行，绝不悄悄回退到宿主机乱跑未知二进制或 PoC。
- **多智能体并发编排，崩了也能原地续跑**：主控负责拆解与调度，多个隔离容器并发推进子任务；全过程落盘本地 SQLite，断网或重启后通过 `/resume` 恢复现场，运行中随时用 `/steer` 纠偏或 `/btw` 临时提问。

## Mode 与扩展包

Saturn 核心只内置 `default@1`，用于通用开发和工程任务。领域工作流由独立的 Mode Bundle v1 仓库分发。原内置 `ctf@1` 已迁出核心。

- [knowledge-wiki](https://github.com/Saturn-Universe/knowledge-wiki) 是 Saturn Universe 提供的外部扩展包，用于构建、审核和查询可追溯到原始资料的本地知识库。

使用 `saturn mode install <git-url>` 从 Git 直接安装扩展包。扩展包包含 Mode 定义，以及所需的提示词、插件和技能。开发自己的扩展包可参阅 [Mode 开发指南](docs/mode-development.md)。

## 运行架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn 运行架构图" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

## 3 分钟快速开始

运行 CLI 需要 `Node.js >= 26`。通过 Git URL 安装 Mode 需要 Git。源码构建需要 `pnpm 12.18.0`，容器 Mode 需要相应的容器后端和镜像。

### 1. 安装 CLI（npm 一键安装或源码构建）

```bash
# 方式 A：通过 npm 全局安装（推荐）
npm install -g @saturn-universe/cli

# 方式 B：使用跨平台一键安装脚本（CLI + saturn-sandbox:latest 镜像）
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
# Windows PowerShell:
# irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex

# 方式 C：从源码构建并链接 CLI
git clone https://github.com/Saturn-Universe/Saturn.git && cd Saturn
pnpm install --frozen-lockfile && pnpm build && pnpm link:cli
```

### 2. 配置模型与凭据

```bash
saturn --version        # 查看当前 CLI 版本
saturn provider add     # 交互式连接服务商、保存凭据到 ~/.saturn/ 并选择模型
saturn doctor           # 诊断 Node.js、SQLite、Docker、配置和 Mode 包状态
```

### 3. 启动 Saturn 或安装外部 Mode

```bash
saturn --mode default@1
saturn mode list
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn mode check
saturn --mode wiki-query@1
# 用完后可按安装目录名卸载
saturn mode remove knowledge-wiki
```

运行 `saturn mode check <本地目录>` 可在安装前检查本地 Bundle。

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
image = "saturn-sandbox:latest"
network = "none"
fallback_policy = "fail_closed"
```

<details>
<summary>完整配置项与扩展说明（Provider 覆盖、MCP、Web Search、只读挂载、重型沙箱）</summary>

完整模板见 [`config.example.toml`](config.example.toml)，包含：
- `[providers.<id>.model_overrides."<model>"]`：自定义上下文窗口、输出上限与推理强度档位；
- `[mcp_servers.<name>]`：配置全局 stdio / Streamable HTTP MCP 服务与只读工具白名单；
- `[web_search]`：在 Host 侧开启在线检索与网页抓取（容器沙箱仍保持各自独立的网络策略）；
- `[modes."<ref>".sandbox]`：`per_run_and_worker` 容器生命周期、`/readonly/...` 只读挂载、资源配额与 `ttl` 保留策略。

</details>

## 安全隔离与信任边界

| 安全机制 | 默认行为与保障 |
| --- | --- |
| **多后端容器隔离** | 支持 `docker` / `gvisor` / `sysbox` 与 `per_run_and_worker` 作用域，每个并发子任务独享隔离容器 |
| **Fail-Closed 策略** | 容器不可用时默认直接拒绝执行，绝不回退宿主机（仅显式传入 `--allow-unsafe-sandbox-fallback` 时放行） |
| **工作区与凭据隔离** | 工作区快照自动排除 `.saturn/`、`.env*` 与非 `git` 路径的 `.git`；模型密钥留在宿主机，不挂载进容器 |
| **资源配额与 MCP 门控** | 限制 CPU / 内存 / PIDs / 磁盘软配额与网络模式（`none` / `internal` / `proxy`）；项目级 `.mcp.json` 需 `saturn mcp trust` 放行 |

## 常用交互与管理命令

- **会话与模式控制**：`/mode` 切换 Mode，`/resume` 从 SQLite 现场续跑，`/permission [strict|default|full]` 调整审批级别。
- **实时干预与看板**：`/steer` 运行中纠偏，`/btw` 零污染临时提问，`/board` 显示当前 Mode 插件提供的 WebUI 地址，`/usage` 查看用量。

```bash
# Skills · MCP · 沙箱生命周期管理
saturn skill add github:owner/repo/path/to/skill --scope user
saturn mcp trust
saturn sandbox list && saturn sandbox clean --older-than 24
```

## 常见问题

1. **Mode、Plugin、Skill、MCP 这四个概念有什么区别？**
   一句话分清：**Skill** 是教 Agent 干活的指令手册，**MCP** 是外部工具服务，**Plugin** 是挂载在 Host 里的 Cordis 扩展代码，而 **Mode** 是把提示词、Plugin、沙箱策略和看板打包在一起的工作流。日常使用只需要选 `--mode`，加零散能力用 Skill / MCP，封装整套工作流就写 Mode。
2. **一运行就提示沙箱不可用（没装 / 没开 Docker 能直接跑吗）？**
   配置为使用容器的 Mode 默认开启 `fail_closed` 容器隔离——没启动 Docker 或没准备好 `saturn-sandbox:latest` 镜像时会直接拒绝运行，防止 Agent 在宿主机上误跑危险命令或未知二进制。请先启动 Docker 并拉取镜像（或执行 `./docker/sandboxes/build.sh`）；仅在确认环境安全、临时本地调试时，可显式加上 `--allow-unsafe-sandbox-fallback`。
3. **怎么把自己的工具、MCP 工具或完整工作流接进 Saturn？**
   轻量场景可以直接把技能放进 `~/.saturn/skills/`，或用 `saturn mcp add` 挂载已有 MCP 服务；如果想把一整套领域工作流（提示词 + 专用工具 + 沙箱策略 + 看板）封装成独立 Mode，运行 `pnpm mode:create <name>` 生成 Bundle 模板，再用 `saturn mode install ./modes/<name>` 安装，详见 [Mode 开发指南](docs/mode-development.md)。

## 负责任使用

使用 Saturn 和外部 Mode 时，请遵守适用法律并取得所需授权。严禁任何未经授权的网络探测、攻击或数据窃取活动。使用本项目即表示你确认已获得目标系统的明确合法授权，并独立承担遵守所在司法辖区法律法规的全部责任。

## 文档

需要查阅 Mode 开发接口、完整配置模板或外部 Mode 安装说明，请参阅仓库内对应文档：

- **[Mode 快速入门](docs/mode-quickstart.zh-CN.md)**：使用 `pnpm mode:create` 从零生成并验证第一个只读 Mode。
- **[Mode 开发指南](docs/mode-development.md)**：`ModeDefinition` Schema、`@saturn-universe/plugin-sdk` v1、Cordis 插件注册与自定义 Mode 编写。
- **[配置模板](config.example.toml)**：Provider、权限默认项、MCP、Web Search、插件与自定义 Mode 完整配置示例。

报告安全漏洞请参阅 [SECURITY.md](SECURITY.md)；参与代码贡献与边界校验请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源许可

- **核心运行时与内置插件**：采用 `AGPL-3.0-only` 开源（见 [LICENSE](LICENSE)），修改后对外提供网络服务须遵循相应开源义务。
- **插件开发包（`@saturn-universe/plugin-sdk`）**：采用 `Apache-2.0` 开源（见 [packages/plugin-sdk/LICENSE](packages/plugin-sdk/LICENSE)），允许自由编写与分发独立插件及自定义 Mode。
- **署名与商业授权**：衍生分发须保留 [NOTICE](NOTICE) 中的版权与署名声明；闭源嵌入、OEM 分发或商业 SaaS 豁免请参阅 [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)。
