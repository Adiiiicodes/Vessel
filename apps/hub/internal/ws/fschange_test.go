package ws

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/doc"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/locks"
)

// ─── fakes ───────────────────────────────────────────────────────────────────

// docFiles is internal/fs' Service with a string for a container.
type docFiles struct {
	mu       sync.Mutex
	content  string
	revision int64
	written  []string
}

func (f *docFiles) ListTree(context.Context, string, string, int) (*fs.Tree, error) {
	return &fs.Tree{Root: "", Nodes: nil}, nil
}

func (f *docFiles) ReadFile(_ context.Context, _, path string) (*fs.Content, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return &fs.Content{
		Path: path, Content: f.content, Encoding: "utf8",
		Size: int64(len(f.content)), MimeType: "text/plain", Revision: f.revision,
	}, nil
}

func (f *docFiles) WriteFile(_ context.Context, _, path, content, _ string) (*fs.WriteResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.content = content
	f.written = append(f.written, content)
	f.revision += 1000
	return &fs.WriteResult{Path: path, Type: "file", Size: int64(len(content)), Revision: f.revision}, nil
}

func (f *docFiles) OverwriteFile(_ context.Context, _, _, content string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.content = content
	f.written = append(f.written, content)
	return int64(len(content)), nil
}

func (f *docFiles) Create(context.Context, string, string, string, string) (*fs.WriteResult, error) {
	return &fs.WriteResult{}, nil
}

func (f *docFiles) Rename(_ context.Context, _, from, to string) (string, string, error) {
	return from, to, nil
}

func (f *docFiles) Delete(_ context.Context, _, path string, _ bool) (string, string, error) {
	return path, "file", nil
}

func (f *docFiles) disk() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.content
}

// docLocks answers Holder with whatever the test put in it. Acquire always
// grants, because these tests are about `file:change` and T068's own suite is
// where the lock rules live.
type docLocks struct{ holder *locks.Lock }

func (l docLocks) Acquire(_ context.Context, workspaceID, path, userID, username, connectionID string) (locks.Outcome, error) {
	return locks.Outcome{Granted: true, Lock: locks.Lock{
		WorkspaceID: workspaceID, Path: path, UserID: userID,
		Username: username, ConnectionID: connectionID, AcquiredAt: time.Now(),
	}}, nil
}

func (l docLocks) Release(context.Context, string, string, string) (*locks.Lock, error) {
	return nil, nil
}

func (l docLocks) List(context.Context, string) ([]locks.Lock, error) { return nil, nil }

func (l docLocks) Holder(context.Context, string, string) (*locks.Lock, error) {
	return l.holder, nil
}

func (l docLocks) Touch(context.Context, string, string, string) error { return nil }

// ─── harness ─────────────────────────────────────────────────────────────────

const changePath = "app/page.tsx"

func docHarness(t *testing.T, files *docFiles, held *locks.Lock) *harness {
	t.Helper()
	return newHarness(t,
		fakeDir{
			names: map[string]string{"u1": "alice", "u2": "bob"},
			allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		},
		map[string]string{"tok-a": "u1", "tok-b": "u2"},
		func(h *Handler) {
			h.Files = files
			h.Docs = doc.New(doc.Options{Files: files, Debounce: time.Hour})
			h.Locks = docLocks{holder: held}
		})
}

// join dials, joins ws-1 and returns the peer, having consumed the join frame.
func (hs *harness) join(token string) *peer {
	hs.t.Helper()
	p, err := hs.dial("?token="+token, nil)
	if err != nil {
		hs.t.Fatalf("dial %s: %v", token, err)
	}
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	if event, _ := p.next(); event != contract.ServerWorkspaceJoined {
		hs.t.Fatalf("first frame was %q, want %q", event, contract.ServerWorkspaceJoined)
	}
	return p
}

func readRevision(t *testing.T, payload json.RawMessage) int64 {
	t.Helper()
	var p struct {
		Content  string `json:"content"`
		Revision int64  `json:"revision"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		t.Fatalf("file:content is not the contract's shape: %v", err)
	}
	return p.Revision
}

// openFile does what a browser does when a tab opens: take the lock, then ask
// for the bytes. Returns the revision the hub answered with.
func (p *peer) openFile(t *testing.T, path string) int64 {
	t.Helper()
	p.send(contract.ClientFileOpen, `{"path":"`+path+`"}`)
	p.send(contract.ClientFileRead, `{"path":"`+path+`"}`)
	return readRevision(t, p.until(contract.ServerFileContent))
}

func changeFrame(path string, revision int64, line, column int, text string) string {
	pos := `{"line":` + strconv.Itoa(line) + `,"column":` + strconv.Itoa(column) + `}`
	return `{"path":"` + path + `","revision":` + strconv.FormatInt(revision, 10) +
		`,"edits":[{"start":` + pos + `,"end":` + pos + `,"text":"` + text + `"}]}`
}

// ─── tests ───────────────────────────────────────────────────────────────────

// THE EVENT M3 EXITED WITHOUT. One person types, the other person's editor is
// told, and the person who typed is NOT — the client has no "was this mine"
// guard, so an echo would apply the author's own keystroke twice.
func TestAChangeReachesTheRoomAndNeverTheSender(t *testing.T) {
	t.Parallel()
	files := &docFiles{content: "const x = 1;\n", revision: 1787772523000}
	hs := docHarness(t, files, nil)

	alice := hs.join("tok-a")
	bob := hs.join("tok-b")
	revision := alice.openFile(t, changePath)

	alice.send(contract.ClientFileChange, changeFrame(changePath, revision, 1, 7, "y"))

	payload := bob.until(contract.ServerFileChanged)
	var got struct {
		Path     string     `json:"path"`
		Revision int64      `json:"revision"`
		Edits    []doc.Edit `json:"edits"`
		UserID   string     `json:"userId"`
		ConnID   string     `json:"connectionId"`
	}
	if err := json.Unmarshal(payload, &got); err != nil {
		t.Fatalf("file:changed is not the contract's shape: %v", err)
	}
	if got.Path != changePath || got.Revision != revision+1 {
		t.Fatalf("file:changed carried %s@%d, want %s@%d", got.Path, got.Revision, changePath, revision+1)
	}
	if len(got.Edits) != 1 || got.Edits[0].Text != "y" || got.Edits[0].Start.Column != 7 {
		t.Fatalf("the edits were not relayed as sent: %+v", got.Edits)
	}
	if got.UserID != "u1" || got.ConnID == "" {
		t.Fatalf("file:changed must name the author: %+v", got)
	}

	// THE EXCLUSION, ASSERTED. A frame sent after the change must be the next
	// thing alice reads: `file:change` is handled on the read loop, so an echo
	// would already be queued ahead of this reply.
	alice.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	if event, _ := alice.next(); event != contract.ServerPresenceList {
		t.Fatalf("alice's next frame was %q — the sender was included in its own broadcast", event)
	}
}

// The second person to open the file gets what the first person has TYPED,
// which is the reason the buffer exists at all.
func TestAReadAfterAChangeServesTheBuffer(t *testing.T) {
	t.Parallel()
	files := &docFiles{content: "const x = 1;\n", revision: 1787772523000}
	hs := docHarness(t, files, nil)

	alice := hs.join("tok-a")
	bob := hs.join("tok-b")
	revision := alice.openFile(t, changePath)
	alice.send(contract.ClientFileChange, changeFrame(changePath, revision, 1, 7, "y"))
	bob.until(contract.ServerFileChanged)

	bob.send(contract.ClientFileRead, `{"path":"`+changePath+`"}`)
	var content struct {
		Content  string `json:"content"`
		Revision int64  `json:"revision"`
		Size     int64  `json:"size"`
	}
	if err := json.Unmarshal(bob.until(contract.ServerFileContent), &content); err != nil {
		t.Fatalf("file:content is not the contract's shape: %v", err)
	}
	if content.Content != "const yx = 1;\n" {
		t.Fatalf("bob was served %q — that is the file on DISK, not the buffer", content.Content)
	}
	if content.Revision != revision+1 {
		t.Fatalf("bob was served revision %d, want %d", content.Revision, revision+1)
	}
	if files.disk() != "const x = 1;\n" {
		t.Fatalf("the container was written before the debounce fired: %q", files.disk())
	}
}

// Somebody else holds the lock. Typing into a file you may not save has to be
// refused for the same reason saving it is, and the refusal names the holder so
// the UI can say who.
func TestAChangeFromSomebodyWhoIsNotTheHolderIsRefused(t *testing.T) {
	t.Parallel()
	files := &docFiles{content: "const x = 1;\n", revision: 1787772523000}
	hs := docHarness(t, files, &locks.Lock{
		WorkspaceID: "ws-1", Path: changePath, UserID: "u1",
		Username: "alice", ConnectionID: "conn-a", AcquiredAt: time.Now(),
	})

	bob := hs.join("tok-b")
	bob.send(contract.ClientFileChange, changeFrame(changePath, 1787772523000, 1, 1, "b"))

	var e struct {
		Operation string  `json:"operation"`
		Path      *string `json:"path"`
		Code      string  `json:"code"`
		Message   string  `json:"message"`
	}
	if err := json.Unmarshal(bob.until(contract.ServerFileError), &e); err != nil {
		t.Fatalf("file:error is not the contract's shape: %v", err)
	}
	if e.Code != codeLocked {
		t.Fatalf("code %q, want %q", e.Code, codeLocked)
	}
	if !strings.Contains(e.Message, "alice") {
		t.Fatalf("the refusal does not name the holder: %q", e.Message)
	}
	if e.Path == nil || *e.Path != changePath {
		t.Fatalf("the refusal does not name the path: %+v", e.Path)
	}
	if files.disk() != "const x = 1;\n" {
		t.Fatalf("a refused change reached the container: %q", files.disk())
	}
}

// A client that is behind is handed the document it is behind, on the event its
// editor already uses to adopt a revision. The notepad's rule (T071), applied to
// a file.
func TestAStaleChangeIsAnsweredWithTheCurrentDocument(t *testing.T) {
	t.Parallel()
	files := &docFiles{content: "const x = 1;\n", revision: 1787772523000}
	hs := docHarness(t, files, nil)

	alice := hs.join("tok-a")
	revision := alice.openFile(t, changePath)
	alice.send(contract.ClientFileChange, changeFrame(changePath, revision, 1, 7, "y"))

	// A revision from nowhere — the shape of a client that reconnected and kept
	// the number it had before.
	alice.send(contract.ClientFileChange, changeFrame(changePath, 42, 1, 1, "z"))

	var e struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(alice.until(contract.ServerFileError), &e); err != nil {
		t.Fatalf("file:error is not the contract's shape: %v", err)
	}
	if e.Code != codeVersionConflict {
		t.Fatalf("code %q, want %q", e.Code, codeVersionConflict)
	}

	var content struct {
		Content  string `json:"content"`
		Revision int64  `json:"revision"`
	}
	if err := json.Unmarshal(alice.until(contract.ServerFileContent), &content); err != nil {
		t.Fatalf("the refusal was not followed by the current document: %v", err)
	}
	if content.Content != "const yx = 1;\n" || content.Revision != revision+1 {
		t.Fatalf("the rebase payload was %q@%d, want %q@%d",
			content.Content, content.Revision, "const yx = 1;\n", revision+1)
	}

	// And having been handed it, the retry is accepted.
	alice.send(contract.ClientFileChange, changeFrame(changePath, content.Revision, 1, 1, "z"))
	alice.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	if event, _ := alice.next(); event != contract.ServerPresenceList {
		t.Fatalf("the rebased change was answered %q, not accepted silently", event)
	}
}

// An empty edit list is a client bug, not a no-op: answering it with a broadcast
// would advance a revision for an edit that never happened.
func TestAChangeWithNoEditsIsRefused(t *testing.T) {
	t.Parallel()
	files := &docFiles{content: "x", revision: 1}
	hs := docHarness(t, files, nil)

	alice := hs.join("tok-a")
	alice.send(contract.ClientFileChange, `{"path":"`+changePath+`","revision":1,"edits":[]}`)
	event, payload := alice.next()
	if event != contract.ServerError {
		t.Fatalf("frame was %q, want %q", event, contract.ServerError)
	}
	var e struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(payload, &e)
	if e.Code != hub.CodeInvalidPayload {
		t.Fatalf("code %q, want %q", e.Code, hub.CodeInvalidPayload)
	}
}

// A hub with no document store answers honestly rather than dropping the frame.
func TestAChangeWithoutADocStoreIsNotImplemented(t *testing.T) {
	t.Parallel()
	files := &docFiles{content: "x", revision: 1}
	hs := newHarness(t,
		fakeDir{
			names: map[string]string{"u1": "alice"},
			allow: map[string]bool{"ws-1|u1": true},
		},
		map[string]string{"tok-a": "u1"},
		func(h *Handler) { h.Files = files })

	alice := hs.join("tok-a")
	alice.send(contract.ClientFileChange, changeFrame(changePath, 1, 1, 1, "y"))
	event, payload := alice.next()
	if event != contract.ServerError {
		t.Fatalf("frame was %q, want %q", event, contract.ServerError)
	}
	var e struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(payload, &e)
	if e.Code != hub.CodeNotImplemented {
		t.Fatalf("code %q, want %q", e.Code, hub.CodeNotImplemented)
	}
}
