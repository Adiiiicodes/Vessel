package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/search"
)

// Searcher is internal/search's Service, as an interface — the same reason
// FileReader and LockManager are: this handler's rules are about FRAMES, and
// testing them should not need a docker daemon.
type Searcher interface {
	Search(ctx context.Context, workspaceID string, req search.Request) (*search.Results, error)
}

// searchTimeout bounds one search.
//
// Shorter than fileOpTimeout's 60 s on purpose. A read is a thing the user is
// blocked on and will wait for; a search is a thing they will retype. Thirty
// seconds is already twice the in-container backstop's worst case on a template
// workspace, and a search that has not answered by then is one the user has
// already given up on and re-issued with a longer query.
const searchTimeout = 30 * time.Second

// searchRequestPayload is the contract's `file:search`.
type searchRequestPayload struct {
	Query         string `json:"query"`
	IncludeGlob   string `json:"includeGlob"`
	ExcludeGlob   string `json:"excludeGlob"`
	CaseSensitive bool   `json:"caseSensitive"`
	Regex         bool   `json:"regex"`
	MaxResults    int    `json:"maxResults"`
}

// searchResultsPayload is the contract's `file:search:results`.
type searchResultsPayload struct {
	Query      string         `json:"query"`
	Results    []search.Match `json:"results"`
	Truncated  bool           `json:"truncated"`
	DurationMs int64          `json:"durationMs"`
}

// handleSearch serves `file:search`.
//
// ROOM-AUTHORISED LIKE THE FILE EVENTS AND ANSWERED TO THE REQUESTER ONLY. The
// membership check is `WorkspaceOf`, exactly as `fileGate` does it — a client
// that has joined a workspace may search it, and one that has not may not, with
// no per-event re-resolution (socket-contract §1 rule 4). The reply is a
// `SendTo` and not a broadcast because a result set is the answer to a question
// ONE person asked: every peer in the room would receive a payload it did not
// request and could not tell apart from its own, and a shared search box is not
// a feature anybody asked for.
func (h *Handler) handleSearch(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return
	}
	if h.Search == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"workspace search is not configured on this hub", env.Event, false))
		return
	}

	var p searchRequestPayload
	if err := json.Unmarshal(env.Payload, &p); err != nil || strings.TrimSpace(p.Query) == "" {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "query is required", env.Event, false))
		return
	}

	// DETACHED FROM THE READ LOOP, for the same reason `file:tree` is: a search
	// is a `docker exec` into a container that may be mid-build, and running it
	// inline would stop this connection reading its own cursor updates for the
	// duration. The context is deliberately not the connection's, so a client
	// that navigates away mid-search does not leave a half-run ripgrep behind —
	// its reply simply reaches nobody.
	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), searchTimeout)
	go func() {
		defer cancel()
		h.runSearch(opCtx, c, workspaceID, p, log)
	}()
}

func (h *Handler) runSearch(ctx context.Context, c *hub.Client, workspaceID string, p searchRequestPayload, log *slog.Logger) {
	res, err := h.Search.Search(ctx, workspaceID, search.Request{
		Query:         p.Query,
		IncludeGlob:   p.IncludeGlob,
		ExcludeGlob:   p.ExcludeGlob,
		CaseSensitive: p.CaseSensitive,
		Regex:         p.Regex,
		MaxResults:    p.MaxResults,
	})
	if err != nil {
		log.Warn("file:search failed", "err", err, "workspace_id", workspaceID, "query", p.Query)
		h.Hub.SendTo(ctx, c, searchErrorFrame(err))
		return
	}

	// `results: []`, NEVER `results: null`. Go marshals a nil slice as null and
	// a client doing `results.map(…)` on it throws — a search that found nothing
	// would blank the view rather than say "no results".
	matches := res.Matches
	if matches == nil {
		matches = []search.Match{}
	}

	log.Info("file:search served", "workspace_id", workspaceID, "query", p.Query,
		"results", len(matches), "truncated", res.Truncated, "source", res.Source,
		"reason", res.Reason, "duration_ms", res.DurationMS)

	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerFileSearchResults, searchResultsPayload{
		Query:      res.Query,
		Results:    matches,
		Truncated:  res.Truncated,
		DurationMs: res.DurationMS,
	}))
}

// codeInvalidPattern is a query ripgrep would not compile, or one this hub
// refused before it got there (empty, or over the length cap). Its own code
// rather than `internal` because it is the one search failure the USER caused
// and can fix, and a search box should say so next to itself rather than
// raising an error banner.
const codeInvalidPattern = "invalid_pattern"

// searchErrorFrame turns a search failure into `file:error`.
//
// REUSING `file:error` rather than inventing `file:search:error`. A client
// already has one place where a filesystem operation's refusal arrives and the
// payload carries the `operation` that failed, so the search view branches on a
// field it already receives instead of on a second event with its own shape.
//
// `path` is null, which is what the contract's `string | null` is for: a search
// names no single file, exactly as `tree` does not. The query is in the message,
// where a human reading a log will look for it.
func searchErrorFrame(err error) []byte {
	code := codeInternal
	var bad *search.BadPatternError
	switch {
	case errors.As(err, &bad):
		code = codeInvalidPattern
	case errors.Is(err, search.ErrEmptyQuery), errors.Is(err, search.ErrQueryTooLong):
		code = codeInvalidPattern
	}
	return hub.MustFrame(contract.ServerFileError, fileErrorPayload{
		Operation: "search",
		Path:      nil,
		Code:      code,
		Message:   err.Error(),
	})
}
