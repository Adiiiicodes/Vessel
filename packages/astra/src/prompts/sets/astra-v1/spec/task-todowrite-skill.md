# task (tools/task.ts, subagent/runner.ts), todowrite (tools/todowrite.ts), skill (tools/skill.ts)

task
- Args: `description` (3-5 words), `prompt`, `subagent_type`, optional `task_id` (resume that child session), optional `command`.
- Starts (or resumes) a child session for the named subagent type; the child runs to completion and the tool returns its final text message wrapped in `<task ...><task_result>`.
- The child cannot see the parent conversation. Depth limit is 1 unless configured: a subagent cannot start subagents.
- Unknown type: `Unknown agent type: X is not a valid agent type`.
- The registry appends the callable subagent types (name: description) after the description.
- Guidance goals: independent jobs launched together in one step; self-contained prompt with paths and the shape of answer wanted; do not delegate a single grep or read; the result goes to the model, so summarise for the user.

todowrite
- Arg: `todos` array of `{content, status, priority}`; status in pending|in_progress|completed|cancelled; priority in high|medium|low.
- Replaces the whole list each call; output is the JSON list.
- Guidance goals: multi-step work only; send the complete list; one item in_progress; mark done immediately; update alongside work instead of in a turn of its own.

skill
- Arg: `name`, one of the names in the skills list of the system prompt; an unknown name errors with the available names.
- Output: `<skill_content name=...>` with the skill body, its base directory, and up to 10 sample files of that directory. Relative paths in the skill resolve against the base directory.
- Guidance goals: load when the task matches a skill's description, before starting that work; once per skill per conversation.
