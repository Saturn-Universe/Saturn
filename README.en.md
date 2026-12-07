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

## Quickstart

Requires **Node.js >= 26**. Install globally and start in any project directory:

```bash
npm install -g @saturn-universe/cli
saturn
```

Type `/provider` on first launch for the interactive provider wizard (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, OpenCode Go / Zen, or custom endpoints). Saturn starts in `default@1` on your host — **no Docker required**.

<details>
<summary>Other installation options (sandbox image installer / build from source)</summary>

**Install CLI + sandbox image** (start Docker first):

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

In CI or a managed container, inject `SATURN_PROVIDER_BASE_URL`, `SATURN_PROVIDER_PROTOCOL`, `SATURN_PROVIDER_MODEL`, and `SATURN_PROVIDER_API_KEY`, then run `saturn exec --text "task" --json`. To use a key injected under another name, set `SATURN_PROVIDER_CREDENTIAL_REF` to `env:VARIABLE_NAME`. `exec` streams progress and stops the Host it started when the Run ends.

## What's new in v0.1.3

- In Modes with asynchronous subteams, a parent Worker can delegate to children, keep working on its task, and incorporate their reports as they arrive.
- Model requests reuse stable tool definitions and conversation history. Supported Anthropic and OpenAI Chat endpoints receive their respective prompt-cache options.
- New workspaces store runtime data under `$SATURN_HOME/workspaces/`. Existing databases retain their locations, and completed runs can be archived in the background.

Back up runtime data before upgrading an existing workspace. Use that backup if you downgrade, since older Hosts cannot read archived databases. See the [full changelog](https://saturn-universe.github.io/Saturn-docs/en/changelog#v0-1-3).

## Highlights

| Pillar | Capabilities |
| --- | --- |
| **Everything is a Mode** | Bundle prompts, domain tools, sandbox policies, per-worker model routes & budgets, Completion Guards, and live Web Boards into **Mode Bundle v1** modules that hot-swap cleanly inside isolated Cordis scopes. |
| **Multi-Agent & Steerable** | Parallel subagent teams, multimodal vision (`view_image` and MCP images), snapshot `/resume`, live `/steer`, and `/btw` side questions. Interactive Runs with `default` permissions can use `ask_operator` to request a response and resume after a restart. |
| **Role-Based Remote Teams** | Expose a workspace gateway via `saturn serve` with `observer` / `collaborator` / `lead` RBAC, session & subagent allowlists, Run-scoped board actions (`board.action`), and two-account OS isolation. |
| **Zero-Secret Sandboxes** | Docker / gVisor / Sysbox with `per_run_and_worker` isolation and optional single-GPU passthrough; `strict_proxy` enforces domain allowlists while keeping API keys strictly on the Host (`fail_closed` by default). |

## Modes & Hot-Swap

`default@1` handles everyday development out of the box. Domain workflows ship as standalone **Mode Bundle v1** repositories installable in one command:

| Mode | Purpose | Isolation |
| --- | --- | --- |
| **`default@1`** (built-in) | Everyday coding, multimodal analysis, and multi-agent teams | Runs directly on Host |
| **[CTF Mode](https://github.com/Saturn-Universe/ctf-mode)** (`ctf@1`) | Automated CTF solving, per-challenge evidence, and live 3D web board | Docker · isolated container per worker |
| **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** | Reviewable, source-traceable local wiki built from raw documents | Host / optional sandbox |

```bash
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
