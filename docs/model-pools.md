# Model pools

Use a pool when several keys or endpoints can serve the same logical model. Every member can receive the full prompt, tool results and history. Choose endpoints you trust with the same data and confirm the models are interchangeable.

## Provider connections

The built-in model gateway reads `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` from the Host process when it starts. Lowercase names work too. If only `HTTP_PROXY` is set, it also applies to HTTPS. A configured proxy can see the destination and any unencrypted traffic. Use a trusted proxy and HTTPS model endpoints.

- Set `NO_PROXY` to a comma-separated list of hosts or host:port pairs for direct connections. Localhost, IPv4 loopback addresses and `[::1]` always connect directly.
- Set `NODE_USE_ENV_PROXY=0` to opt out. Explicit Node proxy switches take precedence. Restart the Host after changing the environment. An injected custom transport controls its own routing.
- `connect_timeout_ms` on a provider limits connection setup (default 30,000 ms). If the request was already sent and the response is slow, increasing this setting will not help. Check the request phase and the configured model and summary deadlines. A proxy failure does not trigger a silent direct replay.

## Several keys at one endpoint

In your Saturn `config.toml`, use `credential_refs` in place of `credential_ref`. Set the referenced variables outside the file. Replace the example endpoints and model IDs with your own.

```toml
version = 1
default_profile = "primary/demo"

[providers.primary]
protocol = "openai-chat"
base_url = "https://primary.example/v1"
models = ["demo"]
credential_refs = ["env:PRIMARY_A", "env:PRIMARY_B"]
routing = "least-in-flight"
sticky_per_session = true
```

Missing keys are skipped. A pool needs at least one configured key to accept a request. The existing single-key form continues to work without pooling.

## Several endpoints

Append the following tables to the same file and change the top-level `default_profile` to `"pool/shared"`. You can also select `pool/shared` with `/model` and keep the original default.

```toml
[providers.backup]
protocol = "openai-chat"
base_url = "https://backup.example/v1"
credential_ref = "env:BACKUP_KEY"
models = ["demo-alt"]

[model_pools.shared]
strategy = "weighted"
sticky_per_session = true
members = [
  { profile = "primary/demo", weight = 2 },
  { profile = "backup/demo-alt", weight = 1 },
]
```

Each key becomes a separate member. In this example the two primary keys each have weight 2 and the backup key has weight 1. The pool strategy governs all three. Define the referenced profiles in the same configuration file. If the workspace overrides a member of a user pool, Saturn omits that user pool from the merged catalog.

Members must use the same protocol, codec version, prompt-cache setting and compatible native replay and reasoning options. Saturn uses the smallest context and output limits and the features all members support. A shared price is available only if all member prices agree.

## Routing and recovery

| Strategy | Selection among healthy members |
| --- | --- |
| `round-robin` (default) | Rotate evenly. |
| `least-in-flight` | Prefer the fewest active requests. |
| `weighted` | Distribute requests in proportion to positive integer weights. |
| `priority` | Use the first available member in configuration order. |

Use `routing` on a provider or `strategy` on a logical pool. Optional `sticky_per_session` keeps the same member while healthy. A failure breaks affinity. Signed or encrypted history must stay on the original member. Saturn suppresses provider conversation state for pooled calls.

A retry can move immediately to another healthy member before any output. A 429 normally cools a member for 10 seconds or the supplied `Retry-After` interval. Transient server or connection failures normally cool it for 2 seconds. Invalid credentials and depleted accounts are quarantined for at least 5 minutes. When all eligible members are cooling down, the next retry waits for the earliest recovery. Run deadlines and retry limits still apply. Once text, reasoning or a tool call has started, Saturn stops automatic failover to avoid duplicate work.

## Inspect a pool

Run `saturn provider list --json` to check configured members. With the workspace Host running, use `saturn status --json` for active and total counts, failovers and member-level request, token, in-flight and cooldown data. Member numbers follow configuration order starting at 1. For a multi-key profile, keys appear in declaration order.

Live counters, affinity and cooldowns belong to the Host and catalog snapshot. A restart resets these counters. A Run retains its recorded attempt history and scheduled retry time. Changing a key creates a new snapshot. A suspended Run needs its original configuration and credentials to resume.
