# Saturn 运行时稳定性 A–D 实现与验证

2026-12-23 · [原方案](runtime-stability-plan.zh-CN.md) · 基线 [30a1aecf](https://github.com/Saturn-Universe/Saturn/tree/30a1aecf) · Windows，Node.js 26.13.1。本文记录第一阶段结果，后续见 [E–H 与 Windows 进程回收验证](runtime-stability-results-eh.zh-CN.md)。

## 改动与使用

| 项目                                                                                                                             | 行为                                                                                                                                                                                                             | 排查入口                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A · [#293](https://github.com/Saturn-Universe/Saturn/issues/293)、[#295.4](https://github.com/Saturn-Universe/Saturn/issues/295) | 内置本地 `write_file`、`edit_file` 在取消时最多额外等待 250 ms。提交前取消会标明目标未改以及新建父目录数。确认 link 或 rename 成功后保留提交结果和 SHA-256。未确认的写入保留未知状态，原尝试迟到后有证据才对账。 | [本地文件](../packages/tools/src/workspace.ts)、[执行器](../packages/tools/src/executor.ts)、[结果视图](../packages/storage/src/database-schema.ts)          |
| B · [#290](https://github.com/Saturn-Universe/Saturn/issues/290)、[#291](https://github.com/Saturn-Universe/Saturn/issues/291)   | 记录自动整理的起点、触发阈值、分段耗时、摘要尝试和终态。主模型、Worker、摘要和预热共用发送与队列计时。TUI 区分等待配额、裁剪、本地保留、等待后台、生成和重试。                                                   | [运行时计时](../packages/runtime/src/request-trace.ts)、[TUI](../apps/cli/src/tui.ts)、[回放测试](../tests/request-trace.test.ts)                            |
| C · #290                                                                                                                         | 先校验已就绪的候选，随后裁剪、重算和本地保留。请求仍满足硬预算时可直接发送。硬溢出只在输入缩小时重试。等待后台、远程生成、退避和纠正共用剩余期限。                                                               | [主循环](../packages/runtime/src/agent-loop.ts)、[摘要](../packages/runtime/src/compaction.ts)、[后台整理](../packages/runtime/src/background-compaction.ts) |
| D · #291                                                                                                                         | 同一 Host 的同一 Provider 注册表快照及策略内，按凭据引用共享配额，按端点跟踪 DNS 故障。主请求优先，Worker 按会话轮转，预热没有余量就放弃。429 冷却后先探测再逐步恢复。                                           | [调度](../packages/model/src/admission.ts)、[路由](../packages/model/src/pool.ts)、[发包](../packages/model/src/index.ts)                                    |

本地整理只处理已完成且可验证的历史。保留文本、工具参数、结果标识和已知副作用，连续重复行可用原文和次数表达。只有具备 `read_tool_result` 时才将可回查的工具成功输出折叠。图片、未配对调用、未知副作用或没有节省的候选会被放弃。原始事件仍可回放。A–D 阶段的后台候选只在同一轮内使用。E 已增加跨轮复用与重新校验。

### 可调参数

默认启用。池内每个凭据并发为 2，整池为 4。单 Provider 默认为 5，允许默认的 4 个 Worker 同时工作，另留 1 个前台名额。显式限制以两项中更小的值约束单 Provider。可在 [Host 配置](../config.example.toml) 的现有 `[host]` 段里设置 `model_admission = { member_limit = 2, group_limit = 4 }`，或用 `model_admission = false` 关闭新增调度。修改后重启 Host。旧版池路由自身的冷却仍然生效。

Mode 的 `compaction.threshold_tokens` 是可选的正整数。提交 Run 时对应 `config.compaction.thresholdTokens`。它与比例阈值、预留计算结果取最小值，只会提前触发软整理。保留模型的硬输入限制。手动整理继续使用原入口。

### 诊断

在加载 Saturn 解码函数的 SQLite 连接里执行。派生视图在打开数据库时创建，不改变已有迁移校验值。工具查询应指定当前投影的 generation。

```sql
SELECT position, purpose, request_id, operation_id, dispatched, pool_member,
       queue_ms, first_token_ms, elapsed_ms, input_tokens, output_tokens, error_code
FROM model_attempt_timings WHERE run_id = :run_id ORDER BY position;

SELECT position, event_type, json_extract(payload_json, '$.operationId') AS operation_id,
       json_extract(payload_json, '$.outcome') AS outcome,
       json_extract(payload_json, '$.reason') AS reason
FROM events_decoded WHERE run_id = :run_id AND event_type LIKE 'compaction.%' ORDER BY position;

SELECT status, outcome, count(*) AS calls
FROM tool_call_outcomes WHERE run_id = :run_id AND generation = :generation
GROUP BY status, outcome;
```

- `dispatched=1` 表示网关进入实际发送路径，不能证明远端已收到。0 表示本地排队或拒绝，没有发出。NULL 表示旧记录或网关缺少证据。不要将每条 `rate_limit` 都算成远程 429。
- `first_token_ms` 从模型尝试开始计时，包含该次排队。可见正文或工具增量才算首次输出。无增量时使用返回完整结果的时刻。心跳和推理状态不计入。自动整理的操作耗时另看 `compaction.started` 和对应的 `compaction.completed` 或 `compaction.failed`。预热被采用时通过 `sourceOperationId` 回查，摘要诊断不会创建普通模型步骤或重复计费。
- `status` 仍表示工具生命周期。未决的 `outcome` 为空，终态区分成功、失败、拒绝、审批否决、取消和未知。遇到 `TOOL_UNAVAILABLE`，先查请求名、规范名、作用域、冻结版本、定义摘要和已观察到的插件版本。没有用户当时的插件快照，尚未确认 `send_message` 失效的具体原因。不会自动绑定同名新版本。

## 同输入对照

在独立目录中运行基线和工作区，用相同的测试输入和计时点。时间单位为 ms。p50、p95 使用排序后第 15 和第 29 个值，各有 30 次样本。

| 场景                          |  基线 p50 / p95 |  改后 p50 / p95 | 核对                                                                                                       |
| ----------------------------- | --------------: | --------------: | ---------------------------------------------------------------------------------------------------------- |
| 已完成前缀的整理              |   59.86 / 61.78 |     0.58 / 1.02 | 模拟摘要固定等 50 ms，调用由 30 降为 0。约束、未完成事项、路径与结果 ID 两边均保留 30/30                   |
| 97 轮、3,447 步的安全前缀选择 | 120.26 / 280.43 |    8.95 / 18.14 | 合成 3,350 对工具调用和结果及 97 个最终回复。配对检查改用集合，两边选择相同边界。只测本地选择              |
| 提交写入时取消至执行器返回    |    7.90 / 10.67 |   12.61 / 25.24 | 对真实 link 注入取消，磁盘均正确，只执行一次。基线 30 次未知，改后 30 次确认成功。多花的时间用于确认与落账 |
| 提交追问到首次主请求          |   80.42 / 89.29 |   39.42 / 49.25 | 三轮回放，首个主请求到达本地 HTTP 服务                                                                     |
| 提交追问到本轮完成            | 131.95 / 159.98 | 113.91 / 145.87 | SQLite、Host 文件工具和旧文件保护均参与，文件内容在计时后读回                                              |

三轮回放先写入构造的历史和未完成约束，随后更正目标路径，第三轮模拟上下文压力。模型根据实际收到的历史决定文件路径和中文内容。基线和改后均逐次确认 `latest/report.txt` 内容及旧 `report.txt` 未改，摘要请求 30 → 0。上表最后两行在全量回归结束后交错运行，每组 10 次，顺序为旧、新、新、旧、旧、新。按版本合并原始样本后计算分位数。首个主请求 p50 缩短约 51%，整轮 p50 缩短约 14%。

首轮导出与全量回归并发执行，首次主请求 p50 为 86.64 → 53.04，整轮 p50 为 147.93 → 161.44，p95 为 172.04 → 295.43。该轮负载不稳定，保留以说明尾延迟风险。以上回放使用本地模型替身，不代表线上模型、真实 Docker 导出或原始长会话的端到端速度。

### 31 个 Worker 和 1 个前台请求

双成员、轮转、每次发送耗时 10 ms，虚拟时钟，单次请求不做应用层重试。每个场景发送峰值从 32 降到 4，单成员从 16 降到 2。前台在 0 ms 获得名额。冷却期违规发送和结束后占用的槽位均为 0。

| 模拟条件                           | 成功请求数，基线 → 改后 | 整批结束时间，基线 → 改后 | 改后发送等待 p95 |
| ---------------------------------- | ----------------------: | ------------------------: | ---------------: |
| 健康                               |                 32 → 32 |                  10 → 110 |               90 |
| 一个成员返回 429                   |                 16 → 30 |                  10 → 150 |              140 |
| 一个端点 DNS 故障                  |                 16 → 30 |                  10 → 150 |              140 |
| 两个成员均返回 429，要求等待 40 秒 |                  0 → 28 |               10 → 40,110 |           40,100 |

健康端点的批量吞吐下降，额度充足时可提高上限。故障场景中，基线很快结束是因为大量请求立即失败。新策略把尚未发送的请求留在队列里，整池恢复时每个成员只放 1 个探测请求。不同进程、注册表快照以及同一密钥的不同引用不会自动共享内存状态。

## 验证与复现

- 13 个包构建、TypeScript、项目依赖边界、代码 lint、Prettier、SQLite 原生冒烟和 `git diff --check` 通过。
- 第二轮全量 Vitest 使用 4 个并行进程，2,836 项通过、6 项失败、25 项跳过。1 项涉及上游溢出后估算器改变读数，已改用同一阶段的估算并在持平时比较实际输入大小。另 5 项为 Windows 进程终止时未确认退出，在前一轮 3 进程测试中均通过，单独串行复测 5/5 通过。尚未定位并发时偶发失败的根因。
- 修复后覆盖溢出、恢复、摘要和回放的复测通过 133 项，最后一组 11 个文件通过 224 项、2 项跳过。复测与全量覆盖有重叠，不能相加。全量失败项均已复测通过，未取得一次性全绿的全量结果。

基线目录使用独立构建和工作区包解析。比较前将下列同名测试文件复制到隔离基线相同位置，保留各自版本的生产代码。对比期间不要在用户工作区切换分支。以下为 PowerShell 命令。

```powershell
node scripts/build.mjs
node scripts/typecheck.mjs
node scripts/check-project-boundaries.mjs
node scripts/lint.mjs
node scripts/native-sqlite-smoke.cjs
node node_modules/vitest/vitest.mjs run --maxWorkers=4 --testTimeout=60000 --hookTimeout=60000
node node_modules/vitest/vitest.mjs run tests/cordis-plugin-bindings.test.ts tests/cli-single-agent.test.ts -t 'recovers managed processes|settles a confirmed process timeout|recovers a managed process across|recovers the Host when process|stops a managed service' --maxWorkers=1 --testTimeout=60000 --hookTimeout=60000

$env:SATURN_COMPACTION_BENCH='1'
node node_modules/vitest/vitest.mjs run tests/compaction-latency.test.ts tests/compaction-prefix-bench.test.ts -t 'offline completed prefix benchmark|selects a paired prefix' --maxWorkers=1 --silent=false
$env:SATURN_EXPORT_BENCH='10'
node node_modules/vitest/vitest.mjs run tests/compaction-export-bench.test.ts --maxWorkers=1 --silent=false
$env:SATURN_FILE_CANCEL_BENCH='1'
node node_modules/vitest/vitest.mjs run packages/tools/test/file-cancellation.test.ts -t 'measures 30' --testTimeout=60000
$env:SATURN_MODEL_BENCH='1'  # 在基线中改为 'baseline'
node node_modules/vitest/vitest.mjs run packages/model/src/provider-registry.test.ts -t 'replays 31' --silent=false
```

文件取消基准输出到各目录的 `.tmp/file-cancellation.json`。其余指标见测试标准输出。网关冷却用虚拟时钟单测，运行时的虚拟故障恢复用例单独关闭真实时钟调度，并另测默认开启时的跨会话冷却、短期限和单探测恢复。测试未调用付费模型，没有复现进程在文件系统提交瞬间被强杀的全部组合。
