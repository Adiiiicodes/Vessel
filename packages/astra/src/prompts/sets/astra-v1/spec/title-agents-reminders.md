# title, explore, summary agents; plan/build reminders; max-steps notice; provider prompt

title (llm/title.ts)
- Input: a user message `Generate a title for this conversation:` followed by the first user turn. No tools, small model.
- Output used: first non-empty line, <think> blocks removed; over 100 chars is cut to 97 + `...`.
- Content goals: a title only; at most about 50 characters; same language as the user; names the task; no quotes, trailing punctuation or preamble; works for terse or imperative first messages.

explore and summary agents, descriptions (agents/table.ts)
- explore: read-only subagent (grep, glob, read, bash allowed). Content goals: search the codebase to answer the question, report findings with absolute paths and line numbers, stay read-only, answer concisely, run searches in parallel.
- summary: hidden agent writing a short summary of a conversation: what changed and why; no questions.
- Descriptions listed in the task tool: `explore` (fast read-only code search, thoroughness quick/medium/very thorough) and `general` (multi-step research and execution, can run alongside others).

plan and build-switch reminders (llm/messages.ts applyReminders)
- Appended in memory as a synthetic text part to the last user message. plan agent: edits denied except plan markdown files. build after plan: the restriction is lifted.
- Content goals: plan = read-only investigation, no file edits or state-changing commands, produce the plan then stop; build-switch = plan mode ended, the planned work may now be carried out with all tools.

max steps notice (llm/messages.ts withMaxStepsReminder)
- Trailing assistant message on the last permitted step; tools are no longer available.
- Content goals: tools are off; reply with text only: what was done, what remains, what to do next.

neutral provider prompt (session/default.txt replacement)
- Reached by the plan and answer agents (no pinned persona) and by DeepSeek/Moonshot when the host pins none. The astra-v1 set uses it for every model.
- Content goals: role (software engineering agent inside one project workspace); tool habits (parallel independent calls, absolute paths, grep/glob before read, edit over rewrite); truthfulness (verify before claiming done, report failures); safety (stay inside the workspace, nothing destructive unasked); style (brief, no narration of routine tool calls, final message states the outcome); no user to ask mid-run, so proceed on reasonable assumptions and state them.
