# Agent Team concurrency

For current settings use saturn_inspect(section="team") when available. This describes this Run only. With basis=run_defaults_before_dispatch, effectiveConcurrency is a prospective limit, not a measurement of another team or the number of running workers. runRequest is the original Run setting or hint, which a later dispatch can override. A current team's projected concurrency already accounts for dispatch. runCeiling can combine Mode and sandbox caps. Do not attribute it to a particular source without evidence. Use workersByStatus for counts, excluding the main agent.

For one new task in Saturn, try `/team --concurrency 8 Review the code and tests independently`. The interactive flag accepts 1–16. It requests a ceiling on parallel work, not a guaranteed number of agents. Do not combine it with `--preset` or `--file`. Use `/team --preset NAME <task>` for an existing preset.

For a persistent default, identify the active Mode with `/mode` and the configuration with `/config show`. For example, in an existing custom Mode named code-audit@1, merge these keys into its team table once:

```toml
[modes."code-audit@1".team]
default_concurrency = 8
max_concurrency = 8
```

Use the actual Mode reference. Both values are positive integers. The default cannot exceed the maximum. Raising the ceiling is a separate decision if the user requested only a default. Run `/config check` and verify a new team with `/board`.

When only four workers run, check in order:

1. Use the explicit dispatch value if present. Otherwise use the Mode's default_concurrency. Only when BOTH are absent does the runtime fall back to 4. With an explicit request of 8, the fallback cannot explain 4. Check limits and ready work instead.
   `/config show` displays the active file path and a summary only. It does not print the team table or effective limits. Inspect the relevant Mode section in the indicated file separately. Do not infer those values from the summary.
2. Check the Mode ceiling and sandbox worker cap. A request of 8 with a ceiling of 4 can use at most 4. Do not assume an omitted ceiling is unlimited.
3. Check `/board` for the actual team, dependencies and waiting approvals. Eight available slots with only four independent tasks available to run means at most four busy workers. Raising the ceiling cannot create more work. Member count, admission of dynamic workers (max_active_depth1) and parallel execution are separate limits. Tool concurrency is also separate.

When asked for a short diagnosis, give the two possible causes (a lower ceiling or too little independent work) and how to check them. Avoid guessing which is most common or proposing a configuration change before identifying the limit.

For a dedicated worker model, check the Mode's worker table, e.g. `[modes."code-audit@1".worker]` with `provider_id` and `model_id` matching a configured route. Do not promise distinct per-member routes based on a shared worker setting.
