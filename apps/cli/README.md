# Saturn CLI

Saturn runs an AI agent in your project directory. Use the terminal workspace for interactive tasks or run a prompt from a script. Requires **Node.js 26 or later**.

## Get started

```sh
npm install -g @saturn-universe/cli
saturn
```

Run `saturn` from the directory you want to work in. Follow the first-run prompts to connect a model provider, then enter a task. Use `/provider` to configure another provider and `/model` to choose a model. Run `saturn doctor` to check the configuration.

For a UTF-8 task file, run `saturn exec --text-file task.md --permission-mode strict`. Use `--stdin` instead for piped input. Run `saturn exec --help` for options.

## Manage providers

Run `saturn provider` in a terminal. Press **A** to add a provider or use **↑/↓** to select one.

| Key       | Action                                                                                       |
| --------- | -------------------------------------------------------------------------------------------- |
| **Enter** | Manage models. Type to filter, press **Space** to toggle each model, then **Enter** to save. |
| **E**     | Edit the provider name, endpoint, protocol or API key.                                       |
| **T**     | Test a model connection.                                                                     |
| **U**     | Choose the default model.                                                                    |
| **Del**   | Review the impact of deletion. Use **←/→** to choose No or Yes, then **Enter** to confirm.   |

The model picker keeps your current default when it remains available. Use `saturn provider list` to view all configured models, or add `--json` for scripts.

[Getting started](https://saturn-universe.github.io/Saturn-docs/en/guide/quickstart) · [中文文档](https://saturn-universe.github.io/Saturn-docs/guide/quickstart) · [Source and issues](https://github.com/Saturn-Universe/Saturn)
