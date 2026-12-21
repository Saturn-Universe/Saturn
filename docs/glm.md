# Connect GLM through Zhipu or Z.AI

In Saturn, type `/provider`, search for `GLM`, then select the region and billing plan that issued your key. Paste the key into the masked prompt and pick a model. The first GLM result is the mainland China Coding Plan.

You can also run one of these commands in a terminal. Saturn fills in the Chat Completions endpoint and offers to reuse the matching environment variable if present.

| Account | Command | Optional environment variable |
| --- | --- | --- |
| Zhipu 智谱 · mainland China Coding Plan | `saturn provider add zhipu-coding` | `ZHIPU_CODING_API_KEY` |
| Zhipu 智谱 · pay as you go | `saturn provider add zhipu` | `ZHIPUAI_API_KEY` |
| Z.AI · international Coding Plan | `saturn provider add zai-coding` | `ZAI_CODING_API_KEY` |
| Z.AI · pay as you go | `saturn provider add zai` | `ZAI_API_KEY` |

Coding Plan requests use `/api/coding/paas/v4` and pay-as-you-go requests use `/api/paas/v4` on the selected host, `open.bigmodel.cn` or `api.z.ai`. Saturn never switches billing routes during discovery. Check the official [Zhipu integration guide](https://docs.bigmodel.cn/cn/coding-plan/tool/others) or [Z.AI integration guide](https://docs.z.ai/scenario-example/develop-tools/cline) if your key is rejected.

## Choose a model without network access

If the model list is unavailable, Saturn offers built-in candidates. An authentication error prompts you to check your key. To skip discovery entirely, choose a model explicitly and use `--offline`.

```bash
saturn provider add zhipu-coding --model glm-5.4 --offline
saturn provider list --json
```

The local list includes `glm-5.4`, `glm-5.3-flash` and `glm-5.3`. Pay-as-you-go presets also include `glm-5.3-flashx`. Availability depends on your account. Saving a configuration offline does not validate model access. Running `saturn provider test zhipu-coding/glm-5.4` sends a real request and can consume quota.

Saturn uses [Zhipu’s recommended 512,000-token client window](https://docs.bigmodel.cn/cn/coding-plan/latest-model) as a fallback for Coding Plan routes. Built-in GLM profiles support `low`, `high` and `max` and prefer `high` when a Mode requests `medium`. See [reasoning effort and budgets](reasoning.md).

## Check remaining quota

Use `/model` to see the selected plan’s remaining quota and `/model --info` for details. To inspect a different profile without switching models, run `/model zhipu-coding/glm-5.3-flash --info`. Quota is available on the official Zhipu Coding Plan, Z.AI Coding Plan and OpenCode Go endpoints with a single credential. Pay-as-you-go routes and [model pools](model-pools.md) do not show subscription quota.
