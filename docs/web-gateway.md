# Saturn Web 网关

## 独立安装

使用 Node.js 26 或更高版本。只用浏览器时，在受信任的项目目录运行以下命令。

```sh
npm install -g @saturn-universe/web@dev
saturn-web --open
saturn-web status
```

启动时会复用当前目录的 Host，或在没有 Host 时自动启动。使用 `saturn-web shutdown` 单独关闭网关。确认没有任务运行后，可以在原工作区运行 `saturn-web host shutdown`。使用 `saturn-web org init` 和 `saturn-web --org-mode` 管理组织实例。

CLI 和 Web 分别使用 `npm uninstall -g @saturn-universe/cli` 和 `npm uninstall -g @saturn-universe/web` 卸载。升级或卸载前先关闭相应进程。两个入口使用同一用户的 Saturn 配置和工作区。离线 ZIP 分别提供 `saturn` 和 `saturn-web` 启动器，建议解压到独立目录。

## 通过 CLI 启动

Web 独立编号。此入口需要在同一个 npm 全局目录安装同次发布的 CLI 和 Web。可用 `npm view @saturn-universe/cli@dev saturnWebVersion` 查询开发版 CLI 配套的 Web 版本。两个包不配套时仍可直接使用独立的 `saturn-web` 命令。

`saturn web` 默认在 `127.0.0.1` 的空闲端口启动后台网关，打印有效期为 5 分钟的一次性登录链接。带 `--open` 时，CLI 会尝试用默认浏览器打开链接。首次启动目录是默认授权根目录。可重复指定 `--workspace DIR` 授权其他本地根目录。本机登录后也可以从侧栏「项目」旁的文件夹按钮添加可信目录，网关会记住这些目录，切换时启动或复用对应的 Host。此入口仅限本机个人模式。更改运行模式、监听地址、固定端口、公网来源或启动参数授权的目录前，先运行 `saturn shutdown web`。

```sh
saturn init --start-host
saturn web --open
saturn status
saturn shutdown web
```

`saturn status` 同时检查当前工作区的 Host 和 Web 网关。仅网关运行时，命令仍会显示网关地址并返回成功。两者都未运行时，命令保留 `HOST_UNAVAILABLE` 和退出码 3。

`saturn shutdown web` 关闭网关连接。Host 和已启动的 Run 会继续执行。`saturn shutdown` 只关闭当前工作区的 Host。本机个人模式打开工作区时会按需启动 Host。网关日志位于 `SATURN_HOME/logs/web-gateway.log`，达到 10 MiB 时轮转，保留一份 `.1`。

## Windows 登录后自动启动

在源码目录完成 `pnpm build` 后，用 PowerShell 运行 `.\scripts\web-service.ps1 Install`。脚本在当前用户的启动文件夹创建「Saturn Web」快捷方式。下次登录时，网关会在后台监听 `127.0.0.1:11437`，复用当前用户的配置。可用 `-Port` 指定端口。首次安装后可双击该快捷方式直接启动，再执行 `saturn web --open` 登录。

用 `.\scripts\web-service.ps1 Status` 查看启动项，运行 `saturn status` 检查实际进程。网关异常退出后最多连续重试三次。主动执行 `saturn shutdown web` 会让它保持停止直到再次手动启动或下次登录。移动源码目录前先用 `.\scripts\web-service.ps1 Remove` 移除启动项。

## 配置工作区

- 点击侧栏「项目」旁的文件夹按钮，选择可信目录。也可通过「…」中的「通过路径打开」粘贴绝对路径。取消选择会保留当前项目。通过此入口添加的目录保存在用户目录下的 `web-workspaces.json`。需要撤销时，停止网关后从该文件的数组中移除对应目录，再重新启动。启动目录和命令行授权仍然有效。
- 本机个人模式下，普通新对话首轮完成后会额外调用一次当前模型生成标题，可能产生模型费用。手动命名优先，生成失败保留原标题。已有对话可从「重命名」选择「生成标题」。这会调用对话使用的模型，检查建议后再保存。
- 本机个人模式的知识库优先读取 Knowledge Wiki 已选择的共享库，再查找当前用户安装的 Mode 配置及工作区默认库。会话笔记单独存放在浏览器中。
- 在「技能 → 管理技能」选择包含一个 `SKILL.md` 的目录或 ZIP。导入前检查清单及资源，最多 256 个文件、解压后共 4 MiB。确认来源可信后再安装。重启对应 Host 后刷新运行清单。

## 在浏览器和终端之间继续工作

浏览器、TUI 和 CLI 使用同一工作区的 Host。切换客户端时，先核对工作区，再选择原会话。用 `Ctrl + K`（macOS 用 `⌘ + K`）搜索已加载的会话或打开设置。旧会话可从侧栏搜索。工作区目录必须已由启动网关的用户授权。

| 要做的事                   | WebUI 入口                   | 切换客户端时的注意事项                                                             |
| -------------------------- | ---------------------------- | ---------------------------------------------------------------------------------- |
| 查看运行进度、审批或取消   | 对话时间线和右侧面板         | 断线后先检查已有消息与运行状态，以免重复提交                                       |
| 等待当前运行结束后追加消息 | 输入框的排队操作             | 已提交队列由 Host 保存，未发送的草稿和附件不会跟随到其他客户端                     |
| 选择模型或 Mode            | 输入框底部、侧栏和会话菜单   | 新对话默认值与现有会话分别管理                                                     |
| 检查调用和消耗             | 资源中心 → 活动与用量        | 时长、轮次和调用关系按会话记录还原。缺少起止事件时以顺序查看。长会话可继续加载记录 |
| 查看团队进展               | 任务空间、成员列表和星轨看板 | 仅展示有记录的成员及进展。Shell 命令和终端快捷键继续在终端使用                     |

## 模型服务与 Mode

在「设置 → 模型服务」中选择新对话的默认模型和推理强度。可选强度取决于 Host 报告的模型能力。已有对话可在输入框下方单独选择模型。浏览器按账号和工作区保存这些偏好，换浏览器或更换网关端口后需重新设置。

本地用户可在此添加、编辑或删除用户级服务。此处与 CLI 共用配置，更改会影响使用同一 Saturn 主目录的其他工作区。保存时不会探测上游，也不会回显已保存的密钥。编辑需要重新输入密钥，只有免认证的本机服务可留空。组织成员只能选择获分配的服务，管理员可从此页进入组织管理。

保存后，各工作区的 Host 会分别验证并应用配置。工作区内的同名服务仍然优先。页面会列出本次授权的各工作区状态，终端和浏览器中的模型列表会自动更新。若某个工作区加载失败，该 Host 继续使用上次有效的配置。修正配置后点击「重试应用」，无需重新填写密钥。手动编辑配置文件也会触发检查。尚未启动的 Host 会在启动时读取配置。

正在执行的任务以及它后续创建的 Worker 会沿用启动时的模型和密钥。普通删除只影响新任务，原来选中的模型被删除后需要重新选择。若需要立即停用，在删除时勾选「同时取消各工作区正在使用此服务的任务」并确认。此操作只影响使用该用户级服务的任务，不会撤销供应商侧的密钥。

Host 重启后不会从会话记录中恢复旧密钥。恢复任务时如果原有模型配置或密钥已变化，系统会报告历史版本不可用。请恢复原配置和凭据，或另开任务使用当前配置。

侧栏的 Mode 选择器用于新对话。在搜索框输入名称或标识，按方向键选择，按 Enter 确认。「设置 → Mode 区」可以管理分类、收藏和最近选择。这里仅列出已安装且当前身份可用的 Mode。若要改变已有会话，等待任务结束后，打开会话右上角的「… → 切换当前会话的 Mode」，选择后点击「应用到当前会话」。

## 比赛与任务

切换到声明了 `competitions` 视图的 Mode 后，从侧栏进入比赛列表。入口名称由 [Mode 的 Web 配置](mode-development.md) 决定。新建时可选择「CTF 比赛」或「其他任务」。每项任务可以关联多个会话，使用会话选择器旁的「＋」添加。已有的活跃 CTF 会话默认单独列在「其他任务」。未声明比赛视图的 Mode 不显示比赛入口。

任务名称、分类、截止时间、会话分组和高级设置保存在网关的 `SATURN_HOME/web-tasks.sqlite`，按账号、工作区和 Mode 隔离。同一网关上的本地登录共用本地身份。换浏览器后重新登录，在任务空间即可查看分组。截止时间按录入时的本地时间显示，不触发自动执行。备份时先关闭网关，将此文件与对应工作区数据一起保留。

升级后请先用保存旧分组的浏览器，访问原来的网关地址和端口，打开相应的任务空间。可写用户的旧分组会自动导入，未能合并的分组会保留在浏览器中。多个浏览器同时编辑同一任务时，后保存的页面会提示冲突。先复制尚未保存的内容，再点「重新加载任务」核对并重新编辑。分组保存失败时，已创建的会话仍可在「其他任务」中找到。

「高级设置」对任务内所有会话的后续运行生效。默认沿用会话模型。指定本地模型后，可给子代理选择另一服务商的模型，留空时先使用 Mode 指定的子模型，再回退到主模型。单个成员明确指定的模型优先于任务设置。两个模型可分别设置各自支持的推理强度。本地还可设置单次运行 Token 和轮次上限。组织模式只能选择获分配的 Provider，Token 上限仍受组织预算约束。清空上限后沿用默认策略。

作战舱按代理展示对话和已加载消息的顺序轨迹。星轨统计所选会话最近一次 Run 的分工完成比例；没有分工记录时显示成员完成比例。事实图谱和产物库依据运行记录中的结构化事实、来源与产物引用展示，可手动加载更多事件。产物记录不保证文件仍然存在。

## 给对话添加附件

点击回形针、拖放文件或粘贴截图。点击附件可预览，点旁边的 × 可移除。每条消息最多 5 个附件，UTF-8 文本合计最多 64 KiB，正文会随消息一起发送给模型。

本地模式下，选择已声明支持图片输入的模型后，可以给主代理发送 PNG、JPEG 和 WebP 图片。浏览器将图片转成静态 PNG，原文件每张最多 4 MiB，宽高均不超过 8192 像素，最多 1200 万像素，转换后合计最多 4 MiB。发送时图片保存在工作区的产物存储中，模型收到图片内容。组织模式、排队消息和子代理指令仅支持文本，切换到不支持图片的模型后请移除图片或切回支持的模型。

## 在资源中心查找产物

从侧栏打开「资源中心」的「产物库」。默认查看当前工作区，选择任务可以缩小范围，也可以输入完整作者 ID（如 `main`）筛选。任务内的「产物库」使用同一份索引。超过 100 个会话的任务按组查看，每组可以翻页。找不到较早的任务时，先加载更多会话。

组织成员只能读取属于自己的会话与运行产物。预览和下载时，网关会重新核对权限、文件大小和内容摘要。单文件下载上限为 64 MiB，超过 4 MiB 时分块传输，可查看进度或取消。浏览器收到完整文件并校验通过后才保存。文本预览显示前 64 KiB，PNG、JPEG 和 WebP 预览上限为 4 MiB。文件被移动或改写后，历史记录仍可能可见，但无法读取。

切换到「知识库」或「活动与用量」，选择会话查看来源、执行轨迹或用量。加载更早的消息可以补充历史记录。

在「知识库」中可以从事实创建个人笔记。选择多个会话作为来源，或给不同笔记添加相同标签，在「知识图谱」中查看关联。选择来源会话可查看该会话的最新证据。笔记保存在当前浏览器，按身份和工作区分开。清除网站数据会删除笔记。共享设备上请勿将敏感内容保存到笔记。

### 管理本地扩展

「技能」和 MCP 首先展示当前 Host 报告的清单。组织用户只能查看允许展示的条目。本地用户可点击管理按钮查看单独的用户配置。更改影响使用同一 Saturn 主目录的所有工作区，等待运行结束后重启 Host 即可刷新运行清单。

- 单文件技能支持填写名称、描述和 Markdown 指令。替换时需要输入完整的新内容。有附加文件的技能包请使用 `saturn skill` 管理。
- HTTP MCP 服务支持设置 HTTPS 或本机 HTTP 地址和超时。保存时只检查配置格式，运行状态以 Host 清单为准。需要认证、工具规则或 stdio 的服务请使用 `saturn mcp` 管理。
- 两个窗口同时修改一条配置时，先刷新列表并核对最新版本，再决定是否覆盖。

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

组织部署示例假定代理和网关在同一台主机，域名为 `saturn.example.com`，网关使用固定回环端口。请把所有示例域名替换成你的实际域名，确保域名解析到前置代理。仅对外开放代理所需端口；网关只监听 `127.0.0.1` 或 `::1`。

新环境先按「组织模式」初始化一次。使用与初始化相同的系统账号、`SATURN_HOME` 和工作区目录。若之前已运行其他模式的网关，先关闭它。

```sh
saturn shutdown web
saturn init --start-host
saturn web --org-mode --port 7440 --public-origin https://saturn.example.com
saturn status
```

浏览器使用公网 HTTPS 根地址。公网来源不能包含子路径、查询参数或片段。代理须保留浏览器的 Host 和 Origin，并允许 WebSocket 升级。不要把 Origin 改写为固定值。使用非标准 HTTPS 端口时，监听端口、浏览器地址和 `--public-origin` 应保持一致。公网模式的登录 Cookie 需要 HTTPS。以下示例限制 TLS 1.3。

### Nginx

将下面两段放入 Nginx 的 `http` 上下文，换成实际证书和私钥路径。示例假定独占 HTTPS 监听地址。多个站点共用监听地址时，握手可能使用默认站点的协议设置，请核对默认站点或为 Saturn 分配独立监听地址。用 `nginx -t` 验证配置，成功后按服务管理方式重载。参考 [Nginx WebSocket 代理](https://nginx.org/en/docs/http/websocket.html) 和 [TLS 配置](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_protocols)。

```nginx
map $http_upgrade $saturn_connection {
    default upgrade;
    '' close;
}

server {
    listen 443 ssl;
    server_name saturn.example.com;
    ssl_protocols TLSv1.3;
    ssl_certificate /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;

    location = /internal { return 404; }
    location ^~ /internal/ { return 404; }

    location / {
        proxy_pass http://127.0.0.1:7440;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $saturn_connection;
        proxy_read_timeout 1h;
        proxy_buffering off;
    }
}
```

### Caddy

将以下站点放入 Caddyfile。使用自动 HTTPS 时，先确认域名解析和证书签发条件。运行 `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` 验证后重载。Caddy 的 HTTP 上游代理默认保留原始 Host，并支持 WebSocket。参考 [Caddy reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) 和 [TLS 配置](https://caddyserver.com/docs/caddyfile/directives/tls)。

```caddyfile
saturn.example.com {
    tls {
        protocols tls1.3 tls1.3
    }
    @internal path /internal /internal/*
    handle @internal {
        respond 404
    }
    handle {
        reverse_proxy 127.0.0.1:7440
    }
}
```

### 上线检查与恢复

- 从浏览器打开 HTTPS 根地址，确认登录页和样式完整。登录后在浏览器开发者工具中确认 `/api/ws` 建立连接，并打开一条已有会话。代理应直接拒绝 `/internal` 和 `/internal/` 下的请求。
- 若静态页面可用而 API 返回 403，检查访问地址、Host、Origin 和 Cookie。若 WebSocket 周期性断开，检查代理升级配置和空闲超时。遇到 429 时遵循 `Retry-After`，登录失败按连接端地址与账号计数，另有全局限制。可在可信代理层增加按客户端限流。日志中不要记录登录令牌、Cookie 和请求正文。
- 仅网络中断时，页面会自动尝试重新订阅并刷新会话。若网关进程已退出，用原启动参数重新启动；本地模式使用新的一次性链接，组织模式按登录提示操作。任务可能仍在执行，先查历史再决定是否重试。
- 网关在线但提示 Host 不可用时，在原工作区执行 `saturn status`。确认 Host 已停止后，执行 `saturn init --start-host`，刷新页面并打开原会话。切换网关配置不要求停止 Host。需要维护 Host 时先等待任务结束。
- 备份组织配置前，先停止网关，按 SQLite 一致性备份要求保存数据库及对应主密钥。恢复后使用原服务账号启动，核对组织、工作区和历史会话。工作区数据需另行备份。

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
