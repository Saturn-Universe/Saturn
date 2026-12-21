# Mode Development Guide

This guide explains how to design, configure, extend, and test custom **Modes** in Saturn using `ModeDefinition` TOML configuration, the host-controlled Sandbox Execution Layer, Agent Skills, and `@saturn-universe/plugin-sdk` v1 (`Apache-2.0`).

---

## 1. Mode Lifecycle

One Runtime Host owns the workspace, SQLite journal, and artifact store. It opens them once for all sessions. The startup Mode is the default for sessions without a selection.

1. The Host starts with the built-in `default@1` Mode, scans `$SATURN_HOME/modes/*/mode.toml` (default `~/.saturn/modes/*/mode.toml`), then applies `[modes."<ref>"]` overrides from `config.toml`. The scan sorts directories by name and uses the last definition when packages share a ref. Config overrides preserve fields they omit.
2. The Host and CLI use the same selector. A versioned reference selects that exact mode. A short name such as `code-audit` selects the highest matching version. Two digit-only versions compare numerically. Other pairs compare using locale order. The legacy name `m4-c` selects `default@1`.
3. In an open session, use `/mode <name|name@version>` or send `session.mode.select` with `sessionId` and `modeRef`. The Host returns `SESSION_BUSY` while a Run is created, running, paused, or cancelling. Every accepted Run freezes its Mode and contributions for its lifetime. An explicit Mode on `run.submit` must match the session's selection or default.
4. The Host mounts each in-use Mode in an isolated Cordis scope. When the last session leaves a scope, the Host disposes its plugins, hooks, and tools before activating the next scope. Other sessions can continue using their scopes. The Host appends `session.mode.selected` after activation succeeds. Failed activation restores the previous scope and selection. `session.query` reports the persisted Mode after recovery. `host.status` reports the startup default.
5. When building a model request, Saturn represents calls from older Modes to tools absent from the current tool list as historical text. It includes the tool name, up to 512 UTF-8 bytes of arguments, and up to 1,024 UTF-8 bytes of result text. It removes those calls and results from the request's tool blocks and rebuilds the provider replay prefix without their private state. The journal retains the original messages. Active Turn calls and persisted replay prefixes keep their original semantics.

A `ModeDefinition` controls these layers:

- **`prompts`**: Base instructions, `core` / `execution_policy` overrides, and role-scoped sections (`main`, `planner`, `worker`).
- **`tools`**: Built-in tool toggles, allowlists/denylists, and default permission mode (`strict` | `default` | `full`).
- **`plugins`**: In-process Host extensions via `@saturn-universe/plugin-sdk` v1 (`saturn-registrar` or Cordis) with explicit tool grants.
- **`sandbox`**: Execution backend (`host` | `native` | `auto` | `docker` | `gvisor` | `sysbox`), container lifecycle scope, image, mounts, network, resources, and fail-closed fallback policy.
- **`team`**: Default team preset, worker concurrency, delegation depth, and soft checkpoints.
- **`skills`**: Domain methodology via native Agent Skills auto-discovery, explicit `[skills."name@1"]` entries, or plugin-managed skill stores.

---

## 2. `ModeDefinition` & TOML Schema Reference

### Mode Bundle v1

A bundle can declare one or more Mode refs in a single `mode.toml`. Put the prompts, plugins, and Skills the bundle uses alongside that manifest.

```text
code-audit/
  mode.toml
  prompts/
    instructions.md
    core.md
    worker.md
  plugin/
    index.mjs
  skills/
    review/
      SKILL.md
```

```toml
[bundle]
schema_version = 1
name = "code-audit"
version = "1.0.0"
min_saturn_version = "0.1.2-dev.14"
license = "AGPL-3.0-only"
homepage = "https://example.com/code-audit"
description = "Static review and reporting"

[modes."code-audit@1".prompts]
instructions_file = "prompts/instructions.md"

[modes."code-audit@1".prompts.core]
mode = "append"
text_file = "prompts/core.md"

[[modes."code-audit@1".prompts.roles.worker]]
id = "review-worker"
text_file = "prompts/worker.md"
```

`[bundle]` and all its fields are optional. `schema_version` accepts `1`, `name` uses 1–64 lowercase ASCII letters, digits, dots, underscores, or hyphens and starts with a letter or digit. `version` and `min_saturn_version` use SemVer, including prereleases. Saturn reports a configuration error if it is older than the required version. `license`, `homepage`, and `description` are strings. Existing manifests with inline prompts and the legacy top-level `version = 1` remain supported.

Set `diff_sidebar = true` or `false` in the Mode table to show or hide Git changes in the local TUI sidebar. The default is on for `default` and `coding`, off for other Modes. The CLI environment variable `SATURN_DIFF_SIDEBAR=1` or `0` takes precedence. This setting leaves timeline edit summaries and explicit `/diff` review available.

`instructions_file` replaces `instructions`. `text_file` replaces `text` in `prompts.core`, `prompts.execution_policy`, and the `main`, `planner`, and `worker` prompt arrays. Choose one field in each section. Paths are relative to `mode.toml` and must point to regular `.md` files inside the bundle. Each file can contain up to 16 KiB of valid UTF-8 without NUL bytes. Use inline `instructions` and `text` for local `config.toml` overrides.

### Mode fields

Custom Modes are declared under `[modes."<name>@<version>"]` (validated by `modeDefinitionSchema` in `apps/runtime-host/src/context-extensions.ts`):

```toml
[modes."code-audit@1"]
display_name = "Code Audit Mode"
description = "Read-focused static audit with isolated Docker verification"

[modes."code-audit@1".prompts]
instructions = """
Focus on authentication, authorization, input validation, and secret handling.
Cite exact file paths and line ranges for every finding.
"""

# Optional: append to or replace core / execution_policy system sections
[modes."code-audit@1".prompts.core]
mode = "append"
text = "Prefer minimal reproducible verification scripts over broad edits."

# Optional: role-specific prompt sections (main | planner | worker)
[[modes."code-audit@1".prompts.roles.main]]
id = "audit-main-discipline"
priority = 30
required = true
mode = "append"
text = "Delegate independent modules to workers only when tasks do not overlap."

[[modes."code-audit@1".prompts.roles.worker]]
id = "audit-worker-discipline"
priority = 30
required = true
mode = "append"
text = "Report verified evidence and file/line references only."

[modes."code-audit@1".tools]
workspace_tools = true
process_manager = true
builtin_agent_tools = true
permission_mode = "default"       # "strict" | "default" | "full"
# edit_strategy = "patch"           # "file" (default) | "patch"
# allowed_tools = ["read_file", "glob", "grep", "todo_write"]
# denied_tools = ["write_file", "edit_file", "apply_patch"]

[modes."code-audit@1".tools.roles.main]
denied_tools = ["write_file", "shell", "audit_record_finding"]

[modes."code-audit@1".tools.roles.worker]
# allowed_tools = ["read_file", "audit_record_finding"]

[modes."code-audit@1".reasoning]
main_effort = "low"
worker_effort = "medium"

# Bind the Plugin inside this Mode. The Plugin is loaded only when this Mode is active.
[modes."code-audit@1".plugins.audit_helper]
enabled = true
entry = "./plugin/index.mjs"
allowed_tools = ["audit_record_finding", "audit_list_findings"]
read_only_tools = ["audit_list_findings"]
auto_approve_tools = ["audit_record_finding"]

[modes."code-audit@1".plugins.audit_helper.config]
strict_evidence = true

[modes."code-audit@1".sandbox]
backend = "docker"                # "host" | "native" | "auto" | "docker" | "gvisor" | "sysbox"
scope = "per_run_and_worker"      # "none" | "per_run_and_worker"
image = "saturn-sandbox:latest"   # Local tag; set this to the image actually installed
network = "none"                  # "none" | "internal" | "proxy" | "strict_proxy" | "bridge"
# network_name = "my-internal-net"
# proxy_url = "http://127.0.0.1:8888"
# cap_add = ["SYS_PTRACE"]
tmpfs_size_mb = 512
fallback_policy = "fail_closed"   # "fail_closed" | "allow_host_fallback"

[[modes."code-audit@1".sandbox.readonly_mounts]]
host_path = "/opt/shared-rules"
container_path = "/readonly/rules" # container_path MUST start with /readonly/

[modes."code-audit@1".sandbox.resources]
# gpu_device = 0                  # Optional single NVIDIA device for the main Docker container
cpus = 2
memory_mb = 2048
pids_limit = 256
disk_soft_limit_mb = 2048

[modes."code-audit@1".sandbox.retention]
mode = "ttl"                      # "always" | "on_success" | "ttl"
ttl_hours = 24
```

### Worker directories on the Host backend

Use `backend = "host"` with `scope = "per_run_and_worker"` to give Workers separate working directories without a container daemon. The main agent continues working in the project directory. A Worker with `workSubpath` uses the matching Session assets directory when present, then the matching project directory. A Helper with no assignment inherits its parent Worker's directory. Saturn's file tools and command working directories follow that assignment. Shell commands execute with the Host account's OS permissions.

Team concurrency limits active Workers. `max_parallel_tools` applies to each agent's turn. Workers assigned disjoint directories can run foreground shell commands concurrently. Equal or nested assignments share a write queue. The lock lasts until the command exits or returns a process handle, so wait for that process to finish before scheduling conflicting work. Host directories do not isolate processes or prevent writes to other paths.

### Container proxies and CA mounts

For offline work, see the [native sandbox preview and output lifecycle](native-sandbox.md). To archive only a container's designated output directories, set `outputs = ["reports", "exports"]` under the Mode's sandbox table. Omitting this key enables automatic change collection for writable containers using `ttl` or `on_success`. Explicit directories must cover everything the user needs after cleanup.

Use `network = "proxy"` for ordinary proxy configuration. The sandbox keeps its configured Docker network, which defaults to `bridge`. Saturn sets both cases of the HTTP and HTTPS proxy variables from `proxy_url`. To reach a proxy on a Linux Docker host, opt in to Docker's host gateway mapping.

```toml
[modes."code-audit@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
network = "proxy"
proxy_url = "http://host.docker.internal:8888"

[modes."code-audit@1".sandbox.extra_hosts]
"host.docker.internal" = "host-gateway"
```

Trusted Mode plugins can register a resolver during setup. The same resolved configuration is used for the Run's main and worker sandboxes. Use `scope: 'run'` to allocate a different proxy port for each Run, or `scope: 'session'` to reuse the contribution within a Session. Run contributions take precedence over Session contributions, which take precedence over static Mode values. The plugin owns the lifetime of files and proxy processes it supplies. Mount destinations must be under `/readonly/`.

```ts
api.registerSandboxConfigProvider?.({
  id: 'service-proxy',
  scope: 'run',
  async resolve({ runId, signal }) {
    const { port, certificatePath } = await proxyForRun(runId, signal);
    const certificate = '/readonly/internal-ca.pem';
    return {
      proxyUrl: `http://host.docker.internal:${port}`,
      readonlyMounts: [{ hostPath: certificatePath, containerPath: certificate }],
      env: {
        SSL_CERT_FILE: certificate,
        NODE_EXTRA_CA_CERTS: certificate,
        REQUESTS_CA_BUNDLE: certificate,
        NO_PROXY: 'localhost,127.0.0.1',
      },
    };
  },
});
```

Use `network = "strict_proxy"` when workload containers must have restricted egress. Docker Engine 28 or later must support internal bridge networks with isolated gateway mode. Each workload starts on its own internal bridge without a host gateway or default route. A Saturn-managed proxy is the only container on that bridge that also joins the outbound bridge. The proxy permits HTTP and HTTPS CONNECT requests to the configured exact destination hosts and ports. If the proxy exits, direct access remains blocked. The Host removes both containers and the isolated bridge when the workload ends.

```toml
[modes."code-audit@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
network = "strict_proxy"

[modes."code-audit@1".sandbox.strict_proxy]
allowed_destinations = ["packages.example.com:443", "status.example.com:80"]
# image = "saturn-sandbox:latest"
```

The proxy image must be installed locally and provide Python 3.11 or later. In strict mode, the Host owns proxy variables and network attachment. CA mounts and other application environment variables remain configurable.

### Run-scoped read-only datasets

Use `registerRunResource` during trusted plugin setup to mount an existing dataset in selected containers. This requires a container backend with `scope = "per_run_and_worker"` and no Host fallback. Keep the source outside the project and its parent directories. Use a dedicated directory without secrets and keep its contents stable for the Run.

The example assumes your plugin has a trusted lookup called `approvedDataset`. It returns an absolute directory for a Run with approval and `undefined` otherwise. Recheck approval after a Host restart. Never derive the source path or approval from model output.

```ts
if (!api.registerRunResource) throw new Error('This Mode requires Run dataset support');
api.registerRunResource({
  id: 'samples',
  kind: 'readonly-dataset',
  containerPath: '/readonly/samples',
  authorize(consumer) {
    return approvedDataset(consumer.runId) !== undefined &&
      (consumer.role === 'main' || consumer.sandboxProfile === 'readonly');
  },
  resolve({ runId }) {
    const directory = approvedDataset(runId);
    if (!directory) throw new Error('Dataset approval expired');
    return directory;
  },
});
```

Only an explicit `true` grants a mount. Use `agentSessionId` to restrict access to individual Workers. Returning `false` lets the member start without the dataset. Throw if the member must stop instead. A provider has a ten-second budget for authorization and resolution. Honor the supplied `signal`.

Saturn shares one successful resolution per Run, including late joiners. It checks directory identity before mounting and when preparing container commands, and repeats authorization for replacement containers. A failed check reports `RUN_RESOURCE_UNAVAILABLE`. The Host checks at agent and container boundaries. It cannot detect edits inside the directory or revoke access from processes already running. Run teardown drops the grant and leaves the original files intact. A new Host resolves the directory again.

### Approved private service connections

A Docker Mode using `strict_proxy` can register one `approved-connection` provider. The Host creates a private internal Docker network for each Run on the first grant. The provider attaches a pre-approved service endpoint to this network. Each authorized member has a separate workspace and a separate strict proxy. Its proxy uses the private service network as its only upstream and retains the Mode's exact destination allowlist. Denied consumers and readonly Workers receive no network access. Modes without this provider retain their previous networking policy.

Use `authorize(consumer)` to check the Run and member grant. Implement `open`, `check` and `release` on the trusted Host side. Each receives `runId`, optional `sessionId`, `networkName` and an abort signal. Use a dedicated endpoint with no public route. Keep credentials in the provider. The Host does not install or configure a VPN. A managed gateway can expose an approved test service to the private network. The provider must verify actual service readiness in `check`, honor cancellation and clean up partial setup in `release`. Make both setup and cleanup idempotent across crashes.

Saturn records resource provider identities with the Run. When a required resource is unavailable the Run reports `RUN_RESOURCE_UNAVAILABLE` through its existing blocker field. Restore the provider or service and resume. The Host revalidates before continuing. Resource paths, connection objects and credentials are excluded from the blocker. For a Docker integration test using a local HTTP fixture, set `SATURN_TEST_DOCKER_NETWORK=1` and run `pnpm test tests/sandbox-network.test.ts`.

### Role tool access and reasoning

The Mode-wide and role-specific allowlists are intersected. An omitted allowlist places no further restriction, while an empty allowlist permits zero tools. Either denylist can remove a tool. Plugin tools still require their existing Mode grants and invocation policies. At admission, Saturn pins each agent's available tools. A worker dispatched with `modeRef` uses the target Mode's worker filter.

Use `main_effort` and `worker_effort` to set the default reasoning effort per role. Supported values are `off`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. An explicitly submitted effort takes precedence over the Mode role default, then Saturn uses the existing global Run and Profile defaults. `off` and `none` disable reasoning. Unsupported efforts follow the model's existing capability handling. A worker with a different `modeRef` uses the target Mode's worker default.

### Runtime tuning

```toml
[modes."code-audit@1".limits]
model_timeout_ms = 120000
stream_idle_timeout_ms = 30000
request_total_timeout_ms = 180000
shell_timeout_ms = 60000
max_parallel_tools = 4

[modes."code-audit@1".retry]
model_max_attempts_per_call = 7
tool_max_attempts_per_call = 3
tool_outcome_policy = "agent_first"
base_delay_ms = 2000
max_delay_ms = 5000

[modes."code-audit@1".compaction]
enabled = true
threshold_ratio = 0.78
max_headroom_tokens = 16000
headroom_ratio = 0.12
min_recent_steps = 4
tail_window_ratio = 0.16
preflight_window_ratio = 0.80
max_halvings = 4
min_prefix_chars = 256
summary_timeout_ms = 30000
```

- The limits apply to individual model calls, stream idle time, total model request time, shell invocation time, and in-flight tool concurrency. Set positive integers within the Host hard limits. Each value resolves from the explicit Run setting, the Mode's `limits`, `[run_defaults]`, then the runtime default. Existing `model_idle_timeout_ms` and `model_total_timeout_ms` keys in `[run_defaults]` remain supported.
- Retry settings merge per field from the explicit Run setting, the Mode's `retry`, then the Host defaults. Set positive integers and keep `base_delay_ms` at or below `max_delay_ms`. The tool attempt count includes the first invocation. Tool retries require a retryable error and a known absence of side effects. A user's explicit confirmation that an operation took no effect can authorize an extra attempt within the Run budget.
- Transient model failures use `transport_base_delay_ms` and `transport_max_delay_ms`, which default to 2,000 and 30,000 milliseconds. In `agent_first`, `Retry-After` can extend the backoff. The Run or Turn deadline still caps the time available for recovery.
- The default `tool_outcome_policy` is `"agent_first"`. An inconclusive tool error, including a lost response from an external MCP server, returns to the model with its unknown effect and available evidence. The model can inspect state or take another path. Set `"manual_review"` to pause for reconciliation when a tool's effect cannot be determined. Both settings honor operations configured to require approval.
- Compaction settings control automatic compaction, context pressure, recent-history protection, summary preflight sizing, and the summary call timeout. Ratios are between zero and one. `threshold_ratio` and `preflight_window_ratio` must be greater than zero. The summary timeout is a positive integer in milliseconds and uses the runtime's existing clamp against the model timeout. Explicit Run settings override Mode fields. Unspecified fields use the runtime defaults. Manual compaction remains available when automatic compaction is disabled.
- These values are frozen in the Run and agent configurations. A cross-Mode worker applies explicit Run tuning to the target Mode's settings.

### Team orchestration

```toml
[modes."code-audit@1".team]
max_depth = 1
default_concurrency = 2
max_concurrency = 4
max_active_depth1 = 4
worker_soft_checkpoint_ms = 900000
default_preset = "audit-review"

[[team_presets.audit-review.members]]
id = "review"
parent = "main"
task = "Review this request: {{prompt}}"
```

- `max_depth` limits the depth of prebuilt and dynamically dispatched teams. The main agent is at depth zero.
- Set `max_depth = 2` and `async_workers = true` in the Mode's `team` table to let a Worker dispatch child Workers and continue its current turn. The Worker can call `team_wait` to release its execution slot while waiting for any or all selected children. Child updates reach the parent, which collects the results before reporting upstream.
- Set `default_concurrency`, `max_concurrency`, and `max_active_depth1` to positive integers. The default concurrency must be at most the configured ceiling. A dispatch concurrency takes precedence over the Mode default. Saturn falls back to four and clamps the result to the Mode ceiling and any sandbox worker ceiling. Asynchronous coordinators use worker slots only for workers. The depth-one limit controls admission of dynamic workers independently of the concurrent execution limit.
- `worker_soft_checkpoint_ms` is the elapsed interval after which a worker gets a reminder to checkpoint its progress. Use `0` to disable the reminder. Existing top-level `worker_soft_checkpoint_ms` settings remain supported. The nested field takes precedence.
- A Run with an explicit `config.team` or `teamPreset` uses that selection. Otherwise, `default_preset` selects a named entry in `team_presets` and expands `{{prompt}}` with the submitted text. An unknown Mode default is reported when a submission needs it.

Team members can set `modeRef` to a short name such as `beta` or a versioned reference such as `beta@1`. Use `mode_ref` in a TOML team preset. The Host validates explicit selectors at admission. A member that omits `modeRef` inherits its parent's Mode. A worker using a different Mode gets that Mode's prompts, tools, plugins, and budgets within the Run's limits. Saturn retains the worker's Cordis scope while the worker is active and releases its reference when it finishes, fails, or is stopped, including on Run cancellation. Sessions and other workers using that scope keep their own references.

```toml
[modes."code-audit@1".worker]
provider_id = "local"
model_id = "small"
max_total_tokens = 12000
max_turns = 2
```

For a new Run, the built-in `spawn_team` tool accepts `{"members":[{"id":"docs","task":"Check the examples against the CLI help."}]}`. The caller becomes the parent. If `reason` is omitted, Saturn records the caller and worker count. The tool accepts long assignments without a fixed character limit on `task`. Model and Run budgets still apply. Check the frozen tool schema for older Runs. Mode policies and sandbox requirements may require additional fields.

Each `config.team` or `spawn_team` member can set `providerId`, `modelId`, and `limits` with `maxTotalTokens` and `maxTurns`. A TOML preset member uses the same field names as the `worker` table above. Member values override the worker's Mode field by field. With no route override, the worker uses the Run's configured Provider and model. A model-only selection stays with the effective Provider. A Provider-only selection uses the Run's model when available, otherwise the Provider's configured default or its only model. An unknown or ambiguous route returns an admission error.

Local clients can set `run.submit.input.workerProfile` to a configured profile name. Saturn validates the profile and its credential before starting the Run and freezes it alongside the main model. This selection replaces the Mode's default worker route for static and dynamically spawned members that specify neither `providerId` nor `modelId`. Members specifying either field follow the route rules above. Tool permissions and limits still apply. Remote and organization submissions cannot select a local worker profile.

Saturn freezes each worker's route, Provider binding, and limits at admission. It restores them and the worker's recorded usage when the Host restarts. Worker limits apply independently. Set an individual limit to `0` to remove that worker cap. Run-wide limits such as `max_total_tokens` and `max_turns` still apply across all members.

When async coordination uses a per-run-and-worker container sandbox, the coordinator snapshots the session’s assets directory. Each depth-one worker supplies its own `workSubpath`, which a depth-two worker can inherit.

New Runs with workspace tools use `read_file` for files and immediate directory listings, `glob` for paths, `grep` for text, `edit_file` for changes to existing files, `write_file` to create files, and `shell` to run commands. Set `edit_strategy = "patch"` under the Mode's `tools` table to expose `apply_patch` in place of `edit_file` and `write_file`. If the Mode has an `allowed_tools` list, include `apply_patch` there as well. Set role-specific `allowed_tools` to narrow the list further, such as `read_file`, `glob`, and `grep` for a read-only Worker.

For an existing Mode that still needs the previous tool schemas, set `tool_set_version = "9"` under `[run_defaults]` while updating its instructions and tool lists. Saved Runs already carry their frozen tool bindings.

### Important Invariants

- **Do not duplicate top-level & nested prompt/tool keys**: `instructions`, `allowed_tools`, and `denied_tools` can be specified either directly under `[modes."..."]` or under `[modes."...".prompts]` / `[modes."...".tools]`, not both simultaneously.
- **Plugin tool subset rule**: `read_only_tools` and `auto_approve_tools` must both be subsets of `allowed_tools`.
- **Mode ownership**: A Plugin entry, configuration, and tool grant live in the Mode binding. The Plugin is loaded when a session uses that Mode.
- **Trusted config required for plugins**. Use a Mode package under `$SATURN_HOME/modes/`, the user `config.toml`, or an explicit `--config FILE`. Package entries resolve relative to `mode.toml`. A missing entry that starts with `./modes/` also resolves relative to `$SATURN_HOME` for compatibility. Workspace `.saturn/config.toml` cannot enable or reconfigure executable plugins.
- **Read-only mount prefix**: Every `sandbox.readonly_mounts[].container_path` must normalize under `/readonly/`.

---

### Declarative Web workspace (v1)

Add an optional table to the Mode's `mode.toml` or to its configuration in Saturn. Use the exact installed Mode ref.

```toml
[modes."review@1".web]
version = 1
views = [
  { id = "summary", label = "Overview", component = "overview" },
  { id = "chat", label = "Discussion", component = "conversation" },
  { id = "log", label = "Activity", component = "activity" },
]
settings = { default_view = "summary", compact = false }
```

The Host validates 1–12 ordered entries. Each ID must be unique and match `^[a-z][a-z0-9_-]{0,47}$`. Use plain text labels of 1–64 characters. The browser supplies a conversation tab if omitted. Overview shows the current agent, latest Run and loaded message count. Activity shows up to 50 recent entries from the selected conversation's loaded history.

A Mode can opt into the competition workspace by declaring a `competitions` view. Its sidebar uses that Mode's label and the remaining resource entries in declaration order. Omit entries to leave them out. The competition workspace supplies its own conversation, orbit, outputs and settings tabs. Use the conversation layout above for general-purpose work.

```toml
[modes."events@1".web]
version = 1
views = [
  { id = "events", component = "competitions", label = "Events" },
  { id = "docs", component = "knowledge", label = "Library" },
  { id = "skills", component = "skills", label = "Skills" },
  { id = "services", component = "mcp", label = "Services" },
  { id = "queue", component = "queue", label = "Queue" },
  { id = "files", component = "files", label = "Files" },
  { id = "usage", component = "usage", label = "Usage" },
]
settings = { default_view = "events", wiki_library = "team-notes" }
```

For local Web access, `wiki_library` names a Knowledge Wiki library registered in `SATURN_HOME/knowledge/libraries.json`. The user setting takes precedence over the bundle. Omit it to follow the workspace selection, the Mode's Knowledge Wiki root or the local `.saturn-wiki`, in that order. The Web selection leaves the plugin's write destination unchanged.

Settings inherit through the Mode configuration layers. For example, a workspace can override only `compact` under `[modes."review@1".web.settings]`. The view settings dialog overrides those defaults for the current browser, identity, workspace and Mode. Reset restores the effective Mode defaults. These display preferences leave Run configuration unchanged.

Unknown fields invalidate the affected Web declaration. Unsupported components are skipped. Without a usable v1 declaration the standard conversation remains available. A missing opening view falls back to the Mode default or conversation. Older Modes need no changes.

The shell owns settings, identity, Mode switching, approvals and all actions. The declaration cannot supply executable code, HTML, remote content or new RPC methods. Organization users receive only permitted Modes. Terminal contributions remain independent.

## 3. `@saturn-universe/plugin-sdk` v1 API (`Apache-2.0`)

`packages/plugin-sdk/src/index.ts` defines the versioned plugin contract (`Apache-2.0` licensed, usable for proprietary or open-source plugins):

### Constants & Helpers

- `SATURN_PLUGIN_API_VERSION` = `1`
- `SATURN_PLUGIN_SDK_VERSION` = `'0.1.4'` (package dependency checks pass `{ includePrerelease: true }`; `devDependencies` is exempted)
- `SUPPORTED_CORDIS_VERSION` = `'4.1.0'`
- `defineSaturnPlugin(declaration)` — creates a `kind: 'saturn-registrar'` descriptor
- `defineCordisPlugin<Config, Context>(declaration)` — creates a `kind: 'cordis'` descriptor (must resolve the Host's `@deepseek-ai/cordis` `Context` instance)
- `validatePluginCompatibility(input)` — checks API, SDK, and Cordis compatibility

### Minimal registrar

A registrar exports its Plugin identity and a `setup(api)` function. Register tools with `api.registerTool(definition, { invoke })`. `source`, `version`, `supportsIdempotencyKey`, and `supportsReconcile` are optional and default to `{ kind: 'plugin', sourceId: api.pluginId }`, `'1.0.0'`, `false`, and `Boolean(handler.reconcile)`. Grant the tool by name in the active Mode’s Plugin table. For a complete, runnable read-only example, see [the notes Mode walkthrough](mode-quickstart.zh-CN.md).

```js
export default {
  id: 'audit_helper',
  version: '0.1.0',
  kind: 'saturn-registrar',
  apiVersion: 1,
  setup(api) {
    api.registerTool(
      {
        name: 'audit_ping',
        description: 'Report whether the audit helper plugin is active.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        effects: 'read',
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      {
        async invoke() {
          return {
            effect: 'none',
            outcome: { status: 'success', content: [{ type: 'text', text: 'Audit helper ready.' }] },
          };
        },
      },
    );
  },
};
```

### `SaturnPluginRegistrarV1` Surface

| Member                                                 | Purpose                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `pluginId`, `pluginVersion`, `workspaceRoot`, `logger` | Plugin identity, bound workspace root, and structured Pino logger                                        |
| `registerTool(definition, handler, options?)`          | Registers a tool (`source`/`version`/`supportsIdempotencyKey`/`supportsReconcile` optional); returns disposer |
| `registerModelProfile(profile)`                        | Contributes a `ProviderProfile`                                                                          |
| `registerContextProvider(provider, options?)`          | Injects prompt or background sections during context assembly                                            |
| `registerHook(hook, options?)`                         | Registers `RuntimeHooks` (e.g., `evaluateToolPermission` for monotonic permission tightening)            |
| `registerCompletionGuard(id, guard)`                   | Registers a Run completion guard (`allow` / `wait` / `continue`)                                         |
| `bindCoordinatorWake(runId?)`                          | Captures a Coordinator wake handle for waking a waiting Run from async plugin callbacks                  |
| `queryToolExecutions(query?)`                          | Reads a redacted page of settled tools in the Run of the current Host callback                           |
| `defineSandboxJob(definition)`                         | Binds an offline sandbox executable (`start`/`read`/`stop`/`publish` with durable receipts)              |
| `registerSandboxConfigProvider(provider)`              | Contributes per-session or per-run sandbox `proxyUrl`, `env`, `readonlyMounts`, and `extraHosts`         |
| `resolveSessionPaths(sessionId)`                       | Resolves workspace-contained session, asset, and plugin data directories                                 |
| `resolveWorkspaceAssignment(context)`                  | Returns the caller's role (`main` / `worker`) and optional assigned `workSubpath`                        |
| `syncWorkspaceSubpaths(context, subpaths)`             | Mirrors newly created Host workspace paths into an active sandboxed main container                       |
| `onWorkerLifecycle(listener)`                          | Subscribes to Worker sandbox lifecycle events (`started` / `completed`)                                  |
| `registerSecret(value)` / `redactValue(value)`         | Registers secrets with the Host redactor and sanitizes structured values before logging or export        |
| `reportStatus(status)`                                 | Reports non-sensitive plugin status fields (e.g., `boardUrl`) for `/board` and TUI sidebar display      |
| `createBoardActionGrant(runId)`                        | Issues a short-lived gateway grant for authorized board actions in the Run                               |
| `onDispose(cleanup)`                                   | Registers async cleanup invoked when the plugin deactivates or the Host shuts down                       |

Valid `SaturnPluginScopeV1` shapes:

- `{ kind: 'global' }`
- `{ kind: 'role', roles: ['main' | 'worker' | 'planner' | 'search'] }`
- `{ kind: 'agentSession', agentSessionId }`

---

### Context provider background placement

Import `BackgroundSection` from `@saturn-universe/plugin-sdk` when constructing a provider's `background` sections. Omit `placement` or set it to `'prefix'` for stable reference material that belongs before the conversation. Set `placement: 'suffix'` for small summaries or incremental updates.

With `appendContext` enabled, Saturn adds suffix sections after the current conversation input, including when the prefix is frozen for a continuation. Keep each section ID stable within the Run. Saturn skips delivery when the text matches the last version delivered for that ID in the current history epoch. Previously delivered versions stay in the conversation and are replayed with that history, so prefer small updates over repeated large snapshots.

`appendContext` applies to regular model requests using stable compact tool sets (`11` or `mcp-compact-v2-*`), across model protocols. Other tool sets and side-context requests use the existing prefix and frozen-context behavior.

### Tool permissions and execution records

`evaluateToolPermission(request, permission)` receives the validated tool `arguments` as a deep-frozen snapshot, along with the Host's `agentSessionId`, team `memberId` when assigned, and `role`. A single Agent has role `main` or `planner` according to its tool set and mode. Return `ask` or `deny` to tighten an existing permission.

Use `await api.queryToolExecutions?.({ agentSessionId, limit })` inside a registered tool handler, context provider, runtime hook, or worker lifecycle listener. The Host supplies the current Run scope and rejects requests for any other Run. Omit `agentSessionId` to include all Agent Sessions in the Run, or provide `toolCallId` to select one call. Pass `nextAfter` as `after` to continue in settlement order. The default page limit is 20 records and the maximum is 50.

Records include the caller, tool name, structured arguments, final outcome, and any retained artifact references. The Host redacts credentials and returns retained results, including large outputs. Invalid JSON inputs are represented as `{ kind: 'invalid' }`.

### Operator requests

`ask_operator` is available in interactive Runs with `permission_mode = "default"`. The tool pauses the caller's Turn and releases its Worker slot. Use `kind: 'text'` for clarification, `kind: 'choice'` with `{ id, label }` options for a selection, and `kind: 'external'` for an action the operator performs outside Saturn. Each request has a prompt and an expiry. The Host restores pending requests on restart and continues the same Turn after a response.

The local TUI and remote Leads can use `/respond <request-id> text <answer>`, `/respond <request-id> choice <option-id>`, `/respond <request-id> done`, or `/respond <request-id> cancel`. Remote clients can send `operator.respond` with `runId`, `requestId`, and a structured response. For external requests, send `{ kind: 'external_complete' }` after finishing the action.

### Completion guards

Call `api.registerCompletionGuard(id, check)` during plugin setup. Saturn evaluates the guard when the Run is about to complete normally. The callback receives the Run, Agent Session and Turn IDs and an abort signal. Return one of these decisions:

- `{ kind: 'allow' }` lets normal completion proceed.
- `{ kind: 'wait', reason }` waits for a change outside the Coordinator. `run.progress` reports `completionGuardReason` while the Run waits.
- `{ kind: 'continue', reason, input }` admits a follow-up Turn for the Coordinator. It counts toward the configured continuation limit. If that limit is exhausted, the Run fails with `COMPLETION_GUARD_LIMIT`.

Capture `api.bindCoordinatorWake()` during a callback for that Run. Call the returned handle when its external state changes. The handle wakes the existing Coordinator for that Run and returns `false` after the driver or plugin has stopped. A guard exception or timeout holds completion and reports a reason. The Run deadline and cancellation still apply.

### Share a reviewed document across Modes

Use `api.defineArtifactExchange({ accept })` during plugin setup. The Host supplies the producer identity and Run ID. A handoff is scoped to one recipient plugin in the same Saturn home, even when the producer and consumer use different workspaces. The receiver needs the ID and a matching versioned contract. Never put credentials in a handoff. This is a local trust boundary between cooperating plugins running as the same OS user.

```ts
const exchange = api.defineArtifactExchange?.({ accept: ['saturn.markdown@1'] });
if (!exchange) throw new Error('This plugin requires artifact exchange');

// In a producer's Run callback, after review and redaction.
const receipt = await exchange.publish({
  contract: 'saturn.markdown@1',
  mediaType: 'text/markdown',
  consumer: 'knowledge-wiki',
  bytes: Buffer.from(markdown, 'utf8'),
});
return { id: receipt.id };
```

A receiver calls `await exchange.read(id)` in its own Run callback. Saturn verifies the recipient, contract, size and SHA-256 before returning `{ ref, bytes }`. Use the digest as a durable import key and verify an existing import on retry. Keep the body out of tool arguments and results. Knowledge Wiki accepts the ID in `wiki_import_artifact` and stores one immutable raw document per digest. Its local path and digest receipts continue to work.

Each handoff contains up to 8 MiB. It expires at the UTC day boundary after seven full days. Subsequent exports reclaim expired handoffs under `$SATURN_HOME/exchange/v1`. The exchange is temporary storage. Keep authoritative documents in the producer or consumer workspace.

### Isolate a tool handler

Use `defineIsolatedTool` for trusted handlers that do CPU-heavy work or may crash. Setup remains inside the Host. Register the returned handler with `registerTool` to keep the same permissions, concurrency policy, journal and approval checks.

```ts
if (!api.defineIsolatedTool) throw new Error('This tool needs process isolation');
const handler = api.defineIsolatedTool({
  entry: new URL('./summarize.mjs', import.meta.url).href,
  timeoutMs: 15_000,
});
api.registerTool(definition, handler);
```

Export a default object implementing `IsolatedToolModule`. Each invocation starts a fresh Node process. The module receives JSON input and the Run, session, agent, execution key and working directory. The Host terminates the process on cancellation, timeout or disposal. Reserve stdout for protocol traffic. Each direction is limited to 1 MiB. Use an artifact reference for larger results. There are at most four concurrent processes per handler. `handler.health()` reports the active count, failures and last failure code. An idle handler has no process.

For writes, persist an operation receipt under `context.executionKey` before reporting success. Set `reconcile: true` and implement `reconcile(key, context, input)` to check the durable outcome in a fresh process. Return a completed decision with evidence only after verifying the write. Return `undefined` if its outcome remains unknown. The supervisor never replays a failed invocation. Process-local state disappears on exit.

An in-process handler shares the Host's event loop and memory. Isolated handlers have their own event loop and a minimal environment, but retain the user's OS and filesystem privileges. Use a sandbox job when a program needs container isolation. Install only trusted plugins in all three cases.

### Offline jobs and durable outputs

A trusted registrar plugin can bind an executable shipped in its image during setup.
Enable `tools.process_manager` and use a writable main sandbox with `network = "none"`
and target services disabled. Each launch gets a private working directory beneath
`/workspace`. The fixed program can read inputs from existing read-only mounts
under `/readonly/`. Write each declared output relative to the job's working directory.

```js
// Inside setup(api), then use these methods in the plugin's registered tool handlers.
const report = api.defineSandboxJob({
  id: 'dataset-report',
  program: '/opt/report/bin/summarize',
  args: ['/readonly/dataset'],
  timeoutMs: 30 * 60 * 1000,
  outputs: [{ path: 'summary.json', maxBytes: 1_048_576 }],
});
```

- Call `report.start(context)` to obtain a handle and process state. Replaying the same tool execution key recovers its reservation. Scope includes the workspace, Run, agent, plugin and fixed declaration.
- Use `report.read(context, handle, offsets)` for incremental stdout/stderr and `report.stop(context, handle)` for cancellation. An unknown supervisor status requires reconciliation before retrying.
- Once the process exits successfully, `await report.publish(context, handle)` returns the output directory, a manifest artifact reference, and a SHA-256 and byte count for each file. The Host also collects completed jobs during successful Run teardown. Failed, cancelled, oversized or incomplete output sets receive no publication receipt.
- Files live under the session's `plugins/<plugin>/jobs/<handle>/files/`. Publication stages the whole set and commits it with a directory rename. Replaying publication checks the saved bytes. The files survive sandbox retention cleanup. A Host restart can recover saved process handles and receipts; in-flight work still depends on its original container.

To select a GPU, set `sandbox.resources.gpu_device` to a nonnegative device index and use the Docker backend. At Mode activation a disposable offline container checks that `nvidia-smi` sees one GPU using the selected device and image. The main container requests that same device. Configure the NVIDIA container runtime and provide the driver utility in the image or via the driver mount. Worker and target containers receive CPU resources only. For a hardware smoke test, set `SATURN_TEST_GPU_IMAGE` to an existing local image with a POSIX shell and NVIDIA utilities, then run the sandbox execution layer integration suite.

### Local TUI commands

A Mode bundle can contribute commands to the local terminal. Declare each one at the top level of `mode.toml`. The example uses a registrar bound to `notes@1` through the bundle's existing `[modes."notes@1".plugins.notes]` table.

```toml
[[commands]]
name = "notes"
description = "Browse project notes"
plugin = "notes"
mode = "notes@1"
scope = "mode"
```

Use `scope = "mode"` for a command that belongs to the current session's Mode. Use `scope = "workspace"` for management actions available across Modes. Only enabled plugin entries from installed user bundles can provide commands. A workspace config cannot introduce an executable entry. Built-in names are reserved. If multiple visible plugins claim a name, Saturn hides the ambiguous command.

Add `setupCommands` to the existing `saturn-registrar` descriptor. It receives a separate registrar and the plugin configuration. Selecting a command imports the plugin in a short-lived process without calling its tool `setup`. Keep module initialization free of side effects.

```ts
setupCommands(api) {
  api.registerCommand('notes', async ({ args, ui }) => {
    const topic = args || await ui.input('Topic');
    if (!topic) return;
    const id = await ui.select('Notes', [
      { id: 'overview', label: 'Overview' },
      { id: 'history', label: 'History' },
    ], topic);
    if (!id) return;
    await ui.page(topic, id === 'overview' ? 'Overview text' : 'History text');
  });
},
```

- Type `/notes` or use Ctrl+P in an idle local main session. The command context supplies `args` (the trimmed text after the command), `modeRef`, `workspaceRoot`, `saturnHome` and `ui`. Command execution consumes no model request unless the plugin itself calls an external service.
- Await UI calls in sequence. `input(label)` is visible plain text. Never ask for credentials. `select(title, options, subtitle?)` returns an option ID. Escape returns `null` from either input or selection. `confirm(title, detail?)` defaults to cancel. Use `page(title, text)` or `table(title, rows)` for a final read-only view and `notify(text)` for a brief message.
- Names match `[a-z][a-z0-9-]{0,31}`. A bundle can declare up to 32 commands. Keep labels single-line, options within 128 entries and page text within 64,000 characters. The TUI renders these messages and rejects terminal control sequences.
- Commands are local operator actions. They are unavailable to model tools, remote clients and piped input. The child process uses a restricted environment and a time limit between prompts. It runs with the user's OS permissions. Only install trusted code, validate paths and confirm writes. The child receives no Host tool registrar or automatic approval grants.
- The local TUI watches the user Mode directory for installs and removals. A command is revalidated before execution. Restart the Host to load new Mode runtimes or after editing an installed manifest in place.

## 4. Official External Mode Bundles

Saturn Universe distributes domain workflows in standalone Mode Bundle v1 repositories. [knowledge-wiki](https://github.com/Saturn-Universe/knowledge-wiki) declares several Mode refs in one manifest and bundles its own prompts, plugin, and skills. It supports building, reviewing, and querying a local source-backed wiki.

```sh
saturn --version
saturn doctor
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
saturn mode list
saturn mode check
saturn --mode wiki-query@1
saturn mode remove knowledge-wiki
```

Run `saturn mode check <local-directory>` to validate an unpacked bundle before installing it. The former built-in `ctf@1` has moved out of the core.

---

## 5. Skills Integration

Modes can combine three complementary Skill mechanisms:

1. **Native Agent Skills Auto-Discovery (`apps/cli/src/skill-cli.ts`, `packages/protocol/src/skills.ts`)**:
   - The Host discovers `<skill-name>/SKILL.md` in workspace `.saturn/skills/` and `.agents/skills/`, then user `$SATURN_HOME/skills/` and `~/.agents/skills/`. It then searches the active Mode package's `skills/` directory beside `mode.toml`, followed by explicit `[skills]` entries. The first matching name wins. Legacy user skill directories under `$SATURN_HOME/modes/` without a manifest keep their position with user skills.
   - Bundled skills appear in the active Mode's skill index and can be opened with `skill(action="load", skill="<name>")`.
   - Install or inspect skills via:
     ```bash
     saturn skill list
     saturn skill add github:owner/repo/path/to/skill --scope user
     saturn skill remove <name>
     ```
2. **Explicit Versioned Skills in `config.toml`**:
   ```toml
   [skills."qa@1"]
   path = "skills/qa/SKILL.md"
   resources = ["skills/qa/checklist.md"]
   ```
   Pass via `saturn --mode default --skill qa@1` or `/skill` in the TUI.
3. **Plugin-Managed Tools & Resources**:
   - A custom plugin can register domain-specific tools (for example, loading curated playbooks or checklists with strict `realpath` containment) and emit ledger/audit events when invoked.

---

## 6. Registering, Launching & Testing a Custom Mode

### Local Registration & Launch

1. Create a starter bundle anywhere with `saturn mode create code-audit` (or inside the Saturn checkout with `pnpm mode:create code-audit`). Put each bundled Skill in `skills/<skill-name>/SKILL.md` with `name` and `description` frontmatter and a Markdown body.
2. Check, install, and inspect the bundle:
   ```bash
   saturn mode check ./code-audit
   saturn mode install ./code-audit
   saturn mode list --json
   saturn mode show code-audit --json
   saturn mode check
   ```
3. Build any custom sandbox image if using `docker`/`gvisor`/`sysbox`, then launch:
   ```bash
   saturn --mode code-audit
   ```
4. Inspect resolved Host state and active Mode:
   ```bash
   saturn status --json
   ```

`saturn mode list` shows the built-in refs and each installed bundle's directory name, version, refs, and Skills. `saturn mode show <name|ref>` displays full details for either built-in Modes or installed bundles. `saturn mode create <name> [--dir <path>] [--mode-id <id>]` scaffolds a valid bundle with `mode.toml`, prompts, starter plugin, skill, and `package.json`. `saturn mode check [path]` validates manifests, prompts, plugin entry paths, `package.json` SDK/Cordis dependency compatibility, sandbox warnings, and Skills offline.

`saturn mode install <source> [--ref <branch-or-tag>] [--name <dir-name>] [--force]` takes a local directory, `github:owner/repo[/subpath]` shorthand, or a Git URL (`https://`, `http://`, `ssh://`, `git@host:path`, or `file://`). Git sources require Git and are shallow-cloned into a temporary directory. You can select a branch or tag with `--ref`; otherwise Git checks out the default branch.

For both sources, Saturn validates the bundle offline and prints its refs, plugin entries, and sandbox backends. The target name comes from `--name`, then `bundle.name`, then the local directory name or repository name with any `.git` suffix removed. Use `--force` to replace an existing bundle. The copy excludes `.git`, `node_modules` (emitting a warning if present), `.saturn`, `.tmp`, and `.env` files. `saturn mode remove <name>` (alias `rm`) removes the bundle by its installed directory name. All subcommands support `--json` and leave `$SATURN_HOME/config.toml` intact.

```sh
saturn mode install https://github.com/example/code-audit.git --ref v1.2.0
```

### Automated Testing

- **Plugin unit tests**: Test `setup(api, rawConfig)` with a lightweight mock `SaturnPluginRegistrarV1` object.
- **Host Mode integration tests**: Follow `tests/single-host-mode.test.ts` using `composeRuntime(store, root, { configFile, mode: 'code-audit@1' })` with `modelFixture` from `tests/fixtures/responses-fixtures.ts` to verify prompt injection, tool allowlists, sandbox configuration, live switching, rollback, and historical tool projection.

Run the existing Mode and Plugin test suites to verify your environment:

```bash
pnpm exec vitest run tests/single-host-mode.test.ts tests/external-plugins.test.ts packages/context/src/removed-tool-history.test.ts
```
