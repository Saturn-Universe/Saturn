# Getting started, paths and models

For location questions, give `/config show` and the search order below. This command shows a path and status summary only. It does not print TOML sections. `/config check` also reports configuration and model readiness, so avoid describing it as syntax-only.

Start `saturn` in the project directory. Inside Saturn, `/help` lists commands and shortcuts. Open `/provider` to add or update a provider and enter credentials in the local wizard. Select a configured profile with `/model`. Try “Summarize the project structure without modifying files.”

- `/model <profile>` changes the session selection. Use `/model <profile> --save` to persist the selection. A profile name can differ from the provider's model ID.
- `/effort <level>` changes reasoning effort. Check available choices for the active model. Use `/usage` for context, tokens and cost.
- `/config show` identifies the active configuration. Check the workspace `.saturn/config.toml` first, then the user file `~/.saturn/config.toml`. SATURN_HOME can change the user directory. A workspace file takes precedence, so changing the user file may have no effect here. Verify the path before editing.
- If missing, use `/config init`. Avoid force-overwriting existing settings. After an edit, run `/config check` and inspect the selection on a new task. A successful syntax check alone does not establish the running Host's effective settings.

For connection errors, check the selected profile, provider endpoint, supported model ID and local credential setup. Distinguish authentication errors from rate limits or unreachable endpoints. Do not test a live provider without authorization.
