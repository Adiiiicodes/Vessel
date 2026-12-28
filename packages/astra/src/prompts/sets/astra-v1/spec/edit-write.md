# edit (tools/edit.ts) and write (tools/write.ts)

edit
- Args: `filePath` (absolute preferred), `oldString`, `newString`, `replaceAll` (optional bool).
- `oldString` must differ from `newString`. Empty `oldString` is allowed only when the file does not exist (creates it); otherwise an error points to write.
- Matching: exact first, then progressively looser (trimmed lines, normalised whitespace/indent, escapes). The first strategy that yields a unique match wins.
- More than one match without `replaceAll`: error asking for more surrounding context. No match: error saying the text must match exactly including whitespace and indentation.
- `replaceAll` replaces every occurrence and interprets `$&`, `$1`, `$$` in `newString`; the single-replace path does not.
- Line endings and BOM are preserved. Edits to one file are serialised by a per-file lock (they apply one after another).
- No read-before-edit rule is enforced.
- Guidance goals: smallest unique `oldString`; copy text without the `N: ` prefix; rename via replaceAll; write for near-total rewrites; independent edits in one step.

write
- Args: `filePath` (absolute; relative resolves against working directory), `content`.
- Creates parent directories, replaces any existing file whole, keeps an existing BOM. Output `Wrote file successfully.`
- A model output cut by the length limit leaves unparseable arguments, so very large files fail.
- Guidance goals: new files and full rewrites only; build large files in parts (skeleton then edit, or several modules); absolute path.
