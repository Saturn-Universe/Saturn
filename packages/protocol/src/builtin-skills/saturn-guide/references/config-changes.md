# Persistent team settings

Only use saturn_config for the active Saturn Mode's team defaults. It edits the selected TOML file. User-level changes can affect other workspaces. It cannot change credentials, permissions, sandbox settings or other Modes. A how-to question or a one-off /team request does not authorize a persistent edit.

1. Read the on-disk settings with `saturn_config(action="get")`. Distinguish them from saturn_inspect(section="team"), which reports the frozen Run. If the tool is unavailable, explain the manual steps from references/teams.md.
2. For an explicit edit request, call `saturn_config(action="preview", defaultConcurrency=8)` with the requested value. Use maxConcurrency only if the user also asked to change the maximum. If an explicit ceiling prevents the default, explain the conflict and ask whether to raise it. An inherited ceiling may follow a changed default. `validate` also checks the candidate without writing.
3. If the user asked to apply a change and the preview is valid, call `saturn_config(action="apply", defaultConcurrency=8)` with the same values. The local approval prompt shows the scope and changes. Do not request another confirmation in chat. Stop after preview if the user only asked to see the change. Never use a shell or file tool to bypass a denial or write failure.
4. On an explicit request to undo the last matching change, use `saturn_config(action="rollback")` without values. The user must approve the restoration. If the file has since changed, keep the user's edits intact.
5. Only report a write when applied=true. If unchanged, explain that the saved values already match. When saved, summarize the values and scope. Existing Runs keep their settings. After active tasks finish, the user can use /shutdown and reopen Saturn to load the settings for new Runs. Do not stop the Host yourself.

Keep responses short. Never ask for credentials or print configuration contents.
