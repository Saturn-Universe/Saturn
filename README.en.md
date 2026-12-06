<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-pixel-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-pixel-light.svg">
  <img src="docs/assets/saturn-pixel-light.svg" width="128" height="128" alt="">
</picture>

<h1>Saturn</h1>

<p><a href="README.md">中文</a> · <strong>English</strong></p>

<p><strong>Every security framework can be a Mode.</strong></p>

<p>
  Saturn is a local multi-agent runtime for security and engineering workflows. Use the built-in Mode for everyday development and remote team collaboration, or use the <a href="https://github.com/cordiverse/cordis">Cordis</a> plugin system to package the prompts, tools, sandbox policies, and boards for security analysis, CTF, or knowledge workflows into an installable Mode.
</p>

<p>
  <a href="https://saturn-universe.github.io/Saturn-docs/en/"><img src="https://img.shields.io/badge/docs-Saturn%20Docs-d97706" alt="Saturn Docs"></a>
  <img src="https://img.shields.io/badge/license-AGPL--3.0%20%C2%B7%20SDK%20Apache--2.0-0284c7" alt="License">
  <img src="https://img.shields.io/badge/node-%3E%3D26-d97706" alt="Node 26+">
  <img src="https://img.shields.io/badge/sandboxes-Docker%20%C2%B7%20gVisor%20%C2%B7%20Sysbox-0891b2" alt="Sandboxes">
  <img src="https://img.shields.io/badge/state-SQLite%20EventLog-1e293b" alt="SQLite EventLog">
</p>

<p>
  <a href="https://saturn-universe.github.io/Saturn-docs/en/">Docs Site</a> ·
  <a href="#3-minute-quickstart">Quickstart</a> ·
  <a href="#modes-and-bundles">Modes and Bundles</a> ·
  <a href="#remote-team-collaboration">Remote Collaboration</a> ·
  <a href="#runtime-architecture">Architecture</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="docs/mode-development.md">Build a Mode</a> ·
  <a href="#security-isolation--trust-boundaries">Security Isolation</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#documentation">Documentation</a>
</p>

</div>

```bash
saturn
```

By default, Saturn launches `default@1` on your host machine with no Docker required. For container isolation or domain-specific workflows, pick a Mode with `--mode`; with `per_run_and_worker`, each worker gets its own container.

<!-- TUI Demo Preview: save terminal recording to docs/assets/tui-demo.gif and uncomment below -->
<!-- ![Saturn Braille 3D TUI Demo](docs/assets/tui-demo.gif) -->

## Why Saturn

- **Everything is a Mode, composable on [Cordis](https://github.com/cordiverse/cordis)**: Package prompts, toolsets, container images, per-worker model routes and independent budgets, completion guards, permission policies, and web boards into self-contained Modes. Security and engineering workflows share the same local runtime and switch cleanly inside isolated Cordis scopes.
- **Container backends and strict egress control**: Modes can use Docker, gVisor, or Sysbox, with `fail_closed` stopping execution by default when a container is unavailable. Supports `strict_proxy` isolated-bridge allowlisted egress, dynamic plugin proxy and `/readonly/` CA mounts, single-GPU passthrough on the main container, and deterministic offline sandbox jobs.
- **Multimodal workflows, parallel teams, and durable recovery**: Built-in `view_image` workspace vision and MCP image inputs pair with multi-agent orchestration backed by compressed, deduplicated SQLite EventLogs. Supports fast read-only snapshot `/resume`, automatic terminal reattach to occupied session runs, live `Enter` / `/steer` redirection, `/btw` side questions, and restart-safe `ask_operator` / `/respond` human-in-the-loop requests.
- **Role-based remote team collaboration**: Expose a workspace gateway with `saturn serve` supporting `observer`, `collaborator`, and `lead` roles, session/subagent allowlists, remote approvals and operator responses, Run-scoped board actions (`board.action`), and independent audit logs — while keeping model configs and credentials strictly on the Host.

## Modes and Bundles

Saturn ships with `default@1` for general development. Saturn Universe distributes domain workflows as separate Mode Bundle v1 repositories.

- **[CTF Mode](https://github.com/Saturn-Universe/ctf-mode)** (`ctf@1`), formerly built into Saturn, provides a live competition board and keeps notes and evidence together for each challenge. It uses Docker with a separate container for each worker.
- **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** builds a local wiki from your source documents. You can review entries and trace answers back to their sources.

Install external bundles from Git with `saturn mode install <git-url>`. To try Knowledge Wiki in a project, install the bundle and start its build Mode:

```bash
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn --mode wiki-build@1
```

Ask Saturn to initialize the wiki, then place a source document in `.saturn-wiki/raw/` and ask it to build and review an entry. Once published, switch with `/mode wiki-query@1` and ask a question the document answers.

## Runtime Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn Runtime Architecture" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

## 3-Minute Quickstart

Install Node.js 26 or newer, then install and launch Saturn in the project directory you want to explore:

```bash
npm install -g @saturn-universe/cli
saturn
```

On first launch, type `/provider` inside the TUI to run the interactive setup wizard — choose a provider (built-in presets for OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, OpenCode Go / Zen, or a custom endpoint), probe available models, and test connectivity. You can also configure providers ahead of time from your shell with `saturn provider add`.

At the Saturn prompt, try “List the top-level directories in this project and explain what each one contains.” You should see a summary of your own workspace.

<details>
<summary>Other installation options</summary>

**CLI and container image.** Start Docker first. On macOS or Linux, run:

```bash
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
```

On Windows, run this in PowerShell:

```powershell
irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex
```

**Build from source.** Install Git and pnpm `12.18.0`, then run:

```bash
git clone https://github.com/Saturn-Universe/Saturn.git
cd Saturn
pnpm install --frozen-lockfile
pnpm build
pnpm link:cli
```

</details>

Use `saturn --version` to check the installed version, `saturn doctor` to diagnose configuration issues, `saturn provider test --vision` to verify multimodal image input, and `saturn update` (or `/update` in the TUI) to upgrade the CLI. Installing bundles from Git requires Git.

## Remote Team Collaboration

Run `saturn serve` in a server workspace to publish a collaboration gateway, and mint single-use invites with `saturn access invite --name <name> --role <observer|collaborator|lead>`. Invited members connect with `saturn --remote ALIAS`:

- **`observer`**: inspect authorized sessions, agent state, live progress, and approval outcomes;
- **`collaborator`**: create sessions, submit runs, message subagents, ask private `/btw` questions, send targeted steering (also via `saturn --remote ALIAS steer`), and submit `planner_hint` via authorized boards;
- **`lead`**: full run control, including remote tool approvals/denials, answering `ask_operator` requests via `/respond`, stopping workers from authorized boards, cancellation, and resumption.

Model credentials stay on the Host machine. Gateways support per-member session and subagent allowlists (`saturn access grant`), independent audit logs (`saturn access audit`), Mode-level `remote_write` gating, Run-scoped board action grants (`board.action`), and two-account OS-isolated deployment. See the [remote collaboration guide](https://saturn-universe.github.io/Saturn-docs/en/guide/remote-collaboration) or the [in-repo guide (Chinese)](docs/remote-access.md).

## Configuration

After running `/provider` in the TUI, `saturn provider add`, or `saturn config init`, your user configuration lives at `~/.saturn/config.toml`:

```toml
version = 1
default_profile = "example/example-model"

[providers.example]
base_url = "https://api.example.com/v1"
protocol = "openai-responses"
credential_ref = "env:SATURN_PROVIDER_API_KEY"
models = ["example-model"]

[run_defaults]
mode_ref = "default@1"
permission_mode = "default"

[modes."custom@1".plugins.my_plugin]
enabled = true
entry = "./plugins/my-plugin/index.mjs"
allowed_tools = ["my_tool"]

[modes."custom@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "ghcr.io/saturn-universe/saturn/saturn-sandbox:latest"
network = "none"
fallback_policy = "fail_closed"
```

<details>
<summary>Full Configuration Reference (model overrides, MCP, Web Search, team & sandbox limits, update checks)</summary>

See the full template in [`config.example.toml`](config.example.toml), which covers:
- `[providers.<id>.model_overrides."<model>"]`: custom context window, output token cap, pricing, and reasoning effort levels; named provider instances can also be renamed via `saturn provider rename`;
- `[mcp_servers.<name>]`: global stdio / Streamable HTTP MCP servers with explicit read-only tool allowlists;
- `[web_search]`: Host-side online search and page fetch (container sandboxes keep their own isolated network policy);
- `[modes."<ref>".team]`, `[modes."<ref>".worker]`, and `[modes."<ref>".sandbox]`: team concurrency/depth caps, per-worker model routing and independent `max_total_tokens` / `max_turns` budgets, `per_run_and_worker` lifecycle, `strict_proxy` allowlisted egress and `extra_hosts`, `/readonly/...` mounts, single-GPU `gpu_device` selection, CPU/memory/PID quotas, and `ttl` retention;
- `check_updates = false`: disable quiet startup update checks.

</details>

## Security Isolation & Trust Boundaries

| Mechanism | Default Behavior & Guarantees |
| --- | --- |
| **Container isolation** | Modes can use Docker, gVisor, or Sysbox. The `per_run_and_worker` scope gives each worker its own container; also supports single-GPU passthrough on the main container and offline deterministic plugin jobs. |
| **Host fallback** | An unavailable container stops execution by default. A Mode can permit host fallback with `fallback_policy = "allow_host_fallback"`. The CLI can also permit it with `--allow-unsafe-sandbox-fallback`. |
| **Workspace snapshots** | The container snapshot skips `.saturn`, files named `.env` or beginning with `.env.`, and symbolic links. A workspace snapshot can include `.git`. Saturn keeps its model credentials on the host. |
| **Quotas, networking and MCP** | Modes can cap team concurrency, per-worker budgets, and CPU/memory/PID/soft disk limits, with `none`, `internal`, `proxy`, `strict_proxy` (isolated bridge + managed allowlist proxy; direct egress remains blocked if proxy exits), or `bridge` networking. Project-level `.mcp.json` servers require `saturn mcp trust`. |
| **Remote access & governance** | Gateway and Host can run under separate low-privilege OS accounts, storing only SHA-256 digests of device tokens. External Modes default to read-only remotely (`remote_write = true` opts in), with scoped session/subagent allowlists, Run-scoped board action grants (`board.action`), and independent audit logs. |

## Common Interactive & Management Commands

- **Setup and session controls**: `/provider` opens the interactive provider wizard, `/model` and `/effort [worker]` switch models and reasoning effort, `/mode [name]` lists or switches Modes, `/resume` quickly opens recent sessions or resumes paused runs, and `/permission [strict|default|full]` changes the approval policy.
- **Live intervention, teams, and tools**: type and press `Enter` while a run is active (or use `/steer`) to steer live, `/respond` to answer or cancel durable operator requests, `/btw` for side questions without polluting history, `/team` to orchestrate subagents, `/skill` and `/mcp` to manage skills and external tools, `/board` to show the active Mode’s web board URL, `/usage` to inspect token usage, `/export` to export JSONL, and `/update` to upgrade Saturn.

```bash
# Providers · Vision Test · Self-Update · Skills · MCP · Sandbox Lifecycle
saturn provider test --vision
saturn provider rename old-name new-name
saturn update
saturn skill add github:owner/repo/path/to/skill --scope user
saturn mcp trust
saturn sandbox list && saturn sandbox clean --older-than 24
```

Use `saturn mode list` to list Modes and `saturn mode check <local-directory>` to validate a local bundle. To uninstall a bundle, pass its directory name, for example `saturn mode remove knowledge-wiki`.

## FAQ

1. **What is the difference between a Mode, Plugin, Skill, and MCP?**
   In short: a **Skill** is an instruction playbook, an **MCP** server exposes external tools, a **Plugin** is Cordis extension code running inside the Host, and a **Mode** packages prompts, plugins, sandbox policies, and boards into a complete workflow. Pick a `--mode` for daily use, add Skills/MCP for quick capabilities, or build a Mode to package a full vertical workflow.
2. **When do I need Docker?**
   `default@1` runs on the host. For a Docker Mode, start Docker and pull the image named in its configuration. The installer pulls `ghcr.io/saturn-universe/saturn/saturn-sandbox:latest`. If your Mode uses the runtime’s short default name, tag the downloaded image with `docker tag ghcr.io/saturn-universe/saturn/saturn-sandbox:latest saturn-sandbox:latest`.
3. **How do I plug in my own tools, MCP servers, or build a custom Mode?**
   For lightweight extensions, drop skills into `~/.saturn/skills/` or attach MCP servers via `saturn mcp add`. To package a full domain workflow (prompts, Cordis plugin tools, sandbox policy, and board) as a reusable Mode, run `pnpm mode:create <name>` and install the generated bundle with `saturn mode install ./modes/<name>`. See the [Mode Development Guide](docs/mode-development.md).

## Responsible Use

Use Saturn and its external Modes in accordance with applicable laws and with the necessary authorization. Unauthorized scanning, exploitation, or data access against systems you do not own or have explicit permission to test is strictly prohibited. Operators are solely responsible for obtaining proper authorization and complying with all applicable laws.

## Documentation

Visit the full bilingual documentation site at **[Saturn Docs (saturn-universe.github.io/Saturn-docs/en/)](https://saturn-universe.github.io/Saturn-docs/en/)**, or browse the in-repo reference documents below:

- **[Saturn Docs (Official Website)](https://saturn-universe.github.io/Saturn-docs/en/)** — quickstart, TUI & multimodal workflows, container sandboxes & strict egress, remote collaboration, CLI/config reference, and Mode development guides.
- **[Remote Collaboration & Deployment Guide (zh-CN)](docs/remote-access.md)** — role-based collaboration (`observer` / `collaborator` / `lead`), board action grants, scoped grants and auditing, two-account production deployment, and HTTP v1 API.
- **[Mode Quickstart (zh-CN)](docs/mode-quickstart.zh-CN.md)** — scaffold and verify your first read-only Mode with `pnpm mode:create`.
- **[Mode Development Guide](docs/mode-development.md)** — `ModeDefinition` schema, `@saturn-universe/plugin-sdk` v1, strict egress proxy & dynamic CA mounts, per-worker routing/budgets, completion guards, `ask_operator`, offline sandbox jobs, and testing custom Modes.
- **[Configuration Template](config.example.toml)** — complete starter config for providers, defaults, MCP, Web Search, plugins, and custom Modes.

To report a security vulnerability, see [SECURITY.md](SECURITY.md). To contribute code and verify workspace boundaries, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License & Commercial Use

- **Core Runtime & Built-in Plugins**: Licensed under **`AGPL-3.0-only`** (see [`LICENSE`](LICENSE)); hosted/network deployments of modified versions must comply with AGPL-3.0 source disclosure obligations.
- **Plugin SDK (`@saturn-universe/plugin-sdk`)**: Licensed under **`Apache-2.0`** (see [`packages/plugin-sdk/LICENSE`](packages/plugin-sdk/LICENSE)), allowing independent plugins and custom Modes to be written and distributed permissively.
- **Attribution & Commercial Licensing**: Redistributions must preserve copyright notices and [`NOTICE`](NOTICE); closed-source embedding, OEM redistribution, or commercial SaaS exemptions require a commercial license (see [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md)).
