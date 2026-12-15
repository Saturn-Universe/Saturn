# Modes and Skills

Use `/mode` to inspect choices and `/mode <name-or-ref>` to switch. Use `--save` for a saved selection. Check the active Mode before diagnosing missing tools or a changed workflow. To start a custom Mode, run `saturn mode create my-mode` in a terminal and follow its scaffold.

In Saturn use `/skill list`, `/skill show NAME` and `/skill toggle NAME` to inspect and toggle a skill for the session. The bundled saturn-guide can be toggled. Its name is reserved.

In a terminal:

- `saturn skill list --json` reports sources and paths.
- `saturn skill show saturn-guide` displays the installed guide.
- `saturn skill add ./my-skill --scope project` installs a trusted local directory with SKILL.md for this workspace. For a user installation omit the scope flag. Review instructions and scripts before installing.

For missing or duplicate names check project .saturn/skills, project .agents/skills, user .saturn/skills, user .agents/skills, active Mode and configured entries in that order. Check session toggles and the Host's discovered list. An installed skill may be unavailable in a restricted tool set.
