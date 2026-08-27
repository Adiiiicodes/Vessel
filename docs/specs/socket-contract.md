# The workspace socket contract

**Version 1.** Source of truth: `packages/contract/src/events/socket.ts`.
Go mirror: `apps/hub/internal/contract/events.go`. `pnpm check:contract` fails
the build when the two disagree.

This document exists because the contract it replaces was never written down.
The old protocol kept the event *names* in the frontend's
`packages/types/message.ts` and the *payloads* nowhere — each one was an object
literal typed inline at its `socket.emit()` call in the Node server's
`src/sockets/*.js`. Nothing checked that the
two agreed, and by the end they did not: the frontend's `SocketEvents` still
listed `ai-suggest` and `ai-explain`, and the backend's `command-result` and the
frontend's `ExecutionResult` disagreed about what the exit code was called.

---

## 1. Framing

The old Node server ran **Socket.io**, which supplied three things for free: the event
name, room fan-out, and per-call ack callbacks. The new hub is **Go with
`coder/websocket`** and speaks plain WebSocket JSON frames, so all three have to
be in the message itself.

### The frame

One JSON object per WebSocket **text** frame. No batching, no binary frames, no
newline-delimited streams.

```json
{ "v": 1, "event": "workspace:join", "payload": { "workspaceId": "ws_7f3a" }, "ts": 1756300000000 }
```

| Field     | Type     | Required | Meaning |
| --------- | -------- | -------- | ------- |
| `v`       | number   | yes      | Contract version. **First key**, so a receiver can reject a version before parsing the rest. |
| `event`   | string   | yes      | One of the names in §3 / §4. Anything else is answered with `error` and **never** routed. |
| `payload` | object   | yes      | The event's payload. Always an object — never a bare string, number or array. |
| `ts`      | number   | no       | Epoch milliseconds, stamped by the sender. |

`ts` is **advisory**. Clocks are not synchronised, so it may drive display and
ordering hints but never conflict resolution — that is what `revision` (files)
and `version` (notepad) are for.

### Rules

1. **Unknown `event` ⇒ `error`, not a route.** The hub fans frames out to a room
   by name. Forwarding a name it does not recognise would let any client invent
   an event and have every peer in the room receive it.
2. **Unknown `v` ⇒ close.** A receiver that sees a `v` it does not implement
   closes with WebSocket status `1002`. It does not guess and it does not
   silently ignore fields it does not know: a v2 payload parsed as v1 is exactly
   the bug the version field exists to prevent.
3. **Unknown payload fields are ignored** *within* a version. Adding an optional
   field is a minor change; adding a required one, renaming one, or changing a
   type is a version bump.
4. **Auth happens once, at the handshake.** The JWT is presented on the upgrade
   request; workspace membership is resolved from it. No event carries a
   credential. The old server re-queried Mongo for team membership on *every* event
   (`ensureProjectContext`, `authorizeProject`), which is both the reason its
   handlers were 300 lines long and the reason an authorization bug had four
   places to hide.
5. **There are no acks.** Socket.io's `callback(...)` has no equivalent on a raw
   socket. Every ack in the old protocol became a named server event —
   `voice:participants`, `voice:mute`, `workspace:status`. Inventing a
   request/response correlation id for four call sites is worse than naming the
   four replies.
6. **Rooms are workspaces.** The hub's room key is the `workspaceId`. The old server
   used the string `` `${teamId}-${projectId}` ``, which is why every handler had
   to carry a `teamId` it did not otherwise need.

### Connection lifecycle

```
  client                                   hub
    │  GET /ws?workspace=ws_7f3a           │
    │  Authorization: Bearer <jwt>  ─────▶ │  verify, resolve membership
    │  ◀───────── 101 Switching Protocols  │
    │                                      │
    │  {"v":1,"event":"workspace:join"} ─▶ │  join room
    │  ◀── {"v":1,"event":"workspace:joined", …}   full initial state
    │  ◀── (broadcast to peers) presence:joined
    │                                      │
    │  … frames both ways …                │
    │                                      │
    │  {"v":1,"event":"workspace:leave"} ─▶│  release locks, leave room
    │  ◀── workspace:left                  │
```

A dropped connection is a `workspace:leave` with `reason: "disconnected"`: every
lock the connection held is released and `presence:left` is broadcast. This is
the one piece of the old server's session handling that was already right, and it is
preserved.

---

## 2. Name mapping — every old event

`C` = client → server, `S` = server → client.

### Session and presence

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `join-project` | C | `workspace:join` | `{teamId, projectId}` → `{workspaceId}` |
| *(none)* | C | `workspace:leave` | the old protocol had `leave-project`; same event, renamed |
| `leave-project` | C | `workspace:leave` | |
| *(none)* | C | `presence:list` | new: the old protocol could only learn the roster at join |
| `joined-project` | S | `workspace:joined` | now carries presence + locks + notepad + state |
| `left-project` | S | `workspace:left` | |
| `user-joined` | S | `presence:joined` | |
| `user-left` | S | `presence:left` | |
| *(none)* | S | `presence:list` | answer to `presence:list` |

### Collaboration

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `cursor-position` | C | `cursor:update` | `{filename, line, column, selection}` split in two |
| *(part of above)* | C | `selection:update` | selection is its own event now |
| `typing` | C | `typing:update` | |
| `user-cursor` | S | `cursor:update` | |
| *(part of above)* | S | `selection:update` | |
| `user-typing` | S | `typing:update` | |

### File locking

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `open-file` | C | `file:open` | |
| `close-file` | C | `file:close` | |
| *(none)* | C | `file:lock` | new: the old protocol could only lock as a side effect of open/edit |
| *(none)* | C | `file:unlock` | |
| `file-opened` | S | `file:opened` | now carries the whole `FileLock` |
| `file-closed` | S | `file:closed` | |
| `file-locked` | S | `file:locked` | the locked-notice; sent only to the loser |
| *(none)* | S | `file:unlocked` | |
| `active-locks` | S | `file:locks` | |

### Files

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `get-file-tree` | C | `file:tree` | |
| `read-file` | C | `file:read` | |
| `save-file` | C | `file:write` | |
| `file-edit` | C | `file:change` | now carries `revision` + `TextEdit[]`, not whole content |
| `create-file` | C | `file:create` | |
| `rename-file` | C | `file:rename` | `{oldPath, newPath}` → `{from, to}` |
| `delete-file` | C | `file:delete` | |
| `file-tree` | S | `file:tree` | |
| `file-content` | S | `file:content` | + `revision` |
| `file-created` **+** `create-file-success` | S | `file:created` | one event, not two |
| `file-saved` **+** `save-file-success` | S | `file:written` | one event, not two |
| `file-renamed` **+** `rename-file-success` | S | `file:renamed` | one event, not two |
| `file-deleted` **+** `delete-file-success` | S | `file:deleted` | one event, not two |
| `file-update` | S | `file:changed` | |
| `file-error` | S | `file:error` | + `code`, so a client can branch on it |

The `*-success` collapse is worth stating plainly: the old server emitted the broadcast to
the room **and** a separate private confirmation with a *different* payload
(`result`, straight out of `fileService`) to the actor. The actor is in the
room, so it received both, with two different shapes for one thing that
happened.

**`file:search` is answered to the requester alone, and it is ripgrep.** The
server runs the search inside the workspace container: the agent's `GET /find`
when the request is one that endpoint can express — a plain regex, case
insensitive, no globs, at most ten results, because its handler passes
`limit: 10` as a constant — and `docker exec rg --json` for everything else,
which is most real searches. The workspace exclusion list (`node_modules`,
`.git`, `dist`, `.next`, …) is applied on both paths and a client cannot turn it
off. `results` is capped at 500 with `truncated: true` beyond it; `query` is
echoed so a debounced client can drop a stale reply; `column` counts CHARACTERS
from 1, not the bytes ripgrep reports. A refused search — an empty query, a regex
that will not compile — arrives as `file:error` with `operation: "search"`,
`path: null` and `code: "invalid_pattern"`.

**`file:change`, and what its `revision` is.** Inbound, `revision` is the
revision the sender's editor was holding when it produced these edits; outbound
on `file:changed` it is the file's revision AFTER them. While anybody has a file
open the hub holds the authoritative buffer for it and owns that number
(`apps/hub/internal/doc`): it starts at the file's mtime in milliseconds — so a
client that read the file before anyone opened it is already holding a revision
the hub agrees with — and it goes up by exactly one per applied change. Nothing
else moves it; a `file:write` replaces the bytes without consuming a revision,
because a full-content save is not an incremental edit and burning one would
invalidate the baseline of the client that just saved. Three consequences a
client may rely on:

- **`file:changed` is never sent to the connection that sent the change.** There
  are no acks in this contract (§1 rule 5) and an echo would be one — worse, an
  echo of an edit *is* an edit, and a client that applies what it receives has
  typed the character twice.
- **A change based on a revision the file has passed is refused** with
  `file:error` code `version_conflict`, and the hub then sends that connection a
  private `file:content` carrying the current bytes and revision. The refusal is
  the contract's; the second frame is this hub's addition, for the same reason
  the notepad sends one (§5) — a client that is only told it lost has nothing to
  rebase onto.
- **`file:read` of a file somebody has open is answered from the buffer**, so
  `file:content` may describe bytes that are not on disk yet: that is how the
  second person to open a file sees the first person's unsaved text. `revision`
  is what makes those bytes safe to type against, and `size` is the buffer's
  length rather than the file's. The buffer reaches the container on a debounce
  after the last change, and on the last reader closing the file, so `file:write`
  remains the explicit save and stops being the only way text is ever persisted.

### Terminal

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `start-terminal` | C | `terminal:create` | + client-chosen `terminalId`, `cols`, `rows` |
| `terminal-stdin` | C | `terminal:input` | |
| *(none)* | C | `terminal:resize` | new — see below |
| `terminal-kill` | C | `terminal:kill` | |
| `terminal-started` | S | `terminal:created` | |
| `terminal-output` **+** `container-logs` | S | `terminal:output` | + `seq`, + `stream` |
| *(none)* | S | `terminal:exit` | new: the old server signalled exit through `command-result` |
| `terminal-cwd` | S | `terminal:cwd` | |

**`terminalId` is new and it is the point.** The old server kept one implicit
terminal per socket (`activeProcesses` keyed by `socket.id`), so a second
terminal tab was structurally impossible and a new command killed the previous
one. **`terminal:resize` is new** because the old server exec'd without a tty, so there
was nothing to resize and every full-screen program rendered at 80×24.

**`name` and `shared` are OPTIONAL additions** (§6 minor, no version bump).
`terminalId` identifies a terminal and carries no label, so a client with four
open has four ids and nothing to put on a tab. `shared` is the writable half of
the sharing rule: the room always SEES a terminal's output — that is why
terminals are on the workspace socket rather than a private one — and only the
connection that created it may `terminal:input` into it unless `shared` is true.
Resize and kill stay with the creator either way, because both are destructive
to every observer. `terminal:created` echoes both so a client can tell whether
its input box is enabled for a terminal somebody else opened.

### Commands

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `execute-command` | C | `command:run` | + client-chosen `commandId` |
| `container-exec` | C | `command:run` | the same thing, by another name |
| `command-result` | S | `command:result` | **`code` → `exitCode`** |
| `container-exec-result` | S | `command:result` | **`code` → `exitCode`** |

### Notepad

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `note-update` | C | `notepad:update` | **payload is an object now** |
| `note-update` | S | `notepad:update` | same name both ways, same shape both ways |

### Voice

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `voice-join` | C | `voice:join` | ack → `voice:participants` |
| `voice-leave` | C | `voice:leave` | |
| `voice-offer` | C | `voice:offer` | `{targetSocketId, offer}` → `{targetConnectionId, sdp}` |
| `voice-answer` | C | `voice:answer` | |
| `voice-ice-candidate` | C | `voice:ice` | |
| `voice-mute-toggle` | C | `voice:mute` | absolute, not a toggle |
| `voice-get-participants` | C | `voice:participants` | ack → `voice:participants` |
| `voice-user-joined` | S | `voice:joined` | |
| `voice-user-left` | S | `voice:left` | |
| `voice-offer` | S | `voice:offer` | |
| `voice-answer` | S | `voice:answer` | |
| `voice-ice-candidate` | S | `voice:ice` | |
| `voice-mute-changed` | S | `voice:mute` | |
| *(ack callback)* | S | `voice:participants` | + `iceServers`, which the old frontend hardcoded in the browser |

### Workspace lifecycle

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `start-container` | C | `workspace:resume` | |
| `stop-container` | C | `workspace:stop` | `{pause}` → `{hibernate}`, same default (true) |
| `get-container-status` | C | `workspace:status` | |
| `container-status` | S | `workspace:status` | `status` string → the `WorkspaceState` union |
| `container-error` | S | `workspace:error` | |
| `container-logs` | S | `terminal:output` | it was terminal output wearing a hat |

### Generic

| Old | Dir | New | Note |
| ----------- | --- | --- | ---- |
| `error` | S | `error` | + `code`, + `retryable`, + the causing `event` |

### Dropped, deliberately

| Old | Dir | Why |
| ----------- | --- | --- |
| `ai-suggest` | C | The agent is not a socket event any more. It is the SSE turn stream — see `stream-contract.md`. |
| `ai-explain` | C | ″ |
| `ai-debug-error` | C | ″ |
| `ai-suggestion` | S | ″ |
| `ai-explain-result` | S | ″ |
| `ai-error-fix` | S | ″ |

### The assistant, re-added as five events (T075)

The six names above stay dropped. What replaced them is **not** the SSE turn
stream the table points at — that is the agent, a different feature — but a
smaller surface for the three inline editor helpers the old protocol called `ai-suggest`,
`ai-explain` and `ai-debug-error`:

```
  assist:request  {requestId, kind: 'complete'|'explain'|'diagnose', file,
                   content, cursor, selection?, errorText?, model?, level?}
        ↓
  assist:chunk    {requestId, text}          … many, in order
  assist:done     {requestId, usage, model}  ┐ exactly one of these two,
  assist:error    {requestId, code, message} ┘ always, per request

  assist:cancel   {requestId}
```

**One request event, not three.** The three old events differed only in the
prompt the server built from them, and having three meant three payload
shapes, three result events, and no shared way to correlate or cancel any of
them. `kind` is the discriminant.

**A stream, not a result.** `ai-suggestion` and friends were single frames
delivered when the model had finished. The answer now arrives as it is
generated, which is the difference between a two-second pause and text
appearing.

**`requestId` on every frame, and cancellation.** Completion fires on
keystrokes, so requests supersede each other constantly: sending a new
`assist:request` of the same `kind` cancels the previous one implicitly, and
`assist:cancel` does it explicitly. A cancelled request still gets its
`assist:error{code:"cancelled"}`, because a client that cannot close a
request's state machine without a timeout is a client that leaks one per
keystroke. The hub aborts the upstream HTTP request when it cancels, which is
what stops the provider generating output nobody will read.

**No `workspaceId` on the request.** The hub uses the room the connection is
in, exactly as `presence:list` does (§1 rule 6). A client-supplied id would let
a member of workspace A spend workspace B's budget.

**These four go to the ASKER, never to the room** — unlike `terminal:output`.
An assistant answer is a reply to a question about half-written code, and it is
metered against the person who asked it by name.

---

### Source control, added as fifteen events (T109)

The old protocol had none of this: `git` in a workspace was `git` in the terminal, and the
only way to see what you had changed was to type `git status` and read it. These
events are the panel.

```
  vcs:status    {}                       → vcs:status    {branch, upstream, ahead, behind,
                                                          unborn, staged[], unstaged[],
                                                          untracked[], truncated}
  vcs:diff      {path, staged?}          → vcs:diff      {path, staged, diff, binary, truncated}
  vcs:branches  {}                       → vcs:branches  {branches[], current}

  vcs:stage     {paths[]}                ┐  → vcs:status  to the caller
  vcs:unstage   {paths[]}                │  + vcs:changed to the ROOM
  vcs:commit    {message}                │  + vcs:committed to the room
  vcs:checkout  {branch, create?}        │  + vcs:branches to the room
  vcs:push      {remote?, branch?}       ┘  + vcs:pushed to the room

  vcs:error     {operation, code, message, findings?, retryable}   … to the requester alone
```

**Three lists, not one with a flag.** `vcs:status` reports `staged`, `unstaged`
and `untracked` separately, and a path may appear in the first two at once —
stage a file, edit it again, and the index and the working tree genuinely
disagree about it. A single list with a boolean cannot say that, and a client
built on one shows the second edit as already staged. This is also why the
workspace agent's own `/vcs` group is **not** relayed to: its `FileStatus`
schema is `{file, additions, deletions, status}` with no index field at all, and
its diff is `git diff HEAD` — the two sides merged. Every `vcs:*` event is served
by `docker exec -u vessel git` instead. See `apps/hub/internal/vcs/vcs.go`.

**`vcs:changed` goes to the whole room INCLUDING the actor** — the opposite of
`file:changed`, which excludes its sender because an echo would apply the same
keystroke twice. This frame carries no state to apply, only "ask again", so
excluding the actor would give a client two refresh paths and let the rarer one
rot.

**A read answers the asker; a mutation tells the room.** A status, a diff and a
branch list are answers to one person's question. A commit, a stage and a branch
switch change what everybody else's panel is showing — and a checkout changes
what every open editor is looking at, which is why `vcs:branches` is broadcast
after one and merely returned after a `vcs:branches` request.

**No author on `vcs:commit`.** The server attributes the commit to the connected
user — their handle and the email on their account — and falls back to
`vessel <agent@vessel.local>` (the identity the staging commit already uses) when
the account carries no usable address. `vcs:committed.authorSource` says which
happened. A client that could name the author could name somebody else, and a
fabricated `<handle>@vessel.local` would look like a real mailbox in a history
nobody can later audit.

**The push is not performed by the hub.** It forwards to the API's
`POST /internal/workspaces/:id/scm/push` with the same `x-internal-token` +
`x-acting-user-id` pair the lifecycle commands use, and relays what comes back.
The hub holds no GitHub credential and must not: the API owns the installation
token layer, the ownership rule and the **pre-push secret scan**. A blocked push
comes back as `vcs:error{code:"SECRET_DETECTED", findings:[{path, line, rule,
preview}]}` — and `preview` is REDACTED, because a scan whose report is itself a
leak is worse than no scan. A deployment with no GitHub App answers
`vcs:error{code:"GITHUB_NOT_CONFIGURED"}` with `retryable:false`.

**`vcs:error`, not `file:error`.** A source-control refusal is not a filesystem
one, its `operation` vocabulary is different, and the findings list has nowhere
to live in `file:error`'s shape. It goes to the requester alone, because it names
files and line numbers in somebody's working tree.

---

## 3. Client → server events (44)

Payload types: `ClientPayloads` in `packages/contract/src/events/socket.ts`.

| Event | Payload |
| ----- | ------- |
| `workspace:join` | `{ workspaceId }` |
| `workspace:leave` | `{ workspaceId }` |
| `presence:list` | `{ workspaceId }` |
| `cursor:update` | `{ path, position: {line, column} }` |
| `selection:update` | `{ path, selection: {start, end} \| null }` |
| `typing:update` | `{ path, isTyping }` |
| `file:open` | `{ path }` |
| `file:close` | `{ path }` |
| `file:lock` | `{ path }` |
| `file:unlock` | `{ path }` |
| `file:tree` | `{ path?, depth? }` |
| `file:read` | `{ path }` |
| `file:search` | `{ query, includeGlob?, excludeGlob?, caseSensitive?, regex?, maxResults? }` |
| `file:write` | `{ path, content, encoding? }` |
| `file:change` | `{ path, revision, edits: TextEdit[] }` |
| `file:create` | `{ path, type: 'file'\|'directory', content? }` |
| `file:rename` | `{ from, to }` |
| `file:delete` | `{ path, recursive? }` |
| `terminal:create` | `{ terminalId, cols, rows, cwd?, shell?, name?, shared? }` |
| `terminal:input` | `{ terminalId, data }` |
| `terminal:resize` | `{ terminalId, cols, rows }` |
| `terminal:kill` | `{ terminalId, signal? }` |
| `command:run` | `{ commandId, command, cwd?, timeoutMs? }` |
| `notepad:update` | `{ workspaceId, content, version, updatedBy }` |
| `voice:join` | `{ workspaceId }` |
| `voice:leave` | `{ workspaceId }` |
| `voice:offer` | `{ targetConnectionId, sdp }` |
| `voice:answer` | `{ targetConnectionId, sdp }` |
| `voice:ice` | `{ targetConnectionId, candidate: IceCandidate }` |
| `voice:mute` | `{ isMuted }` |
| `voice:participants` | `{ workspaceId }` |
| `workspace:stop` | `{ workspaceId, hibernate? }` |
| `workspace:resume` | `{ workspaceId }` |
| `workspace:status` | `{ workspaceId }` |
| `assist:request` | `{ requestId, kind, file: {path, language}, content, cursor: {line, col}, selection?, errorText?, model?, level? }` |
| `assist:cancel` | `{ requestId }` |
| `vcs:status` | `{ workspaceId }` |
| `vcs:diff` | `{ workspaceId, path, staged? }` |
| `vcs:stage` | `{ workspaceId, paths: string[] }` |
| `vcs:unstage` | `{ workspaceId, paths: string[] }` |
| `vcs:commit` | `{ workspaceId, message }` |
| `vcs:branches` | `{ workspaceId }` |
| `vcs:checkout` | `{ workspaceId, branch, create? }` |
| `vcs:push` | `{ workspaceId, remote?, branch? }` |

## 4. Server → client events (48)

Payload types: `ServerPayloads` in `packages/contract/src/events/socket.ts`.

| Event | Payload |
| ----- | ------- |
| `workspace:joined` | `{ workspaceId, connectionId, you: ActorRef, presence: Presence[], locks: FileLock[], notepad: NotepadState, state: WorkspaceState }` |
| `workspace:left` | `{ workspaceId, reason: LeaveReason }` |
| `presence:list` | `{ workspaceId, presence: Presence[] }` |
| `presence:joined` | `{ workspaceId, presence: Presence }` |
| `presence:left` | `{ workspaceId, userId, connectionId, reason }` |
| `cursor:update` | `{ userId, username, connectionId, path, position }` |
| `selection:update` | `{ userId, username, connectionId, path, selection }` |
| `typing:update` | `{ userId, username, connectionId, path, isTyping }` |
| `file:opened` | `{ path, lock: FileLock }` |
| `file:closed` | `{ path, userId, connectionId }` |
| `file:locked` | `{ path, lockedBy: ActorRef, acquiredAt, message }` |
| `file:unlocked` | `{ path, userId, connectionId }` |
| `file:locks` | `{ workspaceId, locks: FileLock[] }` |
| `file:tree` | `{ root, nodes: FileNode[], truncated? }` |
| `file:search:results` | `{ query, results: SearchMatch[], truncated, durationMs }` |
| `file:content` | `{ path, content, encoding, size, mimeType, revision }` |
| `file:created` | `{ path, type, size, createdBy: ActorRef }` |
| `file:written` | `{ path, size, revision, writtenBy: ActorRef }` |
| `file:renamed` | `{ from, to, renamedBy: ActorRef }` |
| `file:deleted` | `{ path, type, deletedBy: ActorRef }` |
| `file:changed` | `{ path, revision, edits: TextEdit[], userId, connectionId }` |
| `file:error` | `{ operation, path \| null, code, message }` |
| `terminal:created` | `{ terminalId, cwd, cols, rows, name?, shared? }` |
| `terminal:output` | `{ terminalId, stream: 'stdout'\|'stderr', data, seq }` |
| `terminal:exit` | `{ terminalId, exitCode, signal \| null }` |
| `terminal:cwd` | `{ terminalId, cwd }` |
| `command:result` | `{ commandId, command, exitCode, stdout, stderr, cwd, durationMs }` |
| `notepad:update` | `{ workspaceId, content, version, updatedBy }` |
| `voice:joined` | `{ workspaceId, participant: VoiceParticipant }` |
| `voice:left` | `{ workspaceId, connectionId, userId }` |
| `voice:offer` | `{ fromConnectionId, fromUserId, fromUsername, sdp }` |
| `voice:answer` | `{ fromConnectionId, fromUserId, fromUsername, sdp }` |
| `voice:ice` | `{ fromConnectionId, candidate }` |
| `voice:mute` | `{ connectionId, userId, isMuted }` |
| `voice:participants` | `{ workspaceId, participants: VoiceParticipant[], iceServers?: IceServer[] }` |
| `workspace:status` | `{ workspaceId, state: WorkspaceState, previewUrl \| null, updatedAt, actedBy?: ActorRef }` |
| `workspace:error` | `{ workspaceId, code, message, event?, retryable? }` |
| `assist:chunk` | `{ requestId, text }` |
| `assist:done` | `{ requestId, usage: {promptTokens, completionTokens, costUsd}, model }` |
| `assist:error` | `{ requestId, code, message }` |
| `vcs:status` | `{ workspaceId, repository, branch \| null, upstream \| null, ahead, behind, unborn, staged: VcsChange[], unstaged: VcsChange[], untracked: VcsChange[], truncated, durationMs }` |
| `vcs:diff` | `{ workspaceId, path, staged, diff, binary, truncated }` |
| `vcs:branches` | `{ workspaceId, branches: VcsBranch[], current \| null }` |
| `vcs:committed` | `{ workspaceId, sha, subject, author, authorSource, filesChanged, by: ActorRef }` |
| `vcs:pushed` | `{ workspaceId, remote, branch, remoteRef, sha, forced, scanned, by: ActorRef }` |
| `vcs:changed` | `{ workspaceId, operation: VcsOperation, by: ActorRef }` |
| `vcs:error` | `{ operation, code, message, findings?: VcsSecretFinding[], retryable }` |
| `error` | `{ code, message, event?, retryable }` |

---

## 5. The two drifts this contract fixes

### `exitCode`, everywhere, required

The old protocol emitted the exit code under three different names in three places:

| Where | Field |
| ----- | ----- |
| server `command-result` | `code` |
| server `container-exec-result` | `code` |
| frontend `ExecutionResult` | `run.code` |

Nothing type-checked the gap, because the emitters were untyped object literals
and the consumer was a type nobody assigned to. The contract uses **`exitCode:
number`** on `command:result` and `terminal:exit`, and it is **required** — an
absent exit code is falsy, and every UI that branches on `!result.code` renders
a missing one as a success.

`terminal:exit` reports `exitCode: -1` with a non-null `signal` when a process
was killed rather than exiting. It never omits the field.

### The notepad update is an object

The old `note-update` carried a bare `content` string in each direction:

```js
// src/sockets/collaborationHandlers.js (old Node server)
socket.on('note-update', async (data) => {
  const { content } = data;
  socket.to(socket.currentRoom).emit('note-update', { content, userId, username, timestamp });
  // …debounced 2s write of `content` to the project row
});
```

There is no version, so two people typing is last-writer-wins with a 2-second
debounce in front of it — and a client that lost has no way to find out. There is
no workspace id either, so the frame is only interpretable in the context of the
socket's current room.

The contract's payload is **`{ workspaceId, content, version, updatedBy }`** in
**both** directions. `version` is the version this update is based on, plus one;
a server holding a version greater than or equal to the incoming one rejects the
write with `file:error` rather than silently overwriting. The same shape both
ways means a client can compare what it sent with what came back.

---

## 6. Versioning

`CONTRACT_VERSION` is `1`.

**Minor (no bump):** adding an event; adding an *optional* payload field.
**Bump:** removing or renaming an event; adding a required field; changing a
field's type or meaning.

Both sides bump together — the TypeScript `CONTRACT_VERSION` and the Go
`ContractVersion` are compared by `pnpm check:contract`, so they cannot diverge
without failing CI.

## 7. Keeping the two implementations in sync

```
packages/contract/src/events/socket.ts   ─┐
packages/contract/src/events/stream.ts   ─┤
                                          ├─▶ scripts/check-contract-sync.ts
apps/hub/internal/contract/events.go     ─┘         (pnpm check:contract)
```

The script reads the **built** package (`dist`), because dist is what consumers
load, and regexes the Go constants out of `events.go`. It compares three sets in
both directions, checks that every Go constant is also listed in the matching
`[]string` slice, and compares the two version numbers. Any difference prints
the offending name and exits non-zero.
