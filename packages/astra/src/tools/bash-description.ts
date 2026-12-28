import { fillText, promptSet, promptText, v1Text } from '../prompts/index.js';
import type { Limits } from './truncate.js';

// Only the POSIX shell profile is carried: the sandbox always runs bash (PowerShell/cmd profiles were never reachable).

const INTRO =
  'Executes a given bash command in a persistent shell session with optional timeout, ensuring proper handling and security measures.';

const WORKDIR_SECTION =
  'All commands run in the current working directory by default. Use the `workdir` parameter if you need to run a command in a different directory. AVOID using `cd <directory> && <command>` patterns - use `workdir` instead.';

const CHAIN =
  'If the commands depend on each other and must run sequentially, use a single Bash call with \'&&\' to chain them together (e.g., `git add . && git commit -m "message" && git push`). For instance, if one operation must complete before another starts (like mkdir before cp, Write before Bash for git operations, or git add before git commit), run these operations sequentially instead.';

function commandSection(limits: Limits, defaultTimeoutMs: number): string {
  return `Before executing the command, please follow these steps:

1. Directory Verification:
   - If the command will create new directories or files, first use \`ls\` to verify the parent directory exists and is the correct location
   - For example, before running "mkdir foo/bar", first use \`ls foo\` to check that "foo" exists and is the intended parent directory

2. Command Execution:
   - Always quote file paths that contain spaces with double quotes (e.g., rm "path with spaces/file.txt")
   - Examples of proper quoting:
     - mkdir "/Users/name/My Documents" (correct)
     - mkdir /Users/name/My Documents (incorrect - will fail)
     - python "/path/with spaces/script.py" (correct)
     - python /path/with spaces/script.py (incorrect - will fail)
   - After ensuring proper quoting, execute the command.
   - Capture the output of the command.

Usage notes:
  - The command argument is required.
  - You can specify an optional timeout in milliseconds. If not specified, commands will time out after ${defaultTimeoutMs}ms.
  - If the output exceeds ${limits.maxLines} lines or ${limits.maxBytes} bytes, it will be truncated and the full output will be written to a file. You can use Read with offset/limit to read specific sections or Grep to search the full content. Do NOT use \`head\`, \`tail\`, or other truncation commands to limit output; the full output will already be captured to a file for more precise searching.

  - Avoid using Bash with the \`find\`, \`grep\`, \`cat\`, \`head\`, \`tail\`, \`sed\`, \`awk\`, or \`echo\` commands, unless explicitly instructed or when these commands are truly necessary for the task. Instead, always prefer using the dedicated tools for these commands:
    - File search: Use Glob (NOT find or ls)
    - Content search: Use Grep (NOT grep or rg)
    - Read files: Use Read (NOT cat/head/tail)
    - Edit files: Use Edit (NOT sed/awk)
    - Write files: Use Write (NOT echo >/cat <<EOF)
    - Communication: Output text directly (NOT echo/printf)
  - When issuing multiple commands:
    - If the commands are independent and can run in parallel, make multiple bash tool calls in a single message. For example, if you need to run "git status" and "git diff", send a single message with two bash tool calls in parallel.
    - ${CHAIN}
    - Use ';' only when you need to run commands sequentially but don't care if earlier commands fail
    - DO NOT use newlines to separate commands (newlines are ok in quoted strings)
  - AVOID using \`cd <directory> && <command>\`. Use the \`workdir\` parameter to change directories instead.
    <good-example>
    Use workdir="/foo/bar" with command: pytest tests
    </good-example>
    <bad-example>
    cd /foo/bar && pytest tests
    </bad-example>`;
}

/** The bash tool description: the shared template with the shell-specific sections filled in. */
export function renderBashDescription(input: {
  platform: string;
  shell: string;
  tmpDir: string;
  limits: Limits;
  defaultTimeoutMs: number;
}): string {
  if (promptSet() === 'astra-v1') {
    return fillText(v1Text('tools/bash.txt'), {
      os: input.platform,
      shell: input.shell,
      tmp: input.tmpDir,
      timeoutMs: String(input.defaultTimeoutMs),
      maxLines: String(input.limits.maxLines),
      maxBytes: String(input.limits.maxBytes),
    });
  }
  const values: Record<string, string> = {
    intro: INTRO,
    os: input.platform,
    shell: input.shell,
    tmp: input.tmpDir,
    workdirSection: WORKDIR_SECTION,
    commandSection: commandSection(input.limits, input.defaultTimeoutMs),
  };
  return promptText('tools/bash.txt').replace(/\$\{(\w+)\}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`Missing shell prompt value: ${key}`);
    return value;
  });
}
