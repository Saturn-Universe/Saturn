# 远程协作工作台

一个网关发布一个工作区。成员可以查看会话、代理、历史和正在执行的任务。observer 可以旁观，collaborator 和 lead 还可以在允许远程写入的 Mode 中派发任务、向子代理发言和发送纠偏。模型配置和模型凭据只在 Host 所在机器使用。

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

也可在命令行指定目标。省略 `--member` 会投给主代理；成员 ID 在指定 run 中解析，输出会显示确切的线程 ID。

~~~sh
saturn --remote lab steer --run RUN_ID --member editor "请检查文档标题"
saturn --remote lab steer --run RUN_ID --token-stdin "请复核结论" < device-token
~~~

无人值守登录可以将邀请码通过标准输入传给 `access login --token-stdin`。直接连接 URL 时，`saturn --remote URL --token-stdin` 从标准输入接收已兑换的设备凭据。标准输入结束时，非交互模式会展示初始视图并退出。撤销设备后，该设备的下次请求返回 HTTP 401。

```sh
saturn access revoke --device DEVICE_ID
```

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
{"protocolVersion":1,"requestId":"request-1","commandId":"command-1","command":{"type":"workspace.query"}}
```

网关对白名单命令逐字段校验。读取列表包括 workspace.query、host.status、session.list、session.query、session.history、session.history.message、session.usage、run.query、run.progress、run.timeline、team.query、team.inbox、surface.query 和 context.query。调用方通过 `run.progress.after` 传递上次成功消费的 `cursor`。公开写命令有 session.create、run.submit、agent.message、agent.followup、run.steer 和 session.btw。run.submit 只接受 sessionId 与纯文本 content，使用服务器发布的工作区和配置。agent.message 需要 runId、agentSessionId 和 content。run.steer 可以使用 memberId 或 agentSessionId 指定目标。客户端身份、工作目录、配置和权限覆盖均会被拒绝。

正式消息和纠偏在 SQLite 提交后返回已接收，写入目标上下文后变为已送达，目标先结束则为未送达。断线后使用相同 commandId、目标和原文重试可查回原回执。同一成员复用 commandId 修改命令会收到 `IDEMPOTENCY_CONFLICT`。

请求体上限为 16 KiB，鉴权成功后每台设备每分钟最多 1200 次请求，邀请码兑换和鉴权失败按来源 IP 分桶。客户端应对 429 延迟重试。非回环监听需要 TLS，运维人员可通过 `--unsafe-http` 显式开启明文监听。官方 CLI 只向 HTTPS 或回环 HTTP 发送凭据。
