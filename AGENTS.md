# Saturn 开发指南

Saturn 是本地多智能体运行时。改动运行逻辑时，既要检查当前 Run 的表现，也要检查进程重启后能否从历史事件恢复相同状态。

## 先找改动归属

- `packages/core` 定义契约，`packages/projections` 从事件推导状态。两者保持确定性，时间、随机值和外部 I/O 结果由调用方提供。持久化逻辑放在 `packages/storage`。
- `packages/runtime` 负责编排，`apps/runtime-host` 组装具体实现。内置 Cordis 插件在 `apps/runtime-host/src/cordis/`。Cordis 在 `packages/plugin-sdk` 中仅作可选 peer，模型厂商 SDK 集中在 `packages/model`。
- CLI 和 TUI 从 `apps/cli` 入手，跨端消息先查 `packages/protocol`。新增包依赖前看 `scripts/check-project-boundaries.mjs`，使用包的公开入口，不跨包引用内部源码。
- 改 `packages/core/src/contracts.ts` 中的生成源类型后，运行 `pnpm generate` 并检查差异。修改生成器或源契约，避免手改生成结果。

## 容易遗漏的回归

- 改事件、存储或恢复流程时，用旧记录验证读取和重放，覆盖中断后重试，检查事件顺序、游标和重复副作用。存储优化同时记录数据规模、耗时和峰值内存。
- 改远程协作、工具授权或沙箱时，覆盖拒绝路径和角色隔离。检查日志、导出和容器环境不会泄露宿主凭据。测试使用临时工作区，保留用户的 `.saturn/` 和 `.env`。
- 改 CLI 命令或默认配置时，核对帮助输出、`README.md`、`README.en.md` 和相关示例。外部 Mode 兼容性查 `docs/mode-development.md`，远程访问查 `docs/remote-access.md`。

## README 编写与发版检查

- **发版时先核对，按需修改。** 只有现有说明失效、安装或上手步骤改变、核心使用场景值得补充时，才改 README。先问一句「即使读者不知道这次发了什么版，这段内容还有用吗？」如果只是说明本版改了什么，就写入 Saturn-docs 的 `docs/changelog.md` 和 `docs/en/changelog.md`。README 和常规指南不逐版追加功能、修复清单或性能数字。
- **让读者在仓库里就能上手。** 快速开始只讲必要环境、默认安装与启动、连接模型和第一个可照做的任务。保留显眼的「其他安装方式」入口，用 `<details>` 分别展开源码构建与链接、一键安装脚本和 dev 通道。给出完整命令，不能只留文档站链接。
- **用场景介绍主要功能。** 从读者要解决的问题出发，用简短示例展示多 Agent 分工、Mode 切换、协作或沙箱。优先改写已有段落，避免为每个新功能单开一节。完整快捷键、配置项、缓存机制和故障排查放在对应指南，按需链接。
- **按阅读顺序检查排版。** 标题便于扫读，段落简短，命令可复制。比较选项时用表格，较长的可选步骤和技术细节按需折叠。发布前同步核对 `README.md` 和 `README.en.md` 的内容与示例，预览展开和收起两种状态，确认主线连贯、源码安装容易找到、链接和命令有效。

## 在仓库根目录验收

使用 Node.js 26+ 和根 `package.json` 的 `packageManager` 指定的 pnpm。首次安装运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。打包与验收脚本使用 Python 3.12。

- 纯文档改动检查路径、链接和示例命令。代码改动先跑相关测试，例如 `pnpm test tests/cli-repl.test.ts`。跨包回归用例放在 `tests/`。
- `pnpm verify --workspace` 检查依赖边界、构建、类型和 lint，不含测试。跨包行为变更或发布前运行 `pnpm verify`，它还会跑 Vitest 和 SQLite 原生模块冒烟测试。
- 真实 Provider 冒烟测试会向配置的服务发请求。仅在明确需要且已获授权时启用 `SATURN_ENABLE_REAL_PROVIDER_SMOKE=1`，不要把它设成全局默认值。
- 提交和发布约定见 `CONTRIBUTING.md`。需要提交时沿用英文 Conventional Commits。版本调整使用 `pnpm version:bump`，日常修复不顺带改版本。
