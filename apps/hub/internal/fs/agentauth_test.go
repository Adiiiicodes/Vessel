package fs

import (
	"encoding/base64"
	"testing"
)

// The same vector as apps/api/src/utils/agent-auth.util.test.ts. If the two
// disagree, every agent call the hub makes is a 401.
func TestAgentAuthMatchesTheAPI(t *testing.T) {
	old := AgentSecret
	defer func() { AgentSecret = old }()

	AgentSecret = "test-secret"
	got := Target{WorkspaceID: "11111111-1111-4111-8111-111111111111"}.AgentAuth()
	want := "Basic " + base64.StdEncoding.EncodeToString(
		[]byte("opencode:b6cb1d49cf1123f36515536eaa474ddf761719dc869bc7d48539ed3ac3193950"))
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}

	AgentSecret = ""
	if a := (Target{WorkspaceID: "x"}).AgentAuth(); a != "" {
		t.Fatalf("no secret must mean no header, got %q", a)
	}
}
