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
  Saturn 是面向安全分析和工程开发的本地多智能体运行时。多个 Agent 可以在同一工作区分工协作，在独立容器里运行工具。切换 Mode 就能换一套工具和工作流程。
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

准备好 [Node.js 26 或更高版本](https://nodejs.org/)，在项目目录中运行以下命令。默认模式无需 Docker。

```bash
npm install -g @saturn-universe/cli
saturn
```

首次启动时按提示选择模型，或输入 `/provider` 打开配置向导。接下来可以试试这个任务。

> 这个项目怎么跑起来？请查一下启动脚本和示例配置，给我一份最短的操作步骤。先不要改文件。

在 `/provider` 或 Web 设置中保存本地模型服务后，新任务会自动使用更新后的配置。运行中的任务和它之后创建的 Worker 继续使用原配置。工作区配置优先于同名的用户级服务。

使用智谱或 Z.AI 时，在 `/provider` 搜索 `GLM`，按账号地区选择 Coding Plan 或按量计费。国内套餐也可直接运行 `saturn provider add zhipu-coding`。[GLM 接入指南](docs/glm.md) 列出了四条线路。使用智谱、Z.AI 的 Coding Plan 或 OpenCode Go 官方单密钥端点时，`/model` 显示当前套餐的剩余额度，`/model --info` 查看明细。按量线路不显示套餐额度。

手动添加模型时，`saturn provider add` 可从内置数据和 models.dev 的公开目录补全参数。`--offline` 或 `--no-probe` 只用本地数据，`--no-probe --online` 只联网更新目录。用 `saturn provider list --json` 核对参数和来源，再用 `saturn provider test 服务名/模型名` 发送真实请求。若推理用尽输出预算，文本测试最多重试一次。另见[推理档位和预算](docs/reasoning.md)与[多密钥和模型池](docs/model-pools.md)。

只用浏览器时，安装 `npm install -g @saturn-universe/web@dev`，在项目目录运行 `saturn-web --open`。它会启动或复用该目录的 Host。CLI 和 Web 可独立安装。Web 使用独立版本号。若在同一 npm 全局目录安装了同次发布的两个包，也可运行 `saturn init --start-host`，再运行 `saturn web --open`。团队部署和反向代理示例见 [Web 网关指南](docs/web-gateway.md)。

### 其他安装方式

<details>
<summary><strong>从源码安装</strong> · Git 和 pnpm 12.18.0</summary>

```bash
git clone https://github.com/Saturn-Universe/Saturn.git
cd Saturn
pnpm install --frozen-lockfile
pnpm build
pnpm link:cli
saturn --version
```

`pnpm link:cli` 让 `saturn` 指向这份源码的构建产物。请保留仓库目录，更新源码后重新运行 `pnpm build`。如果终端找不到 `saturn`，将安装时提示的目录加入 `PATH`。

</details>

<details>
<summary><strong>一键安装 CLI 和沙箱镜像</strong> · macOS、Linux、Windows</summary>

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex
```

脚本会安装 CLI，并在 Docker 可用时拉取沙箱镜像。

</details>

<details>
<summary><strong>试用开发预览版</strong> · npm dev 通道</summary>

```bash
npm install -g @saturn-universe/cli@dev
```

运行 `npm install -g @saturn-universe/cli@latest` 切回默认通道。

</details>

## 多个 Agent 如何分工

如果项目在本地跑得通，到了 CI 却失败了，可以让多个 Agent 分头排查。

```text
/team 分别检查启动脚本和测试配置，列出本地与 CI 的差异，标明出处。
```

- **看进度**　输入 `/team` 查看各个 Agent 正在做什么。
- **补充要求**　任务运行时输入「也检查一下 Windows 下的启动步骤」，按 Enter 发送。
- **稍后继续**　输入 `/exit` 后，任务默认在后台继续。再次启动 `saturn`，用 `/resume` 回到原会话。

## Mode 生态与热切换

日常开发可以直接用内置的 `default@1`。需要专门的工具和工作流程时，可以从 Git 仓库安装其他 Mode。

| Mode | 适用场景 | 隔离策略 |
| --- | --- | --- |
| **`default@1`**（内置） | 日常代码开发、多模态分析与多智能体协作 | 宿主机直接运行 |
| **[Arena Mode](https://github.com/Saturn-Universe/arena-mode)**（`arena@1`） | 通用比赛与综合攻防编排、可插拔一次性平台适配器与实时看板 | Docker · 每 Worker 独立容器 |
| **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** | 从原始资料构建可审核、可溯源的本地知识库 | 宿主机 / 可选沙箱 |

例如，想把项目资料整理成带出处的知识库，可以安装 Knowledge Wiki 并启动建库会话。

```bash
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn --mode wiki-build@1
```

建库完成后，在当前会话输入 `/mode` 并按 Enter，选择 `wiki-query@1`，就可以提问并核对原文。也可以直接输入 `/mode wiki-query@1`。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-mode-bundle-lifecycle-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-mode-bundle-lifecycle-light.svg">
  <img alt="Mode Bundle v1 生命周期与热切换" src="docs/assets/saturn-mode-bundle-lifecycle-light.svg" width="100%">
</picture>

想自己开发 Mode，可以用 `saturn mode create my-mode` 生成项目骨架，再按 [Mode 开发指南](https://saturn-universe.github.io/Saturn-docs/developer/mode-development) 添加工具。

## 多角色远程团队协作

Saturn 让团队成员在同一个工作区查看进度、分派任务或审批操作。模型配置和凭据保留在 Host 上。

| 角色 | 在授权范围内可以做什么 |
| --- | --- |
| `observer` | 查看会话、Agent 进度和审批结果 |
| `collaborator` | 创建会话、分派任务、向 Agent 补充要求 |
| `lead` | 审批工具调用、回应人工请求、取消或恢复任务 |

<details>
<summary><strong>在本机试用协作</strong> · 启动网关、邀请成员、登录</summary>

在项目目录中运行 `saturn serve`，保持终端打开。另开一个终端，在同一目录生成一次性邀请码。

```bash
saturn access invite --name alice --role collaborator
```

在本机以受邀成员的身份登录，按提示输入邀请码。登录后可以用 `team-box` 这个别名连接工作区。

```bash
saturn access login --remote http://127.0.0.1:4096 --as team-box
saturn --remote team-box
```

默认网关只监听本机。跨设备连接请参阅[远程部署指南](docs/remote-access.md)。

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-cli-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-cli-architecture-light.svg">
  <img alt="CLI 与远程协作网关架构" src="docs/assets/saturn-cli-architecture-light.svg" width="100%">
</picture>

## 零凭据容器沙箱

需要隔离时，Mode 可以让工具在容器中执行，模型凭据留在 Host 上。Saturn 支持 Docker、gVisor 和 Sysbox。想在 Windows 或 Linux 上离线处理文件，也可以从源码试用[原生沙箱与成果导出](docs/native-sandbox.md)。

- **任务隔离**　选择 `per_run_and_worker` 后，每个 Worker 使用独立容器。沙箱不可用时，默认的 `fail_closed` 策略会阻止工具回退到宿主机执行。
- **网络访问**　启用 `strict_proxy` 后，容器无法直连公网。Host 代理按白名单放行请求，并按需添加凭据。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-sandbox-network-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-sandbox-network-light.svg">
  <img alt="沙箱执行与 strict_proxy 网络隔离" src="docs/assets/saturn-sandbox-network-light.svg" width="100%">
</picture>

## 运行架构

Saturn 通过 [Cordis](https://github.com/cordiverse/cordis) 加载 Mode 插件。Host 将任务事件写入 SQLite，你可以关闭终端，稍后重新打开会话查看执行过程。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn 运行架构图" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

<details>
<summary>事件溯源原理与单次 Run 执行流程图</summary>

<br>

**事件溯源与进度流**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-runtime-principles-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-runtime-principles-light.svg">
  <img alt="Saturn 事件溯源运行原理" src="docs/assets/saturn-runtime-principles-light.svg" width="100%">
</picture>

**单次 Run 的执行流程**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-execution-flow-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-execution-flow-light.svg">
  <img alt="Saturn 单次 Run 执行流程图" src="docs/assets/saturn-execution-flow-light.svg" width="100%">
</picture>

</details>

## 文档与参考

| 主题 | 链接 |
| --- | --- |
| **终端与脚本** | [TUI 工作流](https://saturn-universe.github.io/Saturn-docs/guide/tui-and-workflow) · [CLI 命令参考](https://saturn-universe.github.io/Saturn-docs/reference/cli-and-slash) · [终端主题](https://saturn-universe.github.io/Saturn-docs/guide/themes) |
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
