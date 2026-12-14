<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-wordmark-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-wordmark-light.png">
    <img src="docs/assets/saturn-wordmark-light.png" width="420" alt="Saturn">
  </picture>
</h1>

<p><a href="README.md">中文</a> · <strong>English</strong></p>

<h3>Every security framework can be a Mode.</h3>

<p>
  A local multi-agent runtime for security and engineering workflows — assemble hot-swappable Modes on <a href="https://github.com/cordiverse/cordis">Cordis</a>, backed by zero-secret container sandboxes, SQLite event sourcing, and role-based remote team collaboration.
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
  <a href="#quickstart">Quickstart</a> ·
  <a href="https://saturn-universe.github.io/Saturn-docs/en/changelog">Changelog</a> ·
  <a href="#modes--hot-swap">Modes</a> ·
  <a href="#remote-team-collaboration">Remote Teams</a> ·
  <a href="#zero-secret-sandboxes">Sandboxes</a> ·
  <a href="#runtime-architecture">Architecture</a>
</p>

</div>

https://github.com/user-attachments/assets/33dd19a6-4703-4383-af57-bba2f77fc852

## Quickstart

With Node.js 26 or later installed, run these two commands in your project directory.

```bash
npm install -g @saturn-universe/cli
saturn
```

On first launch, follow the prompt to connect a model. Then give Saturn a task in your own words.

> Find out how to run this project locally and write a short guide for a teammate who's just joined.

Use `/exit` to leave the interface. By default, the workspace Host keeps running submitted tasks (`keep_alive`). Set `exit_policy = "if_idle"` under `[host]` in `config.toml` to stop the Host after the last local TUI exits and all runs finish. Selecting `"shutdown"` requests immediate shutdown and may interrupt unfinished work. When you launch `saturn` again, use `/resume` to reopen the session. See the [TUI guide](https://saturn-universe.github.io/Saturn-docs/en/guide/tui-and-workflow).

**Local TUI (dev channel)** — During a run, press `Enter` to steer the current task or `Tab` to queue a message for the next turn. Use `/queue` to edit pending messages and `/shortcuts` to see key bindings. Run `saturn hosts` or type `/hosts` to find Hosts across workspaces. See the [terminal guide](https://saturn-universe.github.io/Saturn-docs/en/guide/tui-and-workflow).

While Saturn restores a large archive in the background, use `/resume` to browse sessions or start with `saturn --session <id>`. Some sessions show a short excerpt from the last compaction, which may omit newer messages. The Host loads the current history once ready. You can type a task during startup and press Esc to withdraw it while the prompt offers that option.

Automatic history compaction prepares `runtime.sqlite.query-cache` for large workspaces. Opening an existing archive without a valid cache requires a rebuild. The cache contains session data and needs the same protection as the database. It uses up to about 192 MiB and can be omitted from backups. You can delete it after stopping the Host. On Linux a cache hit also uses up to about 768 MiB of temporary disk space for the expanded query tables, released when the connection closes.

In the full-screen terminal, use `/theme` to switch between light and dark or `/theme list` to preview themes with the arrow keys. Press Enter to apply a theme and run `/theme --save` to keep it. To customize the colors, start with the [Harbor example](theme.example.toml) and the [theme guide](https://saturn-universe.github.io/Saturn-docs/en/guide/themes).

In scripts, run a UTF-8 task file with `saturn exec --text-file task.md --permission-mode strict`. For piped or redirected input, replace `--text-file task.md` with `--stdin`. See the [CLI reference](https://saturn-universe.github.io/Saturn-docs/en/reference/cli-and-slash).

<details>
<summary>Other installation options (sandbox image installer / build from source)</summary>

Install the prerelease with `npm install -g @saturn-universe/cli@dev`.

**Install CLI + sandbox image** (Docker is optional for host-only execution; if Docker is unavailable the installer warns and skips image pull, or pass `--no-docker` / `-NoDocker` to skip and `--registry` / `-Registry` for a custom npm registry):

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex
```

**Build from source** (requires Git and pnpm `12.18.0`):

```bash
git clone https://github.com/Saturn-Universe/Saturn.git && cd Saturn
pnpm install --frozen-lockfile && pnpm build && pnpm link:cli
```

</details>

## Highlights

- Switch **Modes** to suit the task. Use the built-in Mode to edit code or the knowledge wiki Mode to turn project notes into documentation with sources.
- Ask **subagents** to review the code and tests in parallel. Follow their progress and give them new information or change direction as they work.
- Invite teammates into a **shared workspace** to follow progress, assign tasks, or approve actions according to their role.
- Run tools in a **container sandbox** when a task needs isolation. Model credentials stay on the host.

## Modes & Hot-Swap

`default@1` handles everyday development out of the box. Domain workflows ship as standalone **Mode Bundle v1** repositories installable in one command:

| Mode | Purpose | Isolation |
| --- | --- | --- |
| **`default@1`** (built-in) | Everyday coding, multimodal analysis, and multi-agent teams | Runs directly on Host |
| **[CTF Mode](https://github.com/Saturn-Universe/ctf-mode)** (`ctf@1`) | Automated CTF solving, per-challenge evidence, and live 3D web board | Docker · isolated container per worker |
| **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** | Reviewable, source-traceable local wiki built from raw documents | Host / optional sandbox |

```bash
saturn mode create my-mode
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn --mode wiki-build@1
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-mode-bundle-lifecycle-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-mode-bundle-lifecycle-light.svg">
  <img alt="Mode Bundle v1 Lifecycle & Hot-Swap" src="docs/assets/saturn-mode-bundle-lifecycle-light.svg" width="100%">
</picture>

> Want to package your own security or engineering framework? See the **[Mode Bundle v1 Guide](https://saturn-universe.github.io/Saturn-docs/en/developer/mode-development)** or **[Build a Mode with AI](https://saturn-universe.github.io/Saturn-docs/en/developer/ai-mode-development)**.

## Remote Team Collaboration

Run `saturn serve` on a host workspace and invite teammates with single-use role codes — model configs and credentials never leave the Host:

```bash
# Host: start gateway & mint a single-use invite
saturn serve
saturn access invite --name alice --role collaborator

# Teammate: attach remotely (TUI, live steering, and authorized board actions)
saturn --remote team-box
```

| Role | Scope |
| --- | --- |
| **`observer`** | Read-only access to authorized sessions, subagent state, cursor streams, and approval outcomes |
| **`collaborator`** | Create sessions, dispatch runs, message subagents, `/btw`, live `/steer`, and board `planner_hint` |
| **`lead`** | Full run control: remote tool approvals, `/respond` to `ask_operator`, stop workers, cancel/resume runs |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-cli-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-cli-architecture-light.svg">
  <img alt="CLI & Remote Collaboration Gateway Architecture" src="docs/assets/saturn-cli-architecture-light.svg" width="100%">
</picture>

## Zero-Secret Sandboxes

Designed for untrusted code execution and security testing, Saturn enforces a hard boundary between **execution** and **host secrets**:

- **Hard Isolation Backends**: Docker, gVisor, or Sysbox with `per_run_and_worker` containers; `fail_closed` blocks execution rather than silently falling back to the host.
- **`strict_proxy` Egress Airlock**: Containers run with `--network=none` to block direct egress, routing allowlisted domains through a host-side proxy that injects credentials without ever exposing real tokens inside the container.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-sandbox-network-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-sandbox-network-light.svg">
  <img alt="Sandbox Execution & strict_proxy Network Isolation" src="docs/assets/saturn-sandbox-network-light.svg" width="100%">
</picture>

## Runtime Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn Runtime Architecture" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

<details>
<summary>Expand: Event-Sourcing Runtime Principles &amp; Single-Run Execution Flowchart (GB/T 1526)</summary>

<br>

**Event Sourcing & Cursor Streaming** (append-only SQLite EventLog, CAS checkpoints for crash recovery, and pure-function projections):

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-runtime-principles-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-runtime-principles-light.svg">
  <img alt="Saturn Event-Sourcing Runtime Principles" src="docs/assets/saturn-runtime-principles-light.svg" width="100%">
</picture>

**Single-Run Execution Flowchart** (admission freeze, model turn loop, tool/sandbox subprocess, Completion Guard feedback, and budget/abort exits):

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-execution-flow-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-execution-flow-light.svg">
  <img alt="Saturn Single-Run Execution Flowchart" src="docs/assets/saturn-execution-flow-light.svg" width="100%">
</picture>

</details>

## Documentation

Full bilingual guides live on **[Saturn Docs](https://saturn-universe.github.io/Saturn-docs/en/)**:

| Topic | Links |
| --- | --- |
| **TUI Workbench & Commands** | [TUI & Workflow Guide](https://saturn-universe.github.io/Saturn-docs/en/guide/tui-and-workflow) · `/provider` `/mode` `/steer` `/team` `/resume` `/respond` |
| **Full `config.toml` Reference** | [Configuration Reference](https://saturn-universe.github.io/Saturn-docs/en/reference/configuration) · [Starter Template](config.example.toml) |
| **Architecture & Principles** | [Architecture Overview](https://saturn-universe.github.io/Saturn-docs/en/guide/architecture) · [Modes & Sandboxes](https://saturn-universe.github.io/Saturn-docs/en/guide/modes-and-sandboxes) |
| **Remote Team Collaboration** | [Remote Collaboration Guide](https://saturn-universe.github.io/Saturn-docs/en/guide/remote-collaboration) · [In-Repo Guide (zh-CN)](docs/remote-access.md) |
| **Custom Mode Development** | [Mode Development Guide](https://saturn-universe.github.io/Saturn-docs/en/developer/mode-development) · [Build a Mode with AI](https://saturn-universe.github.io/Saturn-docs/en/developer/ai-mode-development) · [In-Repo Spec](docs/mode-development.md) |

> [!IMPORTANT]
> **Responsible Use**: Use Saturn and external Modes only in compliance with applicable laws and with explicit authorization for any target system. Unauthorized scanning, exploitation, or data access is strictly prohibited. Report vulnerabilities via [SECURITY.md](SECURITY.md) and see [CONTRIBUTING.md](CONTRIBUTING.md) to contribute.

## License

- **Core Runtime & Built-in Plugins**: `AGPL-3.0-only` (see [LICENSE](LICENSE))
- **Plugin SDK (`@saturn-universe/plugin-sdk`)**: `Apache-2.0` (see [packages/plugin-sdk/LICENSE](packages/plugin-sdk/LICENSE)) — write and distribute independent plugins and custom Modes freely
- **Attribution & Commercial Use**: Redistributions must preserve [NOTICE](NOTICE); for closed-source embedding, OEM, or commercial SaaS exemptions, see [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)
