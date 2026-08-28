package fs

import (
	"context"
	"net/url"
)

// THE TRANSPORT SEAM, EXPORTED FOR internal/search.
//
// Project-wide search is the same two transports as a read — the agent on :8000
// and `docker exec` — pointed at ripgrep instead of at `find` and `head`. It is
// its own package because its RULES are its own (which requests the agent can
// express, how a ripgrep match maps to the contract, where the cap falls), and
// because a package that owns the container's bytes should not also own the
// meaning of a match.
//
// What it needs from here is exactly three things: resolve a workspace to a
// container, GET from that container's agent, run argv inside it. Each is a
// one-line wrapper over the unexported method the tree and the read already use,
// so there is ONE container resolver, ONE agent client with its transport-error
// classification, and ONE `docker exec` with its daemon-error detection. A
// second copy of any of them would be a second place for the fallback rule to
// drift.

// ExecOutput is one finished in-container command. The exported twin of
// execResult, so a caller outside this package can tell "the command said no"
// (a non-zero ExitCode with err == nil) from "the transport failed" (a non-nil
// error that Unreachable reports true for) — which is the distinction the whole
// fallback rule turns on.
type ExecOutput struct {
	Stdout   []byte
	Stderr   []byte
	ExitCode int
}

// Resolve turns a workspace id into its container, through the same
// Redis → Postgres → `docker inspect` chain and the same 30-second cache the
// tree and the read use. Sharing the cache is the point: a search issued while
// the explorer is open costs no extra lookup.
func (s *Service) Resolve(ctx context.Context, workspaceID string) (Target, error) {
	return s.opt.Resolver.Resolve(ctx, workspaceID)
}

// AgentGetJSON performs one GET against the workspace agent and decodes the
// reply. `directory=/app` is set by this package and is not the caller's to
// forget — see agentURL for what its absence returns.
//
// A transport failure comes back as an error Unreachable reports true for; an
// HTTP status does not, because a status is the agent answering.
func (s *Service) AgentGetJSON(ctx context.Context, target Target, route string, q url.Values, out any) error {
	return s.agentGet(ctx, target, route, q, out)
}

// ExecIn runs argv inside the workspace container as the sandbox user. Every
// element is argv, never a shell string.
func (s *Service) ExecIn(ctx context.Context, target Target, argv ...string) (ExecOutput, error) {
	res, err := s.dockerExec(ctx, target, nil, argv...)
	return ExecOutput{Stdout: res.Stdout, Stderr: res.Stderr, ExitCode: res.ExitCode}, err
}

// TransportError marks err as a transport failure, so a caller outside this
// package can construct the condition the fallback rule turns on. It exists for
// TESTS — internal/search's fake backend has to be able to say "the agent
// refused the connection" without a container to refuse it — and the alternative
// was exporting the type, which would let anything claim the classification.
func TransportError(err error) error { return &transportError{err: err} }

// Unreachable reports whether err is a TRANSPORT failure — the peer could not be
// reached at all — rather than a peer that answered with a refusal. Callers fall
// back on true and surface the error on false.
func Unreachable(err error) bool { return isUnreachable(err) }
