# Saturn CLI

Saturn runs an AI agent in your project directory. Use the terminal workspace for interactive tasks or run a prompt from a script. Requires **Node.js 26 or later**.

## Get started

```sh
npm install -g @saturn-universe/cli
saturn
```

Run `saturn` from the directory you want to work in. Follow the first-run prompts to connect a model provider, then enter a task. Use `/provider` to configure another provider and `/model` to choose a model. Run `saturn doctor` to check the configuration.

For a UTF-8 task file, run `saturn exec --text-file task.md --permission-mode strict`. Use `--stdin` instead for piped input. Run `saturn exec --help` for options.

[Getting started](https://saturn-universe.github.io/Saturn-docs/en/guide/quickstart) · [中文文档](https://saturn-universe.github.io/Saturn-docs/guide/quickstart) · [Source and issues](https://github.com/Saturn-Universe/Saturn)
