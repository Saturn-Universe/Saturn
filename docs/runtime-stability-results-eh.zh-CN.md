# Saturn 长会话与多 Agent 稳定性验证 · E–H

2026-12-23 · [设计与问题清单](runtime-stability-plan.zh-CN.md) · [A–D 结果](runtime-stability-results.zh-CN.md) · 对照版本 [923f2cad](https://github.com/Saturn-Universe/Saturn/tree/923f2cad) 已包含 A–D。测试用 Node.js 26.13.1。除 Host 长采样外，主要回归和压测在 Windows 上完成。结果对应开发分支。

## E · 跨轮复用和增量整理

[缓存](../packages/runtime/src/background-compaction.ts)只接收正常结束时已经准备好、尚未提交、绑定了模型的摘要。每个 Agent 会话保留一份，单 Host 最多 64 份，5 分钟过期。结束时取消仍在进行的请求，候选不携带旧路由或取消信号。下一轮采用时重新验证身份、工作区、模型绑定、Mode、工具、策略、序列、前缀、裁剪和未决请求。取消、关闭或不兼容的变更会丢弃候选。关闭某个 Mode 的预热可设置 `[modes."example@1".compaction]` 下的 `prewarm = false`，仍可在前台处理硬预算。

[增量摘要](../packages/runtime/src/compaction.ts)沿用上一份摘要和新完成的部分，附带最近 16 个可见、已确认成功的写入或编辑路径和工具调用 ID。未知副作用、已裁剪的结果、运行时提醒不会被当作已确认产物或用户约束。真实 SQLite 用例验证了三轮之间的采用、重开与重建。

[离线回放](../tests/compaction-latency.test.ts)每次先完成预热，再切换到新的 Run 和信号，并追加一条追问。每组 30 次，模拟摘要延迟 50 ms，前台计时从尝试采用到提交完成。两版使用同一份测试，基线按其原有语义在轮末清除准备结果。

| 指标                           |           A–D |         E–H |
| ------------------------------ | ------------: | ----------: |
| 前台 p50 / p95，ms             | 62.15 / 70.23 | 0.40 / 0.87 |
| 摘要调用                       |            60 |          30 |
| 未采用的模拟 token             |        45,600 |           0 |
| 四项合成事实写盘并读回完全一致 |         30/30 |       30/30 |

独立首轮的 p95 为 62.52 → 0.71 ms。模拟 token 固定按每次 1,520 计。数据只覆盖已就绪且有效的命中路径，未计普通模型生成时间，也不能用于推断线上命中率。

### 真实模型与压缩

[真实冒烟测试](../tests/real-context-smoke.test.ts)通过 Saturn Gateway 将同样的两轮合成历史送入摘要生成器，再将返回的摘要交给运行时调用同一模型，检查是否找回项目编号和更正后的目标路径。只使用合成数据。输入共 17,345 个字符，两个版本、两个 Provider 都一次生成有效摘要，追问均答对两项。另测较短输入时，两个基线模型均触发 `summary_not_shorter`，未用更长的摘要替换原内容。

| 服务与模型                            | 摘要输入 token | 输出 token |  摘要耗时，ms |      摘要字符 |  追问耗时，ms |
| ------------------------------------- | -------------: | ---------: | ------------: | ------------: | ------------: |
| OpenKodo · `deepseek-v4.1-flash-1214` |  4,696 → 4,696 |  331 → 226 | 5,356 → 4,755 | 6,760 → 6,755 | 2,695 → 2,605 |
| OpenCode Go · `deepseek-v4.1-flash`   |  4,676 → 4,676 |  385 → 330 | 8,296 → 5,505 | 6,707 → 6,902 | 3,562 → 3,447 |

每个版本、每个服务各一组长输入。网络、负载、输出长度均会影响耗时。这里验证了真实请求、压缩和追问可用，无法从单样本推断稳定加速比。跨轮命中的耗时由上面的受控回放衡量。

另做真实三轮测试。第一轮提供合成项目记录，第二轮保持短尾，手动模拟上下文压力以触发预热，第三轮通过真实历史组装追问。两条路径均只生成一次摘要，下一轮成功采用，答案包含正确编号和更正路径。SQLite 关闭、重开并重建后，可见历史完全一致。

| 模型服务    | 后台准备 | 第三轮采用 | 摘要调用 |
| ----------- | -------: | ---------: | -------: |
| OpenKodo    | 7,288 ms |    8.86 ms |        1 |
| OpenCode Go | 6,414 ms |    5.79 ms |        1 |

OpenKodo 首次尝试在第一轮连接时出现 `transport/connect` 错误，约 31 秒后失败。表中为重新运行后的成功值。采用时间包含读取、校验和写入，未计后台生成或追问响应。此项测试手动触发预热，不能据此估算自然命中率。

## F · 团队分派、提醒与插话

异步容器分派在创建子资源之前计算每名成员的有效工作路径，检查父级继承、空白和越界。周期性提醒依据最后实质进展计算，去重记录保留最近 16 个结果摘要，提醒序号随投影恢复。父级沿用已有 watchdog 汇总通知。保留默认单次提醒、关闭选项和硬期限。首个实际打断请求的来源和投递关联会进入记录，无法追溯的旧记录标为未知。系统提醒从用户约束和归档用户输入中排除。

[虚拟时钟回放](../packages/runtime/src/agent-loop.test.ts)采用 5 分钟间隔，记录提醒次数。

| 输入                          | A–D | E–H |
| ----------------------------- | --: | --: |
| 100 分钟内每 4 分钟产生新进展 |  20 |   0 |
| 100 分钟无进展                |  20 |   3 |
| 60 分钟后连续唤醒             |   4 |   1 |

## G · 配置、推理和 UTF-8

- 用临时配置将只读挂载目标设为 `/wrong`。旧版构建的 `provider list --json` 退出 1、返回 `COMMAND_FAILED`，而 `provider rename` 仍能写入。新版列表退出 0，写入退出 1，返回 `INVALID_CONFIG`、来源、`modes."audit@1".sandbox.readonly_mounts[0].container_path` 及 `/readonly/` 提示。坏 TOML、无效 Provider 和路由仍拒绝。保存前在锁内复核版本并验证最终配置。重新发现模型时允许目标服务补齐缺失的定价，提交仍需完整校验。
- 提交只覆盖 `responses.storage` 时保留 Mode 的推理选项，显式关闭与未指定分别处理。冻结主角色和 Worker 的来源、请求档位、能力和有效值。TUI 对同一成员的同一调整提示一次。[请求体测试](../tests/single-host-mode.test.ts)和[旧回执测试](../tests/host-command-receipts.test.ts)分别覆盖新提交和旧版重放。旧版回执按当时的整对象替换规则生成。
- `read_tool_result` 遇到 UTF-8 续字节会回退到当前字符起点，返回 `actual_byte_offset`。续读使用 `next_byte_offset`。保留越界错误，覆盖中文、emoji、CRLF、行窗口、过滤和原始 JSON。

分页对照中，`A中🌍B` 的 9 个非末尾字节起点，单字节页成功返回完整字符的起点从 4 个增至 9 个。常规对齐读取以 `A中🌍B\r\n` 重复 4,096 行，每批读取 40 次，每次跨 50 行、上限 512 字节。交替运行两版，预热 5 批后测量 30 批，整批 p50 为 9.23 → 9.21 ms，p95 为 12.52 → 11.80 ms。耗时差很小，主要收益是任意合法字节起点均可读取。

## H · 空闲 Host 和 WAL

用 `saturn hosts` 或已连接的 `saturn status` 查看最近活动和退出阻因。状态探针不会续期。可选设置 `[host]` 下的 `idle_timeout_ms = 600000`，省略时保持原有退出策略。终端、客户端、活跃或可恢复的任务、审批、后台清理会阻止超时退出。空闲稳定后执行一次 PASSIVE 检查点，退出前重新核对连接代次、Host 所有权与在途任务。长读者用例验证了读者释放后的检查点推进。

WSL2 Ubuntu 24.04，同机环回模型，五种状态每版各连续采样 600 秒。表中 CPU 为十分钟内累计使用的处理器时间。三列数值均按基线 → 新版排列。

| 状态     |       CPU，ms | 配置回调次数 | 期末 RSS，MiB |
| -------- | ------------: | -----------: | ------------: |
| 空 Host  | 749.8 → 223.4 |      399 → 0 | 129.5 → 129.2 |
| 已完成   | 755.2 → 255.3 |      400 → 0 | 136.6 → 136.2 |
| 已取消   | 814.5 → 210.6 |      400 → 0 | 135.9 → 136.3 |
| 终端断开 | 960.9 → 193.4 |      399 → 0 | 129.3 → 130.4 |
| 待审批   | 835.5 → 824.5 |    399 → 399 | 136.1 → 137.2 |

各组采样期间进程资源计数 `fsWrite` 增量均为零。基线 CPU 绝对值很低，未复现现场持续高占用。独立 60 秒定时采样中，空 Host 的事件循环活跃时间约 29.6 → 0.9 ms。长采样信号会把部分睡眠计入活跃时间，因此不据此推算 CPU。未覆盖实际 Docker 容器负载。

## Windows 进程退出确认

同机同时停止 16 个 Node.js 子进程，重复两批。发现旧版 3 秒到期时 `taskkill /T` 可能仍在枚举，连续高压下还出现过非零退出码、配额违规和调用取消。此时仅结束直接子进程，无法证明后代均已退出。

[托管进程](../packages/tools/src/process-manager.ts)按管理器限制同时清理的数量为 8，给树清理、直接子进程退出事件和持久化回执分别留出时间。普通前台命令和托管进程共享[清理逻辑](../packages/tools/src/windows-tree.ts)。首次非零退出且原子进程仍在时，在原清理期限内最多再试一次。可找到 PowerShell 7 时用 .NET 的进程树终止接口并复核启动时间，否则重试 `taskkill`。未拿到明确成功证据时保留未知状态，Windows 进程终止也不能证明 WSL 内部进程已退出。

| 两批各 16 个           |           A–D |           E–H |
| ---------------------- | ------------: | ------------: |
| 已确认退出             |          0/32 |         32/32 |
| 返回耗时 p50 / p95，ms | 3,129 / 3,155 | 3,224 / 6,222 |

旧版快速返回了不确定结果。新版提高了确认率，尾延迟相应增加。压测逐个检查直接 PID，另有真实孙进程、延迟确认、原进程已退出及终止工具不可用的回归用例。不同并发度的小样本受系统配额和其他任务影响，不能据此承诺所有机器都在同一时限内完成。

## 回归与复现

最终在隔离的分支副本上运行 `node node_modules/vitest/vitest.mjs run --maxWorkers=3 --testTimeout=60000 --hookTimeout=60000`，196 个文件通过、8 个文件跳过，**2,907 项通过、0 失败、30 跳过**，用时 606.63 秒。首次全量发现 9 项进程退出问题和 1 项旧回执样本偏差。补齐 Windows 备用清理路径和旧版样本后，第二轮剩 1 项测试没有模拟重试调用。该用例已拆分覆盖首次成功、重试成功和两次失败，最终整轮通过。

13 个包构建、TypeScript、依赖边界、代码规范、Prettier、原生 SQLite 冒烟和 `git diff --check` 通过。上述真实模型、长采样和性能基准均单独启用，未加进全量的通过计数。未取得现场会话数据库和完整容器环境，未执行包含所有故障的 31 Worker 端到端组合场景。

以下命令从已经构建的工作区根目录运行。真实模型需要本机已配置的单模型 Profile，会消耗模型额度。默认测试不读取真实凭据或调用外部模型。

```powershell
$env:SATURN_COMPACTION_BENCH='1'
node node_modules/vitest/vitest.mjs run tests/compaction-latency.test.ts -t 'offline cross-turn reuse benchmark' --silent=false
node node_modules/vitest/vitest.mjs run packages/runtime/src/agent-loop.test.ts -t 'worker progress replay'
$env:SATURN_WINDOWS_STOP_BENCH='1'
node node_modules/vitest/vitest.mjs run packages/tools/test/process-manager.test.ts -t 'stops two waves' --silent=false
$env:SATURN_HOST_IDLE_SAMPLE_MS='600000'
node node_modules/vitest/vitest.mjs run tests/host-idle-sampling.test.ts --silent=false
$env:SATURN_ENABLE_REAL_PROVIDER_SMOKE='1'
$env:SATURN_REAL_PROVIDER_HOME="$HOME/.saturn"
$env:SATURN_CONTEXT_SMOKE_PROFILES='openkodo/deepseek-v4.1-flash-1214,opencode-go/deepseek-v4.1-flash'
node node_modules/vitest/vitest.mjs run tests/real-context-smoke.test.ts --silent=false
$env:SATURN_CONTEXT_SMOKE_REUSE='1'
node node_modules/vitest/vitest.mjs run tests/real-context-smoke.test.ts --silent=false
```
