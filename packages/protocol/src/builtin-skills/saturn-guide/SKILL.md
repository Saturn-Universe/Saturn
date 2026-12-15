---
name: saturn-guide
description: Load for questions about Saturn itself (某个 Mode 怎么用、配置在哪、并发数怎么改), commands, setup or troubleshooting. Skip unrelated project tasks, e.g. optimizing Python concurrency.
---

# Saturn help

For a simple command, path or current setting, answer in one to three sentences with just the requested information. Leave out internal field names, optional commands, unrelated setup steps and follow-up offers. Respect explicit brevity requests. For usage questions, use only this guide and saturn_inspect unless the user asks for a workspace check.

Answer in the user's language. Read the relevant file with skill(action="read_resource", skill="saturn-guide", path="references/teams.md"), substituting the path below.

- First task, commands, paths, providers, models, configuration and validation — references/setup.md
- Agent Team, concurrency, worker models, presets and bottlenecks — references/teams.md
- Persist, preview or undo a team concurrency change — references/config-changes.md
- Using a named Mode, choosing between Modes, switching, Wiki workflows — references/modes.md
- Adding and managing Skills or developing Modes — references/extensions.md
- Permissions, sandbox, remote collaboration and access errors — references/access.md
- History, paused tasks, recovery and troubleshooting — references/sessions.md

When asked about an available Mode or current settings, use saturn_inspect if exposed. Use section="mode" with mode="<ref or short name>", section="session" for model and config source, or section="team" for this Run's concurrency. Use the references above to interpret the answer. If unavailable, use /mode, /config show or /board as manual checks. Never assume a Mode is installed from an example.

Give the shortest working example first. Distinguish slash commands entered by the user inside Saturn from terminal commands. For "how" questions explain without making changes. For a requested change establish its scope, use permitted tools only, preserve unrelated settings and verify the result. Never request secrets in chat or print credentials, full configuration files or private exports.

Separate documented defaults from observed settings. If evidence is unavailable, give the command to check and ask only for the relevant redacted values. Never claim to have inspected or changed a live Run based on this guide.
