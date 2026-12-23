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
  Saturn is a local multi-agent runtime for security and engineering teams. Agents share a workspace and can run tools in isolated containers. Switch Modes to change the tools and workflows available to the team.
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

Run these commands in your project directory with [Node.js 26 or later](https://nodejs.org/). Docker is optional.

```bash
npm install -g @saturn-universe/cli
saturn
```

Follow the prompts or type `/provider` to connect a model. Then try this first task.

> How do I run this project? Check the startup scripts and sample configuration, then give me the shortest set of steps. Leave the files unchanged.

Save local provider changes in `/provider` or Web settings to apply them to new runs. Active runs and workers they start later keep their original configuration. Workspace settings take precedence over user providers with the same ID.

For Zhipu or Z.AI, search for `GLM` in `/provider` and choose your region and billing plan. Run `saturn provider add zhipu-coding` for a mainland China Coding Plan. See [GLM setup](docs/glm.md) for all four routes. On official single-key Zhipu and Z.AI Coding Plan or OpenCode Go endpoints, `/model` shows the current plan’s remaining quota and `/model --info` shows details. Pay-as-you-go routes have no plan quota display.

When you enter a model ID, `saturn provider add` can fill in missing details from built-in metadata and the public models.dev catalog. Use `--offline` or `--no-probe` for local data only, or `--no-probe --online` to fetch only the catalog. Check limits and sources with `saturn provider list --json`. Running `saturn provider test provider/model` sends a real request. The text test retries at most once if reasoning exhausts the output budget. See [reasoning effort and budgets](docs/reasoning.md) and [model pools](docs/model-pools.md) for advanced setup.

For browser-only use, run `npm install -g @saturn-universe/web@dev`, then `saturn-web --open` in your project. It starts or reuses the workspace Host. CLI and Web install independently. Web has its own version number. With both packages from the same release in the same global npm prefix, you can also run `saturn init --start-host` followed by `saturn web --open`. See the [Web gateway guide](docs/web-gateway.md) for team setup and reverse proxy examples.

### Other installation options

<details>
<summary><strong>Build from source</strong> · Git and pnpm 12.18.0</summary>

```bash
git clone https://github.com/Saturn-Universe/Saturn.git
cd Saturn
pnpm install --frozen-lockfile
pnpm build
pnpm link:cli
saturn --version
```

`pnpm link:cli` points `saturn` at the build in this checkout. Keep the directory in place and run `pnpm build` again after pulling changes. If your shell cannot find `saturn`, add the directory printed by the link command to your `PATH`.

</details>

<details>
<summary><strong>Install the CLI and sandbox image</strong> · macOS, Linux, Windows</summary>

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex
```

The installer sets up the CLI and pulls the sandbox image when Docker is available.

</details>

<details>
<summary><strong>Try the development preview</strong> · npm dev channel</summary>

```bash
npm install -g @saturn-universe/cli@dev
```

Run `npm install -g @saturn-universe/cli@latest` to switch back to the default channel.

</details>

## Working with multiple agents

If a project runs locally but fails in CI, ask a team of agents to investigate in parallel.

```text
/team Compare the local and CI test setups. Cite the files behind each difference.
```

- **Check progress.** Type `/team` to see what each agent is working on.
- **Steer the task.** Type “Check the Windows setup steps too” and press Enter while the task is running.
- **Come back later.** Type `/exit` to leave the terminal. By default, work continues in the background. Start `saturn` in the project directory and use `/resume` to reopen the session.

## Modes & Hot-Swap

Start with the built-in `default@1` for coding. Install a Mode from Git when you need a different set of tools or a dedicated workflow.

| Mode | Purpose | Isolation |
| --- | --- | --- |
| **`default@1`** (built-in) | Everyday coding, multimodal analysis, and multi-agent teams | Runs directly on Host |
| **[Arena Mode](https://github.com/Saturn-Universe/arena-mode)** (`arena@1`) | Universal competition & offensive orchestration, pluggable disposable adapters, and live web board | Docker · isolated container per worker |
| **[Knowledge Wiki](https://github.com/Saturn-Universe/knowledge-wiki)** | Reviewable, source-traceable local wiki built from raw documents | Host / optional sandbox |

For example, install Knowledge Wiki and start a session to build a wiki from project documents.

```bash
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn --mode wiki-build@1
```

Once the wiki is ready, type `/mode`, press Enter and select `wiki-query@1` to ask questions in the same session. You can also type `/mode wiki-query@1` directly.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-mode-bundle-lifecycle-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-mode-bundle-lifecycle-light.svg">
  <img alt="Mode Bundle v1 Lifecycle & Hot-Swap" src="docs/assets/saturn-mode-bundle-lifecycle-light.svg" width="100%">
</picture>

To build your own Mode, run `saturn mode create my-mode` and follow the [Mode development guide](https://saturn-universe.github.io/Saturn-docs/en/developer/mode-development).

## Remote Team Collaboration

Teammates share one workspace to follow progress, assign tasks and review actions. Model settings and credentials stay on the Host.

| Role | Actions within the assigned scope |
| --- | --- |
| `observer` | View sessions, agent progress and approval results |
| `collaborator` | Create sessions, assign tasks and steer agents |
| `lead` | Approve tools, answer operator requests, cancel or resume runs |

<details>
<summary><strong>Try collaboration locally</strong> · Start a gateway, invite a teammate and sign in</summary>

Run `saturn serve` in the project directory and leave it running. Open another terminal in the same directory and create a single-use invitation.

```bash
saturn access invite --name alice --role collaborator
```

Sign in as the invited member on the same machine. Enter the code when prompted, then use the alias `team-box` to connect.

```bash
saturn access login --remote http://127.0.0.1:4096 --as team-box
saturn --remote team-box
```

The gateway listens on loopback by default. For connections from other devices, see the [remote collaboration guide](https://saturn-universe.github.io/Saturn-docs/en/guide/remote-collaboration).

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-cli-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-cli-architecture-light.svg">
  <img alt="CLI & Remote Collaboration Gateway Architecture" src="docs/assets/saturn-cli-architecture-light.svg" width="100%">
</picture>

## Zero-Secret Sandboxes

A Mode can run tools in Docker with gVisor or Sysbox. Model credentials stay on the Host. For offline file tasks on Windows or Linux, try the [native sandbox and output export preview](docs/native-sandbox.md) from source.

- **Worker isolation.** With `per_run_and_worker`, each worker gets its own container. The default `fail_closed` policy stops execution if the sandbox is unavailable.
- **Network access.** With `strict_proxy`, the container has no direct internet access. The Host proxy checks the allowlist and adds credentials to approved requests.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-sandbox-network-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-sandbox-network-light.svg">
  <img alt="Sandbox Execution & strict_proxy Network Isolation" src="docs/assets/saturn-sandbox-network-light.svg" width="100%">
</picture>

## Runtime Architecture

Saturn uses [Cordis](https://github.com/cordiverse/cordis) to load Mode plugins. The Host records each run in SQLite so you can close the terminal and return to the session later.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn Runtime Architecture" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

<details>
<summary>Event sourcing and the lifecycle of a run</summary>

<br>

**Event sourcing and progress updates**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-runtime-principles-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-runtime-principles-light.svg">
  <img alt="Saturn Event-Sourcing Runtime Principles" src="docs/assets/saturn-runtime-principles-light.svg" width="100%">
</picture>

**How a run executes**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-execution-flow-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-execution-flow-light.svg">
  <img alt="Saturn Single-Run Execution Flowchart" src="docs/assets/saturn-execution-flow-light.svg" width="100%">
</picture>

</details>

## Documentation

| Topic | Links |
| --- | --- |
| **Terminal and scripting** | [TUI workflows](https://saturn-universe.github.io/Saturn-docs/en/guide/tui-and-workflow) · [CLI reference](https://saturn-universe.github.io/Saturn-docs/en/reference/cli-and-slash) · [Terminal themes](https://saturn-universe.github.io/Saturn-docs/en/guide/themes) |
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
