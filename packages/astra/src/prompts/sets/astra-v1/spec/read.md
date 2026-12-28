# read (tools/read.ts)

- Args: `filePath` (required; relative paths resolve against the working directory), `offset` (optional, 1-based line), `limit` (optional, default 2000 lines).
- Text: lines come back as `N: text`, wrapped in `<path>`, `<type>file</type>`, `<content>`; lines longer than 2000 chars are cut with a marker; the result is capped at 50 KB with a message naming the offset to continue from; an end-of-file notice gives the total line count.
- Directory: sorted entries, subdirectories end with `/`, paginated by offset/limit.
- Missing path: `File not found: <path>` plus up to 3 "did you mean" siblings.
- Images (jpeg, png, gif, webp) and PDFs return as attachments (the model may not accept them); other binary files are refused.
- Re-reading the same range of an unchanged file that is still in context returns a 20-line stub saying so.
- A prior read is NOT required before edit.
- Guidance goals: absolute paths; read only the range you need (grep first); batch independent reads in one step.
