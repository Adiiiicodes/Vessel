package fs

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strings"
	"sync"
)

// agentEntry is one row of the agent's `GET /file` listing.
//
// The shape is the one packages/astra/src/server/vessel-workspace-routes.ts
// returns, kept from the previous agent so this decoder did not change:
// `{ name, path, absolute, type, ignored }`, where `path` is relative to the
// `directory` query parameter and a directory's path carries a trailing
// separator.
type agentEntry struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	Absolute string `json:"absolute"`
	Type     string `json:"type"`
	Ignored  bool   `json:"ignored"`
}

// agentContent is the agent's `GET /file/content` reply.
type agentContent struct {
	Type     string `json:"type"` // "text" | "binary"
	Content  string `json:"content"`
	Encoding string `json:"encoding,omitempty"` // "base64" for binary
	MimeType string `json:"mimeType,omitempty"`
}

// agentURL builds one request to the agent.
//
// `directory=/app` IS SENT ON EVERY REQUEST. The agent scopes a request by this
// parameter and falls back to its own working directory without it. That is
// /app today (sandbox/base/agent-server.sh), so the parameter is belt and
// braces; under the previous agent the working directory was the agent's own
// source tree, and a request without it answered `package.json` with the
// agent's manifest — a wrong answer that looks exactly like a right one. Naming
// the root keeps the answer independent of where the agent was started.
func (s *Service) agentURL(target Target, route string, q url.Values) string {
	q.Set("directory", Root)
	return fmt.Sprintf("http://%s:%d%s?%s", target.IP, s.opt.AgentPort, route, q.Encode())
}

// agentGet performs one request and decodes it.
//
// A transport failure is wrapped in transportError, which is what makes the
// caller fall back to `docker exec`; an HTTP status is NOT, because a status is
// the agent answering.
func (s *Service) agentGet(ctx context.Context, target Target, route string, q url.Values, out any) error {
	if target.IP == "" {
		return &transportError{err: errors.New("no container address for the agent")}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.agentURL(target, route, q), nil)
	if err != nil {
		return err
	}
	target.SetAgentAuth(req.Header)
	resp, err := s.http.Do(req)
	if err != nil {
		return &transportError{err: err}
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
		_ = resp.Body.Close()
	}()

	switch {
	case resp.StatusCode == http.StatusNotFound:
		return ErrNotFound
	case resp.StatusCode >= 500:
		// A 5xx is the agent failing, not refusing. Treated as unreachable so
		// the exec path answers instead of the client seeing a blank tree.
		return &transportError{err: fmt.Errorf("agent %s: %s", route, resp.Status)}
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("agent %s: %s", route, resp.Status)
	}

	// Bounded: the agent is inside a container a user's code runs in, and an
	// unbounded decode is an allocation that code could choose the size of.
	body := io.LimitReader(resp.Body, 32<<20)
	return json.NewDecoder(body).Decode(out)
}

// agentList lists ONE directory level.
func (s *Service) agentList(ctx context.Context, target Target, rel string) ([]agentEntry, error) {
	q := url.Values{}
	if rel == "" {
		q.Set("path", ".")
	} else {
		q.Set("path", rel)
	}
	var entries []agentEntry
	if err := s.agentGet(ctx, target, "/file", q, &entries); err != nil {
		return nil, err
	}
	return entries, nil
}

// treeViaAgent walks the workspace one directory at a time.
//
// THE AGENT HAS NO RECURSIVE LISTING. `GET /file` is a single `readdir`
// (packages/astra/src/server/vessel-workspace-routes.ts), so a tree is N
// requests. That is affordable only because the exclusion list is
// applied BEFORE descending: node_modules is one skipped name rather than
// forty thousand entries, and a `web-blank` workspace is a couple of dozen
// requests. Without the exclusions this design would be unusable, which is the
// same reason the API's `find` script uses `-prune` rather than `-not -path`.
//
// Breadth-first, one level at a time, with the level's directories fetched
// concurrently: depth is what costs latency here, not fan-out.
func (s *Service) treeViaAgent(ctx context.Context, target Target, rel string, depth int) (*Tree, error) {
	rootRel, _, err := CleanPath(rel)
	if err != nil {
		return nil, err
	}

	byPath := map[string]*Node{}
	order := []*Node{}
	frontier := []string{rootRel}
	truncated := false

	for level := 0; level < depth && len(frontier) > 0 && !truncated; level++ {
		results, err := s.listConcurrently(ctx, target, frontier)
		if err != nil {
			return nil, err
		}

		var next []string
		for _, dir := range frontier {
			for _, e := range results[dir] {
				if IsExcluded(e.Name) {
					continue
				}
				p := path.Clean(strings.TrimSuffix(e.Path, "/"))
				if p == "." || p == "" {
					continue
				}
				if len(order) >= TreeEntryCap {
					truncated = true
					break
				}
				n := &Node{Path: p, Name: e.Name, Type: e.Type}
				byPath[p] = n
				order = append(order, n)
				if e.Type == "directory" {
					next = append(next, p)
				}
			}
			if truncated {
				break
			}
		}
		frontier = next
	}
	// A frontier left over at the depth cap means real entries were not walked.
	if !truncated && len(frontier) > 0 {
		truncated = true
	}

	return &Tree{
		Root:      Root,
		Nodes:     assemble(rootRel, order, byPath),
		Truncated: truncated,
		Source:    SourceAgent,
	}, nil
}

// listConcurrently fetches one BFS level.
//
// EIGHT AT A TIME. The agent is a single Node process also running the user's
// agent session, and the point of the bound is that a tree listing must not be
// able to saturate it — one workspace's file picker is not more important than
// the terminal in the tab next to it.
func (s *Service) listConcurrently(ctx context.Context, target Target, dirs []string) (map[string][]agentEntry, error) {
	const workers = 8

	var (
		mu      sync.Mutex
		out     = make(map[string][]agentEntry, len(dirs))
		firstEr error
		wg      sync.WaitGroup
		sem     = make(chan struct{}, workers)
	)
	for _, dir := range dirs {
		wg.Add(1)
		go func(dir string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			entries, err := s.agentList(ctx, target, dir)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				// A directory that vanished mid-walk (a build deleting its own
				// output) is not a failed listing. A TRANSPORT failure is,
				// because it means the rest of the tree is missing too.
				if isUnreachable(err) && firstEr == nil {
					firstEr = err
				}
				return
			}
			out[dir] = entries
		}(dir)
	}
	wg.Wait()
	if firstEr != nil {
		return nil, firstEr
	}
	return out, nil
}

// assemble turns a flat list into the contract's nested FileNode[].
//
// Parents are guaranteed present before children (breadth-first for the agent
// walk; the exec walk sorts for the same reason), so an entry whose parent is
// missing was excluded — and its children go with it rather than being promoted
// to the root, which is how a tree ends up showing `node_modules/foo` as a
// top-level folder.
func assemble(rootRel string, order []*Node, byPath map[string]*Node) []*Node {
	roots := []*Node{}
	for _, n := range order {
		parent := path.Dir(n.Path)
		if parent == "." {
			parent = ""
		}
		if parent == rootRel {
			roots = append(roots, n)
			continue
		}
		p, ok := byPath[parent]
		if !ok {
			continue
		}
		p.Children = append(p.Children, n)
	}
	sortNodes(roots)
	for _, n := range byPath {
		sortNodes(n.Children)
	}
	return roots
}

// sortNodes puts directories first, then names, which is what every file tree
// in every editor does and therefore what a client should not have to redo.
func sortNodes(ns []*Node) {
	sort.Slice(ns, func(i, j int) bool {
		if (ns[i].Type == "directory") != (ns[j].Type == "directory") {
			return ns[i].Type == "directory"
		}
		return ns[i].Name < ns[j].Name
	})
}

// readViaAgent reads a file over the agent's `/file/content`.
//
// NOT THE DEFAULT, and the package comment says why: the previous agent's
// handler ended in `.trim()`, so text came back without its leading and trailing
// whitespace. The current agent returns the bytes as they are on disk; the
// default has not been revisited. Reachable through HUB_FS_READ_SOURCE=agent and
// as the fallback when docker is unusable, and in both cases the caller has been
// told.
func (s *Service) readViaAgent(ctx context.Context, target Target, rel string) (*Content, error) {
	q := url.Values{}
	q.Set("path", rel)

	var got agentContent
	if err := s.agentGet(ctx, target, "/file/content", q, &got); err != nil {
		return nil, err
	}

	c := &Content{Path: rel, MimeType: got.MimeType, Source: SourceAgent}
	if got.Type == "binary" || got.Encoding == "base64" {
		c.Content = got.Content
		c.Encoding = "base64"
		if raw, err := base64.StdEncoding.DecodeString(got.Content); err == nil {
			c.Size = int64(len(raw))
		}
		if c.Size > ImageContentCap {
			return nil, &TooLargeError{Path: rel, Size: c.Size, Limit: ImageContentCap}
		}
	} else {
		c.Content = got.Content
		c.Encoding = "utf8"
		c.Size = int64(len(got.Content))
		if c.Size > TextContentCap {
			return nil, &TooLargeError{Path: rel, Size: c.Size, Limit: TextContentCap}
		}
	}
	if c.MimeType == "" {
		c.MimeType = mimeOf(rel, c.Encoding == "base64")
	}
	// REVISION 0, honestly. The contract's `revision` orders edits, and the
	// agent reply carries no mtime and no size to derive one from. The exec path
	// uses the file's modification time; this path cannot, and returning a
	// made-up number would be worse than returning the one that means "unknown".
	c.Revision = 0
	// The agent's own "file does not exist" answer is an EMPTY 200, not a 404
	// (see its `content` handler: `if (!existsSafe) return { content: "" }`), so
	// a missing file is indistinguishable from an empty one on this path. Called
	// out here because it is a behavioural difference from the exec path, which
	// stats first and reports ErrNotFound.
	return c, nil
}
