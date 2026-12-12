# 自定义 Saturn 终端主题

在全屏 TUI 中输入 `/theme list`，用 ↑↓ 预览整个界面。Enter 应用，Esc 恢复。选好后用 `/theme --save` 保存。主题只影响当前客户端，远程会话也读取本机文件。

## 做一个自己的主题

1. 输入 `/theme export harbor`，在配置目录生成 `themes/harbor.toml`。默认配置目录是 `~/.saturn`，设置了 `SATURN_HOME` 时以它为准。导出会写入当前主题的完整深浅配色，不覆盖已有文件。
2. 编辑文件。可以直接换成下面的最小示例，或使用仓库里的 [Harbor 完整示例](../theme.example.toml)。
3. 在 Saturn 中输入 `/theme reload`，再输入 `/theme harbor --save`。以后编辑已应用的文件，执行 `/theme reload` 即可生效。

```toml
version = 1
name = "Harbor"

[dark]
background = "#112129"
accent = "#efc287"
secondary = "#7cd9ce"

[dark.footer]
background = "transparent"

[light]
background = "#f0eee5"
accent = "#854410"
secondary = "#006561"
```

命令使用文件名去掉 `.toml` 后的标识，`name` 用于展示。标识以小写英文字母或数字开头，也可包含点、短横线和下划线，末尾不能是点。保留名称有 `saturn`、`light`、`dark`、`list`、`reload`、`reset` 和 `export`。

## 命令

| 命令 | 用途 |
| --- | --- |
| `/theme` | 在当前主题中切换深浅模式 |
| `/theme light` 或 `/theme dark` | 指定明暗，保留当前主题 |
| `/theme list` | 打开预览选择器 |
| `/theme harbor` | 在本次 TUI 中应用 Harbor |
| `/theme --save` | 保存当前主题和明暗，也可将 `--save` 追加在名称、明暗或 `reset` 后 |
| `/theme reset` | 恢复内置 Saturn 配色，保留当前明暗，不删除文件 |
| `/theme export my-theme` | 导出完整的可编辑配色 |
| `/theme reload` | 重新扫描目录并读取偏好和当前配色，保留本次明确选择的主题和明暗 |

配置解析失败时，重载会保留原配色。启动时找不到保存的主题会使用内置配色。终端禁用颜色时仍可导出和重载。Saturn 不在后台监视主题文件。

## 颜色字段

`version = 1` 必填。`name`、`author`、`description` 为可选的单行文本。至少提供一个 `[dark]` 或 `[light]` 表。可以只写需要修改的字段，其他字段继承同一明暗模式的默认值。导出的主题包含全部颜色，删掉某个字段即可恢复继承。

| 分区 | 可用字段 |
| --- | --- |
| 基础 | `background`、`foreground`、`muted`、`accent`、`secondary`、`highlight` |
| `status` | `success`、`error`、`warning`、`thinking` |
| `timeline` | `user_background`、`user_accent`、`assistant`、`code` |
| `composer` | `border`、`prompt`、`placeholder` |
| `sidebar` | `divider`、`active_background`、`active_foreground` |
| `footer` | `background`、`foreground` |
| `logo` | `planet_highlight`、`planet`、`planet_shadow`、`ring`、`ring_highlight`、`glint`、`wordmark` |

真彩色使用 `"#RRGGBB"`。例如 `[dark.composer]` 下的 `border` 默认继承 `[dark]` 的 `accent`。消息、侧栏选中行和底栏的背景允许写 `"transparent"`，表示沿用主背景。主题只声明颜色。动画由 `SATURN_REDUCED_MOTION=1` 独立控制。

## 按终端设置偏好

在配置目录创建 `tui.toml`。下面的示例需要先安装 Harbor。没有相应终端时可以删去对应小节。

```toml
theme = "harbor"
appearance = "auto"
color_depth = "auto"
follow_mode_theme = false

[terminals.WindowsTerminal]
appearance = "dark"
color_depth = "truecolor"

[terminals.Termius]
theme = "saturn"
color_depth = "ansi16"
```

检测到 `WT_SESSION` 时使用 `WindowsTerminal`，否则按 `TERM_PROGRAM` 的值匹配。终端小节覆盖全局同名字段。已有对应终端小节时，`--save` 保存到该小节，否则写入全局。保存时会重新序列化 `tui.toml`，请将需要保留的注释放在主题文件中。

`appearance` 支持 `light`、`dark` 和 `auto`。自动模式根据 `COLORFGBG` 的背景编号判断，缺省为深色。`color_depth` 支持 `truecolor`、`ansi16` 和 `auto`。自动模式默认使用真彩色，在 Windows 的 Termius WinPTY 环境回退到 16 色。

16 色有独立的配色表，实际色值由终端的调色板决定。可在同一份主题文件中追加以下内容。

```toml
[dark.ansi16]
background = "black"
foreground = "white"
accent = "brightYellow"
secondary = "cyan"

[dark.ansi16.footer]
background = "transparent"
```

支持 `black`、`red`、`green`、`yellow`、`blue`、`magenta`、`cyan`、`white` 和对应亮色，如 `brightBlue`、`brightWhite`。没有提供 16 色配置时使用内置 16 色方案。要适配某个终端，可以复制同一份主题，修改其 16 色表，在 `tui.toml` 的终端小节指定该文件。

## 随 Mode 分发主题

在 Mode 根目录的 `themes/` 中放置主题文件，与 `mode.toml` 一起分发。一个包中的主题可通过该包声明的各个 Mode ref 访问。

```text
notes/
  mode.toml
  themes/
    harbor.toml
```

在 `mode.toml` 中为相应 Mode 指定推荐主题，名称不带扩展名。

```toml
[modes."notes@1"]
display_name = "Notes"

[modes."notes@1".tui]
theme = "harbor"
```

先用 `saturn mode check ./notes` 检查，再用 `saturn mode install ./notes` 安装。已启动的 TUI 可执行 `/theme reload`，输入 `/theme notes@1/harbor` 手动使用。移除 Mode 会一起移除随包提供的主题。需要保留时可提前导出为独立文件。

默认关闭自动跟随。将 `tui.toml` 中的 `follow_mode_theme` 设为 `true` 后，当前 Mode 的推荐主题优先于终端和全局偏好。切换到没有推荐主题的 Mode 时恢复偏好。手动选择主题或重置后，本次 TUI 保持用户的选择。单独切换明暗仍允许跟随 Mode。

## 分享社区主题

分享 `.toml` 文件和深浅模式截图，注明测试过的终端与色深。建议检查中文输入、代码块、错误提示、选中行和窄屏表现。接收方只需将文件放进 `themes/` 并执行 `/theme reload`。独立主题不需要安装插件。
