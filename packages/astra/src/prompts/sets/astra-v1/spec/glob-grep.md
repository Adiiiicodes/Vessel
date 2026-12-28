# glob (tools/glob.ts) and grep (tools/grep.ts)

glob
- Args: `pattern` (required), `path` (optional directory; a file path is an error; omit for the working directory).
- Returns absolute paths one per line, at most 100; at exactly 100 a trailing notice says the list is truncated and to narrow pattern or path. Empty = `No files found`. Ripgrep-backed (gitignore aware).
- Guidance goals: file names, not content; batch several globs in one step; use grep for content.

grep
- Args: `pattern` (required regex, ripgrep syntax), `path` (optional directory; if a file, its directory is searched), `include` (optional file glob).
- Output: `Found N matches`, groups headed by absolute path, rows `  Line N: text`; max 100 matches, then a truncation notice. No match = `No files found`.
- Guidance goals: regex content search; narrow with include/path; batch independent searches in one step.
