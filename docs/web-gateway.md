# Saturn Web 网关

`saturn web` 启动独立的后台网关并打印登录链接。重复执行会复用同一 `SATURN_HOME` 下的网关，并生成一条新的链接。链接 5 分钟内有效，只能使用一次。带 `--open` 时，CLI 会尝试用默认浏览器打开链接。

```sh
saturn web --port 0
saturn status
saturn shutdown web
```

默认监听 `127.0.0.1` 并分配空闲端口。已运行的网关接受省略的监听参数和 `--port 0`。若要更改监听地址或固定端口，先运行 `saturn shutdown web`。通过 `--host` 监听其他地址时仍使用明文 HTTP，请只在可信网络使用。登录后的浏览器会话可以调用本机 Host 命令，请勿共享登录链接。

`saturn status` 显示当前工作区 Host 和 Web 网关的状态。网关日志位于 `SATURN_HOME/logs/web-gateway.log`，达到 10 MiB 时轮转，保留一份 `.1`。正常关闭时删除 `web-gateway.json`，空的 `web-gateway.lock` 留在原处供后续进程安全加锁。如果网关异常退出，操作系统会释放锁，下一次启动会清理陈旧状态。

`saturn shutdown web` 关闭网关连接。Host 和 Run 会继续执行。`saturn shutdown` 仍然只关闭当前工作区的 Host。网关按需连接已经运行的 Host。首次启动网关的工作区用于未指定 `workspaceRoot` 的请求。

## 浏览器协议

浏览器打开 `/?token=…` 后，网关设置会话 Cookie 并跳转到 `/`。API 请求与 WebSocket 握手均须携带会话 Cookie 和与网关匹配的 `Origin`。浏览器从同源页面发起 JSON POST 或打开同源 WebSocket 时会自动带上所需信息。

- `POST /api/rpc` 接收 JSON `{ "workspaceRoot": "/path/to/project", "command": { "type": "host.status" } }`。Host 结果沿用 `{ requestId, ok, result }` 或 `{ requestId, ok, error }` 格式。每次请求独立连接 IPC，Host 重启后下一次请求会使用新连接。
- `GET /api/ws` 建立 WebSocket。发送 `{ "type": "subscribe", "subscriptionId": "local-run", "runId": "…", "after": "0" }` 订阅 Run。省略 `runId` 可订阅工作区各会话的已提交事件。两种请求都可带 `workspaceRoot`，`after` 是排除该位置的起始游标，缺省为 `"0"`。
- 订阅成功时收到 `subscribed`。更新以 `{ "type": "events", "events": [...] }` 批量发送，每项带有 `subscriptionId` 和 `run.progress` 或 `workspace.events` 类型。Run 更新使用 Host 进度页，工作区更新使用按会话分页的 Host 导出记录。工作区更新在各会话内保持顺序。Host 短暂不可用时收到 `subscription.error`，订阅会自动从保留的游标继续读取。
- 发送 `{ "type": "unsubscribe", "subscriptionId": "local-run" }` 停止订阅并收到 `unsubscribed`。网关关闭前会发送 `gateway.shutting_down`。

网关优先托管 `apps/web/dist`。该目录不存在时，根路径显示一个用于检查 WebSocket 连接状态的占位页。
