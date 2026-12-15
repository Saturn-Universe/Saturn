# Sessions and recovery

For “continue my last chat”, give `/resume` and tell the user to select the session. A new session starts fresh and does not branch the previous conversation.

- `/new <title>` creates a separate session. `/resume` lets the user select an earlier session. Use `/resume <sessionId>` for known history or `/resume <runId>` for a paused task.
- For work still running, use `/attach <runId>` to reconnect. Inspect `/board` for team progress and `/usage` for context and token use.
- If progress stops, check for pending approvals or a question requiring `/respond <requestId> ...`. For a change in direction use `/steer <instruction>`. To stop the task use `/cancel`.
- After interruption, use `/reconcile` for tools with unconfirmed outcomes. Inspect existing results before retrying operations with side effects.
- If history looks empty, verify the workspace, local or remote Host and session identity. Do not delete .saturn or reset configuration. `/export [path]` writes conversation history to JSONL and may contain private data. Share only a redacted excerpt when troubleshooting.
