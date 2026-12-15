# 远程协作工作台

一个网关发布一个工作区。成员可以查看授权会话、代理、历史和正在执行的任务。lead 还可以处理审批和控制运行。模型配置和模型凭据只在 Host 所在机器使用。

| 操作                                               | observer       | collaborator   | lead           |
| -------------------------------------------------- | -------------- | -------------- | -------------- |
| 查看授权会话、历史和运行，查看待审批及最终处理人   | ✓              | ✓              | ✓              |
| 创建会话、派发任务、向代理发言、发起后续任务、纠偏 |                | ✓              | ✓              |
| 使用临时 `/btw`                                    |                | ✓              | ✓              |
| 批准、拒绝、取消或恢复运行                         |                |                | ✓              |
| 管理成员范围、设备或审计                           | 需登录网关主机 | 需登录网关主机 | 需登录网关主机 |

除 `/btw` 外，远程写入须通过实际会话及目标 Mode 的 `remote_write` 检查。会话白名单启用后，远程成员只能操作已授权会话，由本机管理员创建新会话并授权。

## 本机开发与 WSL2

在服务器工作区中运行以下命令。已有 Host 时网关直接连接，首次启动时会启动本机 Host 并初始化工作区。同账户开发和 WSL2 的一键启动都会自动连接专用网关 IPC。

```sh
saturn serve
```

默认地址为 `http://127.0.0.1:4096`。在同一工作区的另一个终端签发邀请码，每台设备使用一个新邀请码。使用相同名称和角色再次邀请可将新设备加入同一成员。

```sh
saturn access invite --name Ada --role observer --ttl 15m
saturn access invite --name Bo --role collaborator --ttl 15m
saturn access list
```

在队员设备上运行以下命令，在隐藏提示中输入邀请码。通过 SSH 本地端口转发访问开发网关时使用转发后的回环地址。

```sh
saturn access login --remote https://saturn.example.org:4096 --as lab
saturn --remote lab
saturn --remote lab --session SESSION_ID
```

`/sessions` 列出会话，`/open ID` 打开历史，`/agents` 和 `/agent ID` 切换代理。打开正在运行的会话会自动跟随进度，`/follow RUN_ID` 可观察指定任务。连接中断时保留已读游标并重试。`/exit` 断开当前客户端。服务器返回的回环看板地址会自动隐藏。

有写入权限的成员用 `/new 标题` 创建会话，输入正文向主代理派任务。切换到子代理后，直接输入会向同一线程发送正式消息。忙碌的子代理按队列接收，等待中的子代理在允许恢复时继续。用 `/steer 正文` 纠偏，用 `/btw 问题` 私下提问；临时问答不使用工具，也不写入共享历史。目标结束后，`/followup 正文` 会引用该线程历史创建新任务。历史和进度里的 `[成员名]` 来自已验证的设备身份。

运行暂停等待工具审批时，客户端显示审批 ID。lead 使用 `/approve APPROVAL_ID` 或 `/deny APPROVAL_ID`，也可以用 `/cancel [RUN_ID]` 或 `/resume [RUN_ID]` 控制运行。省略运行 ID 时使用当前会话的运行。所有角色都能看到已授权运行的审批结果和处理人。

也可在命令行指定目标。省略 `--member` 会投给主代理；成员 ID 在指定 run 中解析，输出会显示确切的线程 ID。

```sh
saturn --remote lab steer --run RUN_ID --member editor "请检查文档标题"
saturn --remote lab steer --run RUN_ID --token-stdin "请复核结论" < device-token
```

无人值守登录可以将邀请码通过标准输入传给 `access login --token-stdin`。直接连接 URL 时，`saturn --remote URL --token-stdin` 从标准输入接收已兑换的设备凭据。标准输入结束时，非交互模式会展示初始视图并退出。撤销设备后，该设备的下次请求返回 HTTP 401。

```sh
saturn access revoke --device DEVICE_ID
```

## 成员作用域与审计

旧成员、新成员及其设备默认继承工作区级访问。授权通过成员名称管理，同时作用于该成员的所有设备。第一次使用 `--session` 或 `--agent` 会为对应维度启用白名单。后续 `grant` 追加授权。撤销最后一项会留下空白名单，恢复工作区级会话权限或子代理写权限分别使用 `--all-sessions` 或 `--all-agents`。

```sh
saturn access grant --member Bo --session SESSION_1 --session SESSION_2
saturn access grant --member Bo --agent editor --agent AGENT_SESSION_ID
saturn access revoke-scope --member Bo --session SESSION_2 --agent editor
saturn access grant --member Bo --all-sessions --all-agents
saturn access list
saturn access audit --limit 100 --member Bo
```

会话白名单同时约束列表、查询、历史、运行、子代理视图和写入。只有 collaborator 可配置子代理写入白名单。团队成员 ID 匹配同名成员，代理会话 ID 指定单个线程。该白名单约束对指定子代理的消息、后续任务、纠偏和临时提问。主代理仍受角色、会话和 Mode 规则约束。

`audit` 默认按倒序列出最近 100 条记录，`--member` 按名称筛选。审计独立于会话数据，记录邀请的生成与兑换、设备撤销、作用域变更、鉴权和授权拒绝，以及远程写入、审批和临时问答的调用结果。记录包括可识别的成员和设备 ID、动作、目标、时间、命令 ID 和结果。未知凭据的记录没有成员或设备 ID。临时问答只留下调用元数据，其他审计记录也不含聊天正文、令牌或邀请码。

## 备份与恢复

1. 停止网关、Host 及正在操作同一凭据库的 `saturn access` 进程。记下网关凭据目录和工作区的规范绝对路径。
2. 在受限目录中复制网关凭据库 `$SATURN_ACCESS_DIR/<workspace-path-sha256>.sqlite` 以及 Host 数据目录中的 `runtime.sqlite` 和 `artifacts/`。新工作区的 Host 数据目录为 `$SATURN_HOME/workspaces/<workspace-path-sha256>/`，`SATURN_HOME` 默认指向运行 Host 的账户的 `~/.saturn`。已有工作区继续使用含有 `runtime.sqlite` 的项目 `.saturn/` 目录。凭据目录默认为网关账户的 `~/.saturn/access`。文件名使用工作区规范绝对路径的 SHA-256，Windows 先将路径转为小写。若停机后仍留有 SQLite 的 WAL 或回滚日志，使用 SQLite 的备份命令生成一致快照，或把数据库及其相关日志一起复制。归档发行包也提供 `saturn backup WORKSPACE BACKUP_FILE`，可打包 Host SQLite 及其引用的工件。
3. 保持两端停机，先将待替换的数据库和相关日志移到受限的回滚目录，再把同一备份批次的文件恢复到原路径。对 Host 归档使用 `saturn restore WORKSPACE BACKUP_FILE`，并保留其配套清单、完成标记和工件包。检查凭据目录权限，依次启动 Host 和网关。
4. 使用一个有效设备及一个在备份前已撤销的设备分别请求 `GET /v1/info`，确认前者可访问、后者返回 401。再打开一个旧本机会话并运行 `saturn access audit` 核对。备份只保留快照时的设备状态。若快照之后有撤销操作，网关重新对外提供服务前需重新撤销这些设备。

### 长任务的历史存储

Host 按工作区保存运行历史。当库和 WAL 合计达到 8 MiB，且工作区的运行都已结束时，Host 在后台生成压缩快照。快照共享事件、工具结果与恢复状态中的相同内容。发布前会检查数据库完整性、Host 所有权和事件位置。后台处理期间产生的新提交会使过期快照失效。活动运行照常使用事务日志，SQLite 的 WAL 和压缩暂存文件会影响峰值占用。

恢复时，Saturn 在内存中重建有索引的查询表，后续提交与压缩快照的差异在同一个 SQLite 事务中落盘。CLI 的会话列表有独立的持久化索引。压缩率随内容变化，工件文件独立计入磁盘占用。

归档发行包提供以下命令。对已停机的工作区运行 `saturn compact WORKSPACE` 可以立即压缩。使用 `saturn export-sqlite WORKSPACE OUTPUT_DB` 可以导出供普通 SQLite 客户端查询的快照，包括 `events_decoded` 和会话、模型与工具投影。迁机或恢复仍使用 `saturn backup` 和 `saturn restore`。

## 生产部署

使用两个低权限 OS 账户。Host 账户运行 Agent 和宿主工具，网关账户运行 `serve` 和服务端 `access` 命令。将网关程序、TLS 私钥、凭据目录和启动配置放在 Host 账户无法写入或读取凭据的位置。Host 账户应无法提升到网关账户或系统管理员。使用同一账户开发时，宿主 shell 能以该账户身份访问网关凭据，CLI 会在启动时提示。

凭据目录默认为网关账户的 `~/.saturn/access`。可以通过 `SATURN_ACCESS_DIR` 指定专用绝对路径。成员库按工作区分开，其中只保存邀请码和设备令牌的 SHA-256 摘要。Unix 目录权限为 0700，Windows 使用当前用户专属 DACL。客户端在 Windows 用 DPAPI 保护设备令牌，在可用的 Linux 桌面密钥环中使用 Secret Service，其他环境使用受限文件。

### Unix Socket

为 Host 和网关建立专用 IPC 组，让这两个账户加入。以下示例假设 Host UID 为 1201，专用组 GID 为 1203。工作区使用原生文件系统上的短路径，例如 `/srv/saturn/project`。允许网关账户穿越祖先目录，保持这些目录仅所有者可写。工作区和 `.saturn` 目录由 Host 管理。网关账户仅获专用 `gateway.sock` 的组访问权限。常规 Host socket 仅供 Host 账户使用。

在 Host 账户中启动服务，并在该账户的另一个终端执行一次 `saturn -C /srv/saturn/project init`。

```sh
saturn host /srv/saturn/project --gateway-identity 1203
```

在网关账户中设置独立目录，发布同一工作区。网关核对 socket 所有者 UID、组权限和祖先目录，再连接 Host。

```sh
export SATURN_ACCESS_DIR=/var/lib/saturn-gateway/access
saturn -C /srv/saturn/project serve --host-identity 1201 --bind 0.0.0.0:4096 \
  --tls-cert /etc/saturn-gateway/server.crt --tls-key /etc/saturn-gateway/server.key
```

### Windows Named Pipe

在两个账户中分别运行 `whoami /user` 取得用户 SID。以普通 Host 账户运行 `saturn host C:\SaturnWork --gateway-identity GATEWAY_SID`，然后在 Host 账户中执行一次 `saturn -C C:\SaturnWork init`。网关账户需能解析同一工作区路径。以网关账户运行 `saturn -C C:\SaturnWork serve --host-identity HOST_SID`，并按 Unix 示例提供监听地址和 TLS 文件。

Host 仅在专用网关管道上向网关 SID 授予读取、写入管道数据及检查访问权限的权限。网关检查已连接管道的所有者 SID，并把服务端模拟级别限制为 Identification。

## HTTP v1

每次读取都需要设备 Bearer 凭据。通过 `POST /v1/access/exchange` 以邀请码作为 Bearer 凭据，发送 JSON 空对象，即可一次性兑换 `deviceId` 和 `token`。接口不缓存凭据，客户端应妥善保存首次返回的令牌。

`GET /v1/info` 返回 `serviceVersion`、`hostVersion`、`member`、`workspace` 和 `capabilities`。以 `workspace.workspaceId` 为 `session.list` 寻址。capabilities 包含 commands.read，并按角色和已安装 Mode 声明可用写命令。Host 会校验实际会话和线程的 Mode。内置开发 Mode 默认开放；外部 Mode 可在服务端 Mode 定义中设置 `remote_write = true` 以开放普通开发或防御修复工作流。未声明的外部 Mode 默认为只读，服务器也可以显式设置 false。

`POST /v1/commands` 接收现有协议 envelope，每个请求独立生成 `requestId`，同一操作重试可复用 `commandId`。

```json
{
  "protocolVersion": 1,
  "requestId": "request-1",
  "commandId": "command-1",
  "command": { "type": "workspace.query" }
}
```

网关对白名单命令逐字段校验。读取列表包括 workspace.query、host.status、session.list、session.query、session.history、session.history.message、session.usage、run.query、run.progress、run.timeline、team.query、team.inbox、surface.query 和 context.query。调用方通过 `run.progress.after` 传递上次成功消费的 `cursor`。collaborator 和 lead 可调用 session.create、run.submit、agent.message、agent.followup、run.steer 和 session.btw。run.submit 只接受 sessionId 与纯文本 content，使用服务器发布的工作区和配置。agent.message 需要 runId、agentSessionId 和 content。run.steer 可以使用 memberId 或 agentSessionId 指定目标。角色或作用域不允许时返回 HTTP 403。

`tool.approval.resolve`、`run.cancel` 和 `run.resume` 仅供 lead 调用。审批命令接收 `decision: { approvalId, toolCallId, approved, reason }` 和可选的 `resume`。设置 `resume: false` 可将恢复留给后续命令。服务端记录 `decidedBy` 和 `decidedAt`。同一成员以相同 `commandId` 重试相同决定会得到原回执。另一位 lead 已先提交有效决定时，响应返回 `outcome: "already_processed"`，并携带实际的 `approved`、`decidedBy`、`decidedAt` 和可用的 `decidedByMemberId`。

正式消息和纠偏在 SQLite 提交后返回已接收，写入目标上下文后变为已送达，目标先结束则为未送达。断线后使用相同 commandId、目标和原文重试可查回原回执。同一成员复用 commandId 修改命令会收到 `IDEMPOTENCY_CONFLICT`。

### 看板操作

启用远端写入的 Mode 插件可在 Run 回调中调用 `api.createBoardActionGrant(runId)`。插件在服务端保管短期授权，并携带已认证用户的设备 Bearer 凭据向网关提交 `board.action`。看板地址通过 `reportStatus({ boardUrl })` 单独上报，授权由网关和 Host 校验。

命令包含 `runId`、`grant` 和 `action`。Lead 可提交 `{ kind: "approval", approvalId, toolCallId, approved, reason }` 或 `{ kind: "stop_worker", memberId, reason }`。Collaborator 和 Lead 可提交 `{ kind: "planner_hint", agentSessionId, content }`。Host 校验当前 Run、会话和目标权限，并在事件中记录执行操作的用户。插件卸载或授权过期后，需要从有效的 Run 回调重新取得授权。

#### 读取已保存的成果（开发预览）

默认关闭。只有工作区所有者在启动 Host 时设置 `SATURN_BOARD_ARTIFACTS=1`，启用远端写入的 Mode 才能让 Board 通过 `board.action` 读取成果。需要有权访问该会话的 Lead 和仍有效的 Run 授权。限制到特定 Agent 的凭据不能访问。每次读取都会检查授权，不能通过该接口提交本机路径或操作待保存副本。

| action | 返回 |
| --- | --- |
| `{ kind: "artifacts_list", offset: 0 }` | 本 Run 的 `items`，每页至多 20 条。有下一页时使用 `nextOffset` |
| `{ kind: "artifacts_verify", id }` | 完整性校验通过后返回 `verified` |
| `{ kind: "artifacts_export", id, index: 0, offset: 0 }` | `file` 中的文件名、大小、SHA-256、偏移和最多 192 KiB 原始字节的 Base64 编码 |

先校验，再按从零开始的文件序号下载。下一次偏移加上实际解码的字节数。客户端应把文件写入新目录，拒绝链接和越界路径，核对最终长度和 SHA-256 后才交给用户。授权到期、撤销或内容不一致时停止并丢弃未完成下载。界面由各 Mode 的 Board 提供。

请求体上限为 16 KiB，鉴权成功后每台设备每分钟最多 1200 次请求，邀请码兑换和鉴权失败按来源 IP 分桶。客户端应对 429 延迟重试。非回环监听需要 TLS，运维人员可通过 `--unsafe-http` 显式开启明文监听。官方 CLI 只向 HTTPS 或回环 HTTP 发送凭据。
