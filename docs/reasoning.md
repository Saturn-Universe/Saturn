# Reasoning effort and thinking budgets

A Mode can request `medium` for both `main_effort` and `worker_effort` even when a model advertises only `low`, `high` and `max`. Saturn picks the nearest supported level for each role's model. Ties favor the higher level on Anthropic routes and the lower level on other routes. An exact match always wins. Without a list of supported levels, Saturn passes through the requested level.

For an Anthropic-compatible model using fixed thinking budgets, the example above selects `high` and requests 8192 thinking tokens if the output limit allows it. To change the tie preference or budget, add optional fields to the existing model override in your provider configuration.

```toml
[providers.example.model_overrides."glm-5.3-flash"]
reasoning_model = true
reasoning_efforts = ["low", "high", "max"]
tie_break = "higher"
thinking_budgets = { high = 6144, max = 24576 }
```

Use `tie_break = "lower"` to favor lower cost on a tie. Fixed thinking budgets default to 1024 tokens for `minimal` and `low`, 4096 for `medium`, 8192 for `high`, 16384 for `xhigh` and 32768 for `max`. Overrides must be integers of at least 1024. Adaptive thinking models use the SDK's native mapping.

Thinking and visible output share the request's output limit. Saturn reserves 256 tokens for the answer when possible, keeping at least 1024 for thinking. For example, a 4096-token limit caps the thinking budget at 3840. A limit below 1025 cannot fit both, so the request fails before dispatch.

For a completed SDK request, inspect `continuation.providerMetadata.reasoning` in the model response. It records the selected `effort` and, for fixed-budget Anthropic requests, the capped `budgetTokens`. This is a requested limit. Actual usage depends on the provider.
