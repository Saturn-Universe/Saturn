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
  Saturn is a local multi-agent runtime. Use the built-in Mode for everyday development, or use the <a href="https://github.com/cordiverse/cordis">Cordis</a> plugin system to package the prompts, tools, sandbox policies, and dashboards for a security workflow into an installable Mode.
</p>

<p>
  <img src="https://img.shields.io/badge/license-AGPL--3.0%20%C2%B7%20SDK%20Apache--2.0-0284c7" alt="License">
  <img src="https://img.shields.io/badge/node-%3E%3D26-d97706" alt="Node 26+">
  <img src="https://img.shields.io/badge/sandboxes-Docker%20%C2%B7%20gVisor%20%C2%B7%20Sysbox-0891b2" alt="Sandboxes">
  <img src="https://img.shields.io/badge/state-SQLite%20EventLog-1e293b" alt="SQLite EventLog">
</p>

<p>
  <a href="#3-minute-quickstart">Quickstart</a> ·
  <a href="#modes-and-bundles">Modes and Bundles</a> ·
  <a href="#runtime-architecture">Architecture</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="docs/mode-development.md">Build a Mode</a> ·
  <a href="#security-isolation--trust-boundaries">Security Isolation</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#documentation">Documentation</a>
</p>

</div>

```bash
saturn --mode default@1
```

`default@1` runs on your machine and needs no Docker. For container isolation, choose a Mode with a container backend. With `per_run_and_worker`, each worker gets its own container.

<!-- TUI Demo Preview: save terminal recording to docs/assets/tui-demo.gif and uncomment below -->
<!-- ![Saturn Braille 3D TUI Demo](docs/assets/tui-demo.gif) -->

## Why Saturn

- **Everything is a Mode, composable on [Cordis](https://github.com/cordiverse/cordis)**: Package prompts, toolsets, container images, permission policies, and web boards into self-contained Modes. Different domain workflows share the same local runtime.
- **Container backends.** Modes can use Docker, gVisor, or Sysbox. With `fail_closed`, an unavailable container stops execution by default.
- **Parallel tasks and session recovery.** A coordinator delegates work to other agents. Saturn saves session history in local SQLite. Use `/resume` to reopen a session or continue a paused run, `/steer` to redirect ongoing work, and `/btw` to ask a side question.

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

Install Node.js 26 or newer, then run these commands from the project directory you want to explore. `saturn provider add` prompts you to connect a provider and choose a model.

```bash
npm install -g @saturn-universe/cli
saturn provider add
saturn --mode default@1
```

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

Use `saturn --version` to check the installed version or `saturn doctor` to diagnose configuration issues. Installing bundles from Git requires Git.

## Read-only remote access

Run `saturn serve` in the server workspace. Invited members can open sessions and follow runs with `saturn --remote ALIAS`. See the [remote access and deployment guide (Chinese)](docs/remote-access.md).

## Configuration

After running `saturn provider add` or `saturn config init`, your user configuration lives at `~/.saturn/config.toml`:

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
<summary>Full Configuration Reference (model overrides, MCP, Web Search, readonly mounts, heavy sandbox)</summary>

See the full template in [`config.example.toml`](config.example.toml), which covers:
- `[providers.<id>.model_overrides."<model>"]`: custom context window, output token cap, and reasoning effort levels;
- `[mcp_servers.<name>]`: global stdio / Streamable HTTP MCP servers with explicit read-only tool allowlists;
- `[web_search]`: Host-side online search and page fetch (container sandboxes keep their own isolated network policy);
- `[modes."<ref>".sandbox]`: `per_run_and_worker` lifecycle, `/readonly/...` mounts, CPU/memory/PID quotas, and `ttl` retention.

</details>

## Security Isolation & Trust Boundaries

| Mechanism | Default Behavior & Guarantees |
| --- | --- |
| **Container isolation** | Modes can use Docker, gVisor, or Sysbox. The `per_run_and_worker` scope gives each worker its own container. |
| **Host fallback** | An unavailable container stops execution by default. A Mode can permit host fallback with `fallback_policy = "allow_host_fallback"`. The CLI can also permit it with `--allow-unsafe-sandbox-fallback`. |
| **Workspace snapshots** | The container snapshot skips `.saturn`, files named `.env` or beginning with `.env.`, and symbolic links. A workspace snapshot can include `.git`. Saturn keeps its model credentials on the host. |
| **Quotas, networking and MCP** | Modes can set CPU, memory, PID and soft disk limits, and choose `none`, `internal`, `proxy`, or `bridge` networking. Project-level `.mcp.json` servers require `saturn mcp trust`. |

## Common Interactive & Management Commands

- **Session and Mode controls.** `/mode` lists the active and available Modes. `/mode <name>` switches Mode. `/resume` reopens a session or continues a paused run. `/permission [strict|default|full]` changes the approval policy.
- **Live Intervention & Board**: `/steer` to guide an active run, `/btw` for side questions without polluting history, `/board` to show the active Mode plugin’s web board URL, `/usage` to inspect token usage.

```bash
# Skills · MCP · Sandbox Lifecycle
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

For Mode SDK APIs, full configuration templates, and external Mode installation, see:

- **[Mode Quickstart (zh-CN)](docs/mode-quickstart.zh-CN.md)** — scaffold and verify your first read-only Mode with `pnpm mode:create`.
- **[Mode Development Guide](docs/mode-development.md)** — `ModeDefinition` schema, `@saturn-universe/plugin-sdk` v1, Cordis plugin registration, and writing and testing custom Modes.
- **[Configuration Template](config.example.toml)** — complete starter config for providers, defaults, MCP, Web Search, plugins, and custom Modes.

To report a security vulnerability, see [SECURITY.md](SECURITY.md). To contribute code and verify workspace boundaries, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License & Commercial Use

- **Core Runtime & Built-in Plugins**: Licensed under **`AGPL-3.0-only`** (see [`LICENSE`](LICENSE)); hosted/network deployments of modified versions must comply with AGPL-3.0 source disclosure obligations.
- **Plugin SDK (`@saturn-universe/plugin-sdk`)**: Licensed under **`Apache-2.0`** (see [`packages/plugin-sdk/LICENSE`](packages/plugin-sdk/LICENSE)), allowing independent plugins and custom Modes to be written and distributed permissively.
- **Attribution & Commercial Licensing**: Redistributions must preserve copyright notices and [`NOTICE`](NOTICE); closed-source embedding, OEM redistribution, or commercial SaaS exemptions require a commercial license (see [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md)).
