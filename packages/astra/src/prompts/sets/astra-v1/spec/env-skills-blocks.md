# environment block and skills block (llm/system-prompt.ts, prefix/system.ts)

- Env block fields: model api id, `providerID/api.id`, working directory, workspace root, git yes/no, platform, today's date. Placeholders: `{{modelApiId}}`, `{{modelId}}`, `{{directory}}`, `{{worktree}}`, `{{git}}`, `{{platform}}`, `{{date}}`.
- PARSER ANCHORS (prefix/system.ts, owned by the prefix freeze) must stay exactly: the first line begins `You are powered by the model named `; the block ends with `</env>`; the date line is `  Today's date: <date>` (two leading spaces).
- Skills block: the first sentence is also an anchor (`Skills provide specialized instructions and workflows for specific tasks.`); the `<available_skills>` list follows. Instruction files are announced as `Instructions from: <path>` (anchor).
- Content goals: say what the facts are for (paths in tool calls are rooted here; the date answers "today"), nothing else.
