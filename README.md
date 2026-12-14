<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-wordmark-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-wordmark-light.png">
    <img src="docs/assets/saturn-wordmark-light.png" width="420" alt="Saturn">
  </picture>
</h1>

<p><strong>中文</strong> · <a href="README.en.md">English</a></p>

<h3>一切安全框架皆 Mode</h3>

<p>
  面向安全分析与工程工作流的本地多智能体运行时——基于 <a href="https://github.com/cordiverse/cordis">Cordis</a> 组装可热切换的 Mode，原生集成零凭据容器沙箱、多智能体事件溯源与多角色远程团队协作。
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
  <a href="#快速开始">快速开始</a> ·
  <a href="https://saturn-universe.github.io/Saturn-docs/changelog">更新日志</a> ·
  <a href="#mode-生态与热切换">Mode 生态</a> ·
  <a href="#多角色远程团队协作">远程协作</a> ·
  <a href="#零凭据容器沙箱">沙箱隔离</a> ·
  <a href="#运行架构">运行架构</a>
</p>

</div>

https://github.com/user-attachments/assets/33dd19a6-4703-4383-af57-bba2f77fc852

## 快速开始

在项目目录里运行以下两条命令。需要 Node.js 26 或更高版本。

```bash
npm install -g @saturn-universe/cli
saturn
```

首次启动时按提示连接模型，然后试着交给 Saturn 一个任务。

> 看看这个项目怎么启动，给第一次接手它的同事写一段本地运行说明。

想暂时关闭界面，可输入 `/exit`。默认情况下，工作区 Host 会继续执行已提交的任务。若希望最后一个本地 TUI 退出后在任务结束时自动关停 Host，可在 `config.toml` 的 `[host]` 下设置 `exit_policy = "if_idle"`。`"keep_alive"` 为默认值，`"shutdown"` 会请求立即关停，可能中断未完成的任务。再次运行 `saturn` 后，用 `/resume` 打开原来的会话。详见 [TUI 使用指南](https://saturn-universe.github.io/Saturn-docs/guide/tui-and-workflow)。

**本地 TUI（dev 通道）**　运行中按 `Enter` 给当前任务补充要求，按 `Tab` 把消息留给下一轮。用 `/queue` 编辑待发消息，用 `/shortcuts` 查看快捷键。要查看其他工作区的 Host，运行 `saturn hosts` 或输入 `/hosts`。详见[终端使用指南](docs/interaction-preview.zh-CN.md)。

当 Saturn 在后台恢复大型归档时，可用 `/resume` 翻页查找会话，或用 `saturn --session <id>` 直接打开。部分会话会先显示上次压缩时的对话节选，可能缺少最新消息。Host 就绪后会加载正式历史。等待启动时可以输入任务，看到「Esc 撤回」提示时可按 Esc 取回草稿。

大型工作区在自动压缩历史时会预先生成 `runtime.sqlite.query-cache`，供下次启动复用。首次打开已有归档，或缓存缺失、损坏、过期时，需要重新生成。缓存包含会话数据，应与数据库同样保护，无需备份，可在关停 Host 后删除。持久缓存最大约 192 MiB。在 Linux 上，Host 还会使用私有临时文件存放展开的查询表，缓存命中时最多需要额外约 768 MiB 磁盘空间，关闭连接后释放。

在全屏终端中输入 `/theme` 切换明暗，或用 `/theme list` 和方向键预览主题。按 Enter 应用，输入 `/theme --save` 保存偏好。想自己配色，可以从 [Harbor 示例](theme.example.toml) 和 [自定义主题指南](https://saturn-universe.github.io/Saturn-docs/guide/themes) 开始。

脚本也可以用 `saturn exec --text-file task.md --permission-mode strict` 执行 UTF-8 任务文件。从管道或重定向读取任务时，把 `--text-file task.md` 换成 `--stdin`。详见 [CLI 命令参考](https://saturn-universe.github.io/Saturn-docs/reference/cli-and-slash)。

<details>
<summary>其他安装方式（含沙箱镜像一键脚本 / 源码构建）</summary>

预发行版可以用 `npm install -g @saturn-universe/cli@dev` 安装。

**一键安装 CLI 与容器镜像**（宿主机直跑无需 Docker；未启动 Docker 时会自动跳过镜像拉取，也可传入 `--no-docker` / `-NoDocker` 跳过，或 `--registry` / `-Registry` 指定 npm 镜像源）：

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex
```

**从源码构建**（需 Git 与 pnpm `12.18.0`）：

```bash
git clone https://github.com/Saturn-Universe/Saturn.git && cd Saturn
pnpm install --frozen-lockfile && pnpm build && pnpm link:cli
```

</details>

## 核心特色

- 用 **Mode** 切换工作方式。内置模式可以直接改代码，知识库模式可以把分散的项目资料整理成带出处的文档。
- 把代码和测试交给不同的**子代理**并行检查。你可以查看各自的进度，随时补充线索或调整方向。
- 邀请同事加入**同一个工作区**，按角色查看进度、分派任务或审批操作。
- 需要隔离时，让工具在**容器沙箱**里执行，模型服务的密钥留在宿主机。

## Mode 生态与热切换

内置 `default@1` 覆盖日常开发；安全与领域工作流以独立 **Mode Bundle v1** 仓库分发，一行命令安装：

| Mode | 适用场景 | 隔离策略 |
| --- | --- | --- |
| **`default@1`**（内置） | 日常代码开发、多模态分析与多智能体协作 | 宿主机直接运行 |
| **[CTF Mode](https://github.com/Saturn-Universe/ctf-mode)**（`ctf@1`） | CTF 自动化解题、按题归档证据与实时 3D Web 看板 | Docker · 每 Worker 独立容器 |
| **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** | 从原始资料构建可审核、可溯源的本地知识库 | 宿主机 / 可选沙箱 |

```bash
saturn mode create my-mode
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn --mode wiki-build@1
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-mode-bundle-lifecycle-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-mode-bundle-lifecycle-light.svg">
  <img alt="Mode Bundle v1 生命周期与热切换" src="docs/assets/saturn-mode-bundle-lifecycle-light.svg" width="100%">
</picture>

> 想封装自己的安全或工程框架？查看 **[Mode Bundle v1 开发指南](https://saturn-universe.github.io/Saturn-docs/developer/mode-development)** 或 **[用 AI 写一个自定义 Mode](https://saturn-universe.github.io/Saturn-docs/developer/ai-mode-development)**。

## 多角色远程团队协作

一台宿主机跑 `saturn serve` 暴露受控网关，多人通过单次邀请码按角色接入同一工作区，模型配置与凭据始终留在 Host 侧：

```bash
# 服务端发布网关并签发邀请码
saturn serve
saturn access invite --name alice --role collaborator

# 队员本地接入（支持 TUI 交互、实时纠偏与 Web 看板联动）
saturn --remote team-box
```

| 角色 | 权限边界 |
| --- | --- |
| **`observer`** | 只读查看授权会话、子代理状态、游标进度流与审批结果 |
| **`collaborator`** | 发起任务、向子代理发言、`/btw` 旁白、实时 `/steer` 纠偏与提交看板 `planner_hint` |
| **`lead`** | 完整运行控制权：远程审批工具调用、`/respond` 回应人工请求、停用 Worker 与取消/恢复运行 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-cli-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-cli-architecture-light.svg">
  <img alt="CLI 与远程协作网关架构" src="docs/assets/saturn-cli-architecture-light.svg" width="100%">
</picture>

## 零凭据容器沙箱

面向不可信代码执行与安全分析场景，Saturn 将**执行环境**与**宿主凭据**彻底隔离：

- **强隔离后端**：支持 Docker / gVisor / Sysbox，配置 `per_run_and_worker` 时每个 Worker 独享容器，容器不可用时默认 `fail_closed` 拒绝回退宿主机。
- **`strict_proxy` 零密钥出站**：容器默认 `--network=none` 阻断直连公网，仅通过宿主侧代理放行白名单域名并由宿主侧注入凭据——代理退出即断网，容器内零真实 Token。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-sandbox-network-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-sandbox-network-light.svg">
  <img alt="沙箱执行与 strict_proxy 网络隔离" src="docs/assets/saturn-sandbox-network-light.svg" width="100%">
</picture>

## 运行架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn 运行架构图" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

<details>
<summary>展开查看：事件溯源运行原理 &amp; 单次 Run 执行流程图（GB/T 1526）</summary>

<br>

**事件溯源与游标进度流**（所有状态写入 SQLite Append-Only EventLog，支持 CAS 崩溃恢复与纯函数投影）：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-runtime-principles-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-runtime-principles-light.svg">
  <img alt="Saturn 事件溯源运行原理" src="docs/assets/saturn-runtime-principles-light.svg" width="100%">
</picture>

**单次 Run 执行流程图**（涵盖准入冻结、模型推理、工具沙箱子流程、完成守卫续跑与预算/中断退出）：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-execution-flow-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-execution-flow-light.svg">
  <img alt="Saturn 单次 Run 执行流程图" src="docs/assets/saturn-execution-flow-light.svg" width="100%">
</picture>

</details>

## 文档与参考

完整中英文指南请访问 **[Saturn Docs](https://saturn-universe.github.io/Saturn-docs/)**：

| 主题 | 链接 |
| --- | --- |
| **TUI 工作台与常用命令** | [TUI 与工作流指南](https://saturn-universe.github.io/Saturn-docs/guide/tui-and-workflow) · `/provider` `/mode` `/steer` `/team` `/resume` `/respond` |
| **`config.toml` 全量配置** | [配置参考文档](https://saturn-universe.github.io/Saturn-docs/reference/configuration) · [仓库配置模板](config.example.toml) |
| **架构与运行原理** | [架构与原理全景](https://saturn-universe.github.io/Saturn-docs/guide/architecture) · [Mode 与沙箱安全](https://saturn-universe.github.io/Saturn-docs/guide/modes-and-sandboxes) |
| **远程团队协作与部署** | [远程协作在线指南](https://saturn-universe.github.io/Saturn-docs/guide/remote-collaboration) · [仓库部署文档](docs/remote-access.md) |
| **自定义 Mode 开发** | [Mode 开发指南](https://saturn-universe.github.io/Saturn-docs/developer/mode-development) · [AI 辅助开发 Mode](https://saturn-universe.github.io/Saturn-docs/developer/ai-mode-development) · [快速入门](docs/mode-quickstart.zh-CN.md) |

> [!IMPORTANT]
> **负责任使用**：使用 Saturn 及外部 Mode 时须遵守适用法律法规并取得目标系统的明确合法授权，严禁任何未经授权的探测、攻击或数据窃取活动。漏洞报告请参阅 [SECURITY.md](SECURITY.md)，贡献代码请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源许可

- **核心运行时与内置插件**：`AGPL-3.0-only`（见 [LICENSE](LICENSE)）
- **插件开发包（`@saturn-universe/plugin-sdk`）**：`Apache-2.0`（见 [packages/plugin-sdk/LICENSE](packages/plugin-sdk/LICENSE)），允许自由编写和分发独立插件与自定义 Mode
- **署名与商业授权**：衍生分发须保留 [NOTICE](NOTICE) 声明；闭源嵌入、OEM 或商业 SaaS 豁免请见 [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)
