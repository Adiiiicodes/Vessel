# bash (tools/bash.ts)

- Args: `command` (required string), `timeout` (optional positive integer, ms), `workdir` (optional string). There is NO `description` argument.
- Each call spawns `<shell> -c <command>` fresh: no login shell, no state carried between calls (cwd, exports, aliases are lost). Default cwd = the working directory; `workdir` is resolved against it.
- stdout and stderr are merged in arrival order. No stdin.
- Default timeout = a host value (`{{timeoutMs}}`); on expiry the process group gets SIGTERM, then SIGKILL, and a `<shell_metadata>` note is appended. A host maximum may clamp longer requests.
- Output beyond `{{maxLines}}` lines or `{{maxBytes}}` bytes keeps only the TAIL; the full output is saved to a file and its path is printed at the top of the result.
- Empty output prints `(no output)`. A non-zero exit is reported in metadata, not thrown.
- Template placeholders: os, shell, tmp dir, default timeout ms, max lines, max bytes.
- Guidance goals: independent commands go in several calls in one step; dependent ones are chained with `&&`; dedicated tools (glob/grep/read/edit/write) beat shell equivalents; long-lived processes belong in the background with output redirected to a file; quote paths with spaces; use `workdir` rather than `cd`.
