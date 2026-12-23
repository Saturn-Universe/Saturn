# Saturn 长会话与多 Agent 稳定性修复方案

2026-12-23 · A–H 已在修复分支实现，见 [A–D 验证结果](runtime-stability-results.zh-CN.md)和 [E–H 验证结果](runtime-stability-results-eh.zh-CN.md)。以下保留设计时的诊断和验收建议。基线为 [30a1aecf](https://github.com/Saturn-Universe/Saturn/tree/30a1aecf)，覆盖当时全部 7 个开放的 [bug](https://github.com/Saturn-Universe/Saturn/issues?q=is%3Aissue%20is%3Aopen%20label%3Abug)。时间和并发目标均为建议验收线。

## 决策与拆分

优先保证停下来的文件操作有可信结果，同时让长会话追问尽快发出第一条有效请求。模型请求共享同一套并发和冷却规则。各个 Worker 仍各自负责上下文、进度和取消，避免一个慢 Worker 拖住整个团队。

| 合并顺序 | 问题                                                                                                                         | 可单独验收的变化                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| A · P0   | [#293](https://github.com/Saturn-Universe/Saturn/issues/293)、[#295.4](https://github.com/Saturn-Universe/Saturn/issues/295) | 区分文件写入前后取消，补工具结果和版本失配诊断           |
| B · P0   | [#290](https://github.com/Saturn-Universe/Saturn/issues/290)、[#291](https://github.com/Saturn-Universe/Saturn/issues/291)   | 记录完整等待时间线，区分本地排队与真实发送，建立回放基线 |
| C · P0   | #290                                                                                                                         | 前台先走本地路径，能安全提交就不等摘要，统一等待期限     |
| D · P0   | #291、#290                                                                                                                   | 限制真实请求并发，分批恢复，主请求和摘要共用配额         |
| E · P1   | #290                                                                                                                         | 在 C、D 之后启用跨轮摘要复用和增量预热                   |
| F · P1   | [#292](https://github.com/Saturn-Universe/Saturn/issues/292)、#295.2                                                         | 分派前校验、停滞提醒、准确归因                           |
| G · P1   | [#256](https://github.com/Saturn-Universe/Saturn/issues/256)、#295.1、#295.3                                                 | 配置诊断和 UTF-8 分页可拆成两个独立补丁，均可提前合入    |
| H · P1   | [#294](https://github.com/Saturn-Universe/Saturn/issues/294)                                                                 | 先定位空闲 CPU，再启用可选的超时退出和 WAL 检查          |

A 和 B 可以独立开始。B 之后 C、D 可并行验证。先做 C 再扩大预热，避免给已经限流的模型池增加摘要流量。F、G、H 不依赖跨轮缓存。若只能先发一轮开发版，建议包含 A 到 D 和已验证的独立小修复。

## B、C、D、E 共用的验证基线

[#290 补充回放](https://github.com/Saturn-Universe/Saturn/issues/290#issuecomment-7984950256)里，工具结果裁剪结束到首次普通模型请求间隔 **178.36 秒**，接近现场配置的 180 秒。没有摘要事件或成功替换历史的记录，无法据此认定发生两次 90 秒超时。第一次普通请求本身又花了 204.4 秒。两段延迟必须分开计量。

此前方案使用每次固定 100 ms 的模拟模型。候选命中时前台仅等约 1 ms，跨轮失效和裁剪失效各用了 2 次调用，六组历史的 JSON 解析失败则放大到 7 次。沿用这四种场景，分别比较前台等待和后台总成本。先前结果来自模拟，本次没有重跑该实验。

- 用同一份脱敏历史、模型能力、配置、追问和故障脚本做前后对比。优先复用现场归档的只读副本。没有原始数据时，构造 97 轮、约 3,447 步的等规模历史，包含 Docker 产物、同名旧文件、未完成事项和最近一次路径变更，明确标记为合成数据。
- 从用户提交起记录排队、组装、裁剪、候选命中或失效、摘要等待、每次真实发送、首个可见正文或工具调用、导出完成。以单调时钟计算耗时。TUI 的状态文字、心跳和重试提示不算首次有效响应。
- 增加 `compaction.started` 和唯一终态，终态区分成功、跳过、失败、取消。每次请求带 `purpose`、操作 ID、尝试序号、阶段耗时、模型、成员编号、错误类别和实际用量。区分后台生成和前台采用，后者不重复计费。摘要失败也要可查。只保存计数、标识与脱敏原因，避免存入额外的原文、文件内容或凭据。
- [摘要调用](../packages/runtime/src/compaction.ts#L768)直接走 Gateway，已有部分日志。建议先增加独立的摘要尝试投影，配合普通请求做统一查询，不向正常 step 塞入虚假请求。新事件需要协议、因果校验、归档与重建测试。TUI 单列“裁剪 / 等待配额 / 生成摘要 / 重试 / 本地保留”及阶段计时。

## #290　让下一条追问尽快开始执行

### 第一轮先缩短阻塞

1. **保持硬预算。** 沿用 [现有阈值](../packages/core/src/compaction.ts#L62)，再取可选绝对 token 上限的较小值作为软触发点。硬约束由实际请求组装、模型有效输入预算和必要预留决定。先前的 60% 预热、78% 采用、90% 强制等待只用于对照实验。高输出预留可能使硬边界早于 90%。记录触发时的估计量和上次实测量，避免用 TUI 的 CTX 百分比反推原因。
2. **复用现有裁剪和安全前缀。** [当前流程](../packages/runtime/src/agent-loop.ts#L1038)在裁剪后仍超阈值就等待摘要。改为先查已完成且有效的候选，再裁剪并重算。仍有压力时尝试扩展后的 [retainCompletedPrefix](../packages/runtime/src/compaction.ts#L450)。现有实现会截取用户请求，只完整保留最后回复。需另外保留有效约束、已确认产物及路径、未完成事项和可回查的工具结果 ID。来源无法确认、图片不可恢复、工具调用未配对或节省不足时，放弃本地替换。仅改变模型可见历史，保留原始事件。
3. **区分可继续和必须整理。** 软触发且重组后的完整请求仍能安全发送，就直接发送并在有余量时预热。组装失败或供应商已返回溢出时，必须先缩小请求。只允许有实际缩减的有限重试，仍不满足就返回可诊断的溢出错误。保留显式手动整理的语义。
4. **共用一个截止时间。** 等后台、排队、生成、退避和格式修复都扣同一份时间，不在切到前台时重新计时。先准备可用的本地结果，避免超时后拿已取消的 signal 做降级。软触发不等远程；硬触发以剩余 Run、Turn、摘要预算的最小值为上限。非结构化 JSON 失败时优先本地保留，前台最多再做一次有界纠正，校验来源覆盖。取消后不提交迟到结果。

### 第二轮减少重复生成

[BackgroundCompaction](../packages/runtime/src/background-compaction.ts#L16)把 Run 和 Turn 都放入策略键，且[每轮结束都会清理](../packages/runtime/src/agent-loop.ts#L271)。只去掉清理会留下旧路由和旧取消信号。

- 第一版仅缓存正常结束时已完成、尚未提交的候选，不保留跨轮在途请求。每个 Agent 会话最多一个，Host 内设容量和过期时间。取消、切换权限、切换 Mode 或关闭 Host 时清理。仅在配额空闲时扩大预热。
- 缓存内容和提交路由分开。用工作区、会话、Agent、有效策略与工具版本、模型绑定、稳定前缀摘要值及裁剪状态匹配。新一轮以当前路由重新执行[提交校验](../packages/runtime/src/compaction.ts#L1077)，检查完整工具组、未决请求、序列和幂等回执。允许尾部追加。前缀内发生裁剪时先按失效处理，禁止通过忽略裁剪指纹重新引入已隐藏内容。
- 增量输入采用“上一份已提交摘要 + 新完成部分 + 最新产物索引”，最近步骤单独保留。摘要模型先沿用原配置，等质量和耗时基线稳定后再试独立快模型，保持数据可见范围。前缀扫描的二次遍历另做微基准，避免把本地毫秒级开销当成长时间空窗的主因。

**验收建议**　同一固定输入每场景至少 30 次，分别报 p50、p95、摘要真实调用数、浪费的 token 和最终导出正确率。缓存命中时前台整理 p95 < 500 ms，已完成任务的本地路径 p95 < 2 s；两者都不包含普通模型生成。超时、错 JSON、裁剪失效、取消、溢出、旧归档恢复均覆盖。导出需核对宿主机目录和文件内容，不能只看是否回复。

参考 [Pi 的历史合并与文件追踪](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/compaction/compaction.ts)、[Codex 的绝对阈值配置](https://developers.openai.com/codex/config-reference/)和 [Claude Code 的压缩后上下文恢复](https://code.claude.com/docs/en/context-window)。上述时间目标和缓存策略是 Saturn 的设计建议。

## #291　限制并发并分批恢复

[Gateway](../packages/model/src/index.ts#L189)已经在同一注册表快照内共享 [PoolRouter](../packages/model/src/pool.ts#L42)，有成员冷却、粘性路由和在途计数。[重试逻辑](../packages/runtime/src/agent-loop.ts#L1844)在另有可用成员时允许立即切换。160 ms 的间隔不能证明同一个密钥被提前重打。另外，全部冷却时路由器会本地抛出 `rate_limit`，不能把归档里 586 个限流失败直接计作 586 次远程 HTTP 429。

**本次离线对照**　两个成员、`least-in-flight`、31 个不同会话，先全部申请再全部模拟限流 10 秒。首次在途数为 16 和 15，冷却内申请被拒；时钟前进 10,001 ms 后再次同时申请，在途数又是 16 和 15。实验证实冷却到期后没有并发上限，未测量远程服务的实际吞吐。

1. 在 [Gateway 的共同准备路径](../packages/model/src/index.ts#L247)接入可取消队列，覆盖单 Provider、Pool、主 Agent、Worker、摘要和其他内部调用。第一版按 Host 内明确的配额组和成员限流，多个 profile 共用凭据时复用同一份状态。配额组和端点健康分别管理，不把独立配额混为一谈。不要记录原始密钥。跨 Host 协调留待实测确有需要时处理。
2. 起步实验每成员并发 2、池上限 4。遇真实 429，在一个拥塞窗口内最多减半一次，最低为 1；尊重服务端 `Retry-After`，冷却结束只放一个探测请求，连续成功后线性加回。排队期间不占网络槽、不消耗模型尝试次数，展示等待原因。保留前台名额，Worker 公平轮转，后台预热无空位即跳过。真实发送前再次检查限额，流结束、取消和异常都要释放。
3. 同成员连续失败增加退避基数，抖动不早于服务端允许时间。审计[普通重试的 30 秒截断](../packages/runtime/src/agent-loop.ts#L121)和[摘要的独立重试](../packages/runtime/src/compaction.ts#L780)。若等待超过剩余期限，明确退出，不提前重试。独立健康成员可直接接管，但须遵守已绑定的续接、部分输出与结果未知限制。保留恢复时的最早可重试时间。
4. 连续 DNS 失败按端点短时熔断，只放一次恢复探测。区分 DNS、连接、等响应头、流空闲和总耗时。分别统计首包与生成时间，避免把长推理一律判为断网。排队与重试纳入总期限，用户取消必须即时出队。[网络空闲计时](../packages/model/src/index.ts#L539)应在获得发送名额后开始，避免本地排队被记为等待响应头超时。

**验收建议**　复用 31 Worker、双成员脚本，分别模拟单键 429、整池 429、超过 30 秒的 Retry-After、DNS 故障、流中断、重启和取消。统计实际发包峰值、排队 p95、成功任务数、首个主请求等待和槽位泄漏。冷却内违规发送为零，恢复首批每受限成员最多 1 个，所有在途数不越界。另跑健康端点对照，防止只靠减少成功吞吐来降低错误率。

参考 [Gemini CLI 的可取消退避与抖动](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/retry.ts)和 [LiteLLM Router 的部署级并发与冷却](https://docs.litellm.ai/docs/routing)。自适应增减和队列优先级由 Saturn 实现，首版不引入外部网关。

## #293、#295.4　让停止、磁盘状态和遥测一致

[文件工具](../packages/tools/src/workspace.ts#L1091)已有临时文件与 rename，新建还可能走 link。[执行器](../packages/tools/src/executor.ts#L1399)支持 `abortGraceMs`，但默认宽限为零，写类调用抛错后会走未知分支。补齐写入结果的证据比再写一套原子文件操作更重要。

- 先阻止新工具启动，已启动的内置单文件工具试用 250 ms 宽限。取消发生在提交前，且确认未调用 rename/link 时，清理临时文件并返回目标未改。若已创建父目录，单独记录该副作用。提交调用已发出则等待返回，确认成功后即使取消或后续记账失败，也要保留已提交事实和修订信息。
- 宽限到期仍无证据、进程崩溃、外部命令或远端状态不明，保留 `outcome_unknown`，不得自动重放。未结束的写操作继续持锁或隔离。迟到结果按原 attempt 对账，仅在有可靠证据时更新最终结论。区分本地文件与容器代理，逐条确认实际执行路径。
- [工具投影](../packages/storage/src/persist.ts#L168)保留 `status` 表示生命周期，增加可查询的 `outcome` 表示成功、失败、拒绝执行、审批拒绝、取消或未知。未决留空。保留曾经未知的事件链，支持从旧事件重建，不直接解析可能已打包的 JSON。
- `send_message` 只报告过一次。当前仓库未检出这个字面工具名。[执行器](../packages/tools/src/executor.ts#L293)对缺少冻结定义和版本不可用可给出同一报错。记录请求名、规范名、来源、作用域、冻结版本、定义摘要、插件代次和精确失败原因。用实际 Mode 快照分别重放未声明工具、别名、重载和恢复。若确认旧绑定提前释放，再延长其生命周期。禁止回退到同名最新版。

**验收建议**　在锁等待、临时文件写完、提交前、提交中、提交后记账、重启六个位置注入同步屏障，分别触发主 Agent 停止和整轮取消。逐次比对文件内容、事件和重建投影，明确结果的用例中未知数为零。不可证明的操作仍报未知。工具定义变更须验证旧快照恢复。参考 [Codex 任务中断的有限等待](https://github.com/openai/codex/blob/main/codex-rs/core/src/tasks/mod.rs)，文件提交判定需由 Saturn 自己提供。

## #292、#295.2　让团队按真实进度运行

- **先验证再分派。** 在 [spawn_team](../packages/tools/src/team.ts#L212) 和运行时团队接纳入口共用校验。先解析目标 Mode、沙箱和父子继承，再对异步容器 Worker 的有效 `workSubpath` 检查非空与合法性。整批校验后再分配 Agent、会话和 Turn。错误指向具体成员，保留[沙箱启动时的校验](../apps/runtime-host/src/sandbox-manager.ts#L1543)。覆盖同批嵌套、从现有父级继承、空白、越界和非容器模式。
- **进度优先。** [循环](../packages/runtime/src/agent-loop.ts#L450)以开轮时间乘提醒次数推算下次提醒，长调用之后可能连续补发。对配置了周期提醒的 Worker 改用最后实质进展时间。新工具结果、有效状态变化、向父级提交新报告可重置；重复轮询、失败重试和提醒本身不重置。活跃长调用走观察计时，不在执行中追加伪用户消息。首次停滞后按 1、3、6 倍间隔提醒，每段停滞最多三次。保留默认单次提醒、显式关闭和硬截止逻辑。父级合并同一时间窗内的停滞通知，不吞掉真实结果和阻塞报告。
- **标明来源。** [失败消息](../packages/runtime/src/agent-loop.ts#L1484)写死了 user。保留 `code=steered`，从直接命令和已接收的团队投递中捕获真正打断请求的来源及关联 ID。用户、父级、系统提醒、无法追溯的旧记录分别表示。提醒不算用户输入，不进入用户约束摘要。恢复时从事件重建上次进度与提醒序号。

**验收建议**　虚拟时钟模拟 100 分钟运行、每 4 分钟有成果、提醒阈值 5 分钟，周期提醒应为零。持续无进展时至多三次，跨多个周期醒来只补一次。覆盖父级和用户同时插话、暂停恢复、嵌套团队。非法分派不得创建任何子资源。借鉴 [Claude Code 的 TeammateIdle 和 PreToolUse 事件边界](https://code.claude.com/docs/en/hooks)，具体计时策略沿用 Saturn 的 Worker 语义。

## #256、#295.1、#295.3　配置和读取结果

**Provider 管理。** 用临时 SATURN_HOME 和空工作区执行本地构建的 `saturn provider list --json`，只改挂载路径。填 `/rules` 时退出 1 且返回 `COMMAND_FAILED`，填 `/readonly/rules` 时退出 0。[全量解析](../apps/runtime-host/src/provider-catalog.ts#L328)丢弃了字段路径，[CLI 兜底](../apps/cli/src/index.ts#L711)又折叠了错误码。

- 只读列表复用严格的 Provider、Profile、Pool、引用和配置分层校验，隔离无关 Mode 的语义错误。TOML 本身不可解析或 Provider 数据无效仍须明确失败。交互菜单允许打开，进入写操作先做整份配置预检，再询问凭据和拉取模型。保存前重新验证最终快照和文件版本，失败时配置和凭据均保持原样。
- 建立脱敏的结构化错误映射，JSON 保留 `INVALID_CONFIG`、配置来源、字段路径和安全修复提示。示例为 `modes."example@1".sandbox.readonly_mounts[0].container_path` 需要以 `/readonly/` 开头。禁止透传原始配置、解析器输入或凭据。覆盖交互、JSON、无效 Provider、坏 TOML 和并发修改。保留现有脱敏显示与内部 ID 的分离。

**推理强度。** 现场四组样本都为 high，不能据此断定 Profile 覆盖了 Mode。[Mode 合并](../apps/runtime-host/src/mode-configuration.ts#L181)、[主角色提交](../apps/runtime-host/src/composition.ts#L1988)和 [Worker 推理解析](../apps/runtime-host/src/provider-catalog.ts#L845)分层生效。已有集成用例验证了 Profile 为 high 时 Mode 仍可令主角色使用 low、Worker 使用 medium，显式提交又可覆盖。应先复现安装包和现场调用入口。

- 在冻结 Run 时记录每个角色的请求值、最终来源、可用档位、能力映射、实际发送值。TUI 仅在有差异时提示一次。优先检查同名 Mode 覆盖、跨 Mode 派发、恢复旧配置，以及只传 `responses.storage` 时整个 `responses` 对象遮盖 Mode 的情况。区分明确关闭推理和未指定。先用请求体测试锁定意图，再按字段修正。不要直接全局改成 medium。
- 分别验证安装包、用户和工作区配置、TUI 显式修改、CLI 非交互、不同 Worker 模型和不支持 medium 的能力表。参考 [Codex App Server 的有效配置查询](https://developers.openai.com/codex/app-server/)。

**UTF-8 分页。** [sliceUtf8Range](../packages/context/src/tool-output.ts#L298)遇续字节直接返回空结果，[read_tool_result](../apps/runtime-host/src/tool-result.ts#L195)再报参数错误。离线输入 `A中🌍B`，偏移 2、3、5 可复现。建议仅对范围内的续字节向前回退至字符起始处，返回实际起点和现有下一页游标；越界继续报错。调用方按返回游标续读，避免自行累加。覆盖极小页、末尾、中文、emoji、CRLF、过滤结果、行窗口和 raw_json。验证按游标重组无丢字或重复，保留原有会话隔离。可借鉴 [Pi 优先按行定位](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/tools/read.ts)，Saturn 继续兼容字节偏移。

## #294　Host 空闲与 WAL

[现有退出策略](../apps/runtime-host/src/command-dispatch.ts#L71)要求已登记终端显式退出才启动清理。连接断开只释放登记。后台常驻、持续 CPU、WAL 文件大小分别验证。SQLite 正常检查点后通常会复用 WAL，单看 4.1 MB 无法确认积压。[SQLite WAL 机制](https://www.sqlite.org/wal.html)、[wal_checkpoint 语义](https://www.sqlite.org/pragma.html#pragma_wal_checkpoint)

1. 先改 `saturn status` 的未连接提示，明确可用 `saturn hosts`。复用[现有 Host 清单](../apps/cli/src/hosts-cli.ts#L129)，显示 PID、状态、最后活动和阻止退出原因。不要在查询状态时拉起新 Host 或反复重置空闲时间。
2. 在同一 WSL2 / Docker 环境对比空 Host、完成、取消、断连、待审批五种状态，每种持续采样至少 10 分钟。分别记录进程 CPU 增量、RSS、事件循环、定时器唤醒和存储写入。优先实测 [1.5 秒配置轮询](../apps/runtime-host/src/session-mode-runtime.ts#L393)、沙箱回收、进程确认和存储任务。确认热点后才降低频率或改事件驱动，保留撤销凭据和清理的响应能力。
3. 在稳定转为空闲时由存储 Worker 对正确的持久库做一次 PASSIVE，观察 log 与 checkpointed 帧数、忙状态和长期读者。避免每次心跳截断。正常关闭复用[既有关闭处理](../packages/storage/src/worker.ts#L787)，长读者不应拖死退出。
4. 新增可选空闲 TTL，默认保持现有策略。无终端、无活跃客户端、无执行或恢复中任务、无待审批与依赖 Host 的后台工作才计时。到期进入现有串行队列，复用 [prepareIdleShutdown](../apps/runtime-host/src/session-mode-runtime.ts#L543)，按连接代次和 Host epoch 复查。重连或新提交撤销退出。不要让状态探针充当活跃客户端。

**验收建议**　关闭 TTL 验证常驻空闲 CPU 回到空 Host 基线，再开启 TTL 检查正常退出、重连竞争、待审批保护和重启恢复。另留长读连接检查 WAL 积压能否在读者退出后消退。参考 [Codex App Server 的连接和运行中轮次排空](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/lib.rs)。

## 本次核验与发布前门槛

- 已有离线基线通过 135 项。8 个文件通过 133 项，跳过 1 项真实 Provider 冒烟测试。另定向运行 2 项 Mode 集成测试，均通过。后者有 `PROCESS_CLEANUP_UNCONFIRMED` 日志，不能当作已验证 Host 回收。小型探针仅验证了配置对照、UTF-8 偏移和池路由并发行为。
- 未直接取得现场 SQLite、Mode 快照或 CPU 采样，未对真实模型发包，未完成 WSL2 / Docker 长跑。此前模拟摘要实验只用于选择回归场景，不能作为本轮修复收益。上文延迟、吞吐和写入一致性目标需要实施后复测。
- 每个补丁需补上可在旧代码失败的回归用例。涉及事件或配置的改动同时跑旧归档加载、投影重建和暂停恢复。保留独立关闭后台预热、自适应并发和空闲 TTL 的能力。最后以同一 31 Worker 长会话串联限流、插话、取消、追问导出、断连和恢复，检查预算、文件与投影一致性。
