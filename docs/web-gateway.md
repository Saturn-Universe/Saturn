# Saturn Web 网关

## 启动

`saturn web` 默认在 `127.0.0.1` 的空闲端口启动后台网关，打印有效期为 5 分钟的一次性登录链接。带 `--open` 时，CLI 会尝试用默认浏览器打开链接。首次启动目录是默认授权根目录。可重复指定 `--workspace DIR` 授权其他本地根目录。更改运行模式、监听地址、固定端口、公网来源或授权目录前，先运行 `saturn shutdown web`。

```sh
saturn init --start-host
saturn web --open
saturn status
saturn shutdown web
```

`saturn status` 同时检查当前工作区的 Host 和 Web 网关。仅网关运行时，命令仍会显示网关地址并返回成功。两者都未运行时，命令保留 `HOST_UNAVAILABLE` 和退出码 3。

`saturn shutdown web` 关闭网关连接。Host 和已启动的 Run 会继续执行。`saturn shutdown` 只关闭当前工作区的 Host。网关连接已经运行的 Host。网关日志位于 `SATURN_HOME/logs/web-gateway.log`，达到 10 MiB 时轮转，保留一份 `.1`。

## 模型服务与 Mode

在「设置 → 模型服务」中选择新对话的默认模型和推理强度。可选强度取决于 Host 报告的模型能力。已有对话可在输入框下方单独选择模型。浏览器按账号和工作区保存这些偏好，换浏览器或更换网关端口后需重新设置。

本地用户可在此添加、编辑或删除用户级服务。此处与 CLI 共用配置，更改会影响使用同一 Saturn 主目录的其他工作区。保存时不会探测上游，也不会回显已保存的密钥。编辑需要重新输入密钥，只有免认证的本机服务可留空。等待任务结束后重启对应工作区的 Host 并刷新页面，新的模型列表才会生效。组织成员只能选择获分配的服务，管理员可从此页进入组织管理。

侧栏的 Mode 选择器用于新对话。在搜索框输入名称或标识，按方向键选择，按 Enter 确认。「设置 → Mode 区」可以管理分类、收藏和最近选择。这里仅列出已安装且当前身份可用的 Mode。若要改变已有会话，等待任务结束后，打开会话右上角的「… → 切换当前会话的 Mode」，选择后点击「应用到当前会话」。

## 比赛与任务

安装并获准使用 `ctf@1` 后，从侧栏进入「任务空间」。新建时可选择「CTF 比赛」或「其他任务」。每项任务可以关联多个会话，使用会话选择器旁的「＋」添加。已有的活跃 CTF 会话默认单独列在「其他任务」。打开任务空间不会改变新对话的默认 Mode。

任务名称、分类、截止时间和会话分组仅保存在当前浏览器，按身份、工作区和 Mode 隔离。更换浏览器或清空站点数据后，仍可从 Host 打开有权访问的会话，但需要重新分组。截止时间仅供显示。

作战舱按代理展示对话和已加载消息的顺序轨迹。星轨统计所选会话最近一次 Run 的分工完成比例；没有分工记录时显示成员完成比例。事实图谱和产物库依据运行记录中的结构化事实、来源与产物引用展示，可手动加载更多事件。产物记录不保证文件仍然存在。

## 在资源中心查找产物

从侧栏打开「资源中心」的「产物库」。默认查看当前工作区，选择任务可以缩小范围，也可以输入完整作者 ID（如 `main`）筛选。任务内的「产物库」使用同一份索引。超过 100 个会话的任务按组查看，每组可以翻页。找不到较早的任务时，先加载更多会话。

组织成员只能读取属于自己的会话与运行产物。预览和下载时，网关会重新核对权限、文件大小和内容摘要。单文件上限为 4 MiB，文本预览只显示前 64 KiB。文件被移动或改写后，历史记录仍可能可见，但无法读取。

切换到「知识库」或「活动与用量」，选择会话查看来源、执行轨迹或用量。加载更早的消息可以补充历史记录。「技能」与 MCP 只展示 Host 提供且当前身份可见的清单。

## 组织模式

```sh
saturn web org init --org Engineering --admin alice
saturn web --org-mode --port 7440
```

初始化在当前 `SATURN_HOME` 下创建一个组织，并把当前工作区授权给首个管理员。CLI 只输出一次随机初始密码。请通过可信渠道交给管理员。用户首次登录必须改密。管理员可以在 WebUI 中创建、禁用成员、重置密码并分配工作区、Mode 和 Provider。组织只接收授权目录的精确路径。成员只能读取其本人创建的会话和 Run。更改密码、主动登出、禁用及重置密码会吊销此账号的全部 Web 会话并关闭在线连接。

组织配置和双轨审计保存在 `web-org.sqlite`。管理入口只返回 Provider 元数据。凭据以 AES-256-GCM 加密，密钥保存在仅服务账号可读写的 `web-org.key`。备份时将两者作为一组，分别保护备份。启用成员自建 Provider 权限后，成员可以经 API 在获准的端点、模型和费率上使用自己的密钥。组织管理员负责配置可信 Provider；明文 HTTP 仅适用于本机回环 Provider。

组织任务沿用 Host 的多 Mode 挂载和主 Agent，当前组织策略只允许工作区内的读取、目录浏览，禁用 Shell、外部工具和子任务委派。请使用专用服务账号并从可信目录配置 Host、Mode 和插件。网关授权不管理本机 CLI 或操作系统用户。

日/月额度按 UTC 计算，费用按组织配置的模型价格和 Host 记录的 Token 计算。启动前预留 Token 和费用，单任务上限会换算为运行时 Token 上限。结束后按 Host 记录结算。实际账单可能因供应商的计费规则、缓存或用量估算而不同。网关在 IPC 中断且无法判断任务是否已受理时会保留该次预留，以免重复放行。组织 Provider 凭据只在执行挂载内缓存。Host 重启后，使用旧凭据快照的中断 Run 不保证自动恢复。

## 公网代理

网关只监听 `127.0.0.1` 或 `::1`。公网部署由前置反向代理使用 TLS 1.3 终止 HTTPS。固定使用 `--public-origin https://saturn.example.com`，代理保留客户端的公网 Host 和 WebSocket Origin，并转发 WebSocket Upgrade。请在代理层屏蔽 `/internal` 和 `/internal/` 下的所有路径。此配置会为会话 Cookie 启用 Secure。若使用本地模式的一次性链接，请关闭代理 URL 查询参数日志或遮蔽 `token`。登录限流使用网关看到的连接端地址，同一反向代理后的请求共用失败计数，建议在代理层加客户端限流。

## 浏览器协议

- `GET /api/auth/me` 返回运行模式和会话身份。本地模式兑换登录链接后跳转到工作区。组织模式使用 `POST /api/auth/login`、`POST /api/auth/change-password` 和 `POST /api/auth/logout`。
- `POST /api/rpc` 接收 `workspaceRoot` 和 Host `command`。组织模式下，创建会话可指定外层 `modeRef`，执行 `run.submit` 时指定外层 `providerId`。RPC 沿用 Host 的成功和错误格式，组织权限拒绝会返回 HTTP 403，预算硬拦截返回 429。
- `/api/org/` 仅在组织模式启用。操作及会话审计支持 `memberId`、`action`、`target`、`from`、`through`、`limit` 和 `before`。普通成员的审计身份由服务器固定为本人。
- RPC 和所有认证及组织写请求都要求匹配的 `Origin` 和 `X-Saturn-CSRF: 1`。WebSocket 握手同样校验 Origin 和会话。
- `GET /api/ws` 建立 WebSocket。发送 `{ "type":"subscribe", "subscriptionId":"run", "runId":"…", "after":"0" }` 订阅 Run。省略 `runId` 可以订阅授权工作区内的会话事件。更新以 `events` 批量返回。客户端可以用带同一 ID 的 `unsubscribe` 取消订阅，断线重连时可以从上一次游标恢复。
- 内部引导、健康检查和关闭接口只接受直接回环控制请求，必须附带 `X-Saturn-Control-Token`。带浏览器 Origin 或代理转发头的请求会被拒绝。

网关优先托管 Web 构建产物。仅在缺少产物时显示连接检查页。

## 处理待核对预算

组织管理员打开 **Organization → Budgets → Pending reservations**。网关提交后如果没有收到 Run ID，预占会保留，满 15 分钟后才会出现在列表中。等待时间本身不能证明任务没有启动。

1. 点击 **Review**，核对成员、提交时间、工作区和会话。打开对应 Host 的会话历史，确认提交是否生成了 Run。
2. 若已有 Run 或无法确认，选择 **Keep reservation**，保留额度并继续对账。
3. 只有确认没有创建 Run 时，才填写核对依据，勾选确认并选择 **Release reservation**。不要在原因中填写密钥或消息正文。
4. 刷新用量并查看操作审计和会话审计中的 `budget.release`。重复确认同一笔已释放的预占不会再次扣减用量。

待核对列表通过 `GET /api/org/reservations` 分页返回，每页最多 50 项。使用返回的 `nextBefore` 作为下一次请求的 `before`。释放接口为 `POST /api/org/reservations/{dispatchId}/release`，需要 `confirmedNoRun: true` 以及 1 至 256 字符的 `reason`。
