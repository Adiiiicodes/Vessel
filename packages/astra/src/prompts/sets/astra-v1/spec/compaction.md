# compaction agent, summary template, continue text (context/text.ts, context/compaction.ts, context/fork.ts)

- The compaction agent receives the older conversation and writes a summary that REPLACES it. It must not answer the conversation, call tools, or mention that it is summarising. A later model sees only the summary plus a kept verbatim tail.
- Retention check (`checkRetention` in context/fork.ts): the summary must contain exactly these headings, in order: `## Objective`, `## Important Details`, `## Work State` (subsections Completed / Active / Blocked), `## Next Move`, `## Relevant Files`; and it must name EVERY file written, edited or patched in the summarised part, by full path (or path relative to the workspace).
- Update mode: a previous summary is supplied; keep what is still true, drop stale items, merge new facts.
- Continue text: a synthetic user message after an automatic compaction: continue if there is a next step, otherwise ask. The overflow variant has a prefix saying media was removed because the request was too large.
- Content goals: terse bullets; exact paths, symbols, commands, error strings, URLs, identifiers; empty sections say "(none)".
