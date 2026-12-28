package fs

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
)

// AgentSecret is INTERNAL_SHARED_SECRET, set once by hubd at boot.
//
// The in-container agent takes a per-workspace password, because every
// workspace shares one bridge and an open agent takes orders from any of them.
// The password is DERIVED — HMAC-SHA256(secret, "agent:"+workspaceID), hex —
// by the API when it launches the container and here when the hub calls it.
// The API's half is apps/api/src/utils/agent-auth.util.ts; the two are pinned
// to the same test vector.
//
// Empty disables it, and a container launched without a password ignores the
// header, so sending it is always safe.
var AgentSecret string

// AgentAuth is the Authorization header value for this workspace's agent, or
// "" when there is no secret.
func (t Target) AgentAuth() string {
	if AgentSecret == "" || t.WorkspaceID == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(AgentSecret))
	mac.Write([]byte("agent:" + t.WorkspaceID))
	pw := hex.EncodeToString(mac.Sum(nil))
	return "Basic " + base64.StdEncoding.EncodeToString([]byte("opencode:"+pw))
}

// SetAgentAuth adds the header to a request bound for this workspace's agent.
func (t Target) SetAgentAuth(h http.Header) {
	if a := t.AgentAuth(); a != "" {
		h.Set("Authorization", a)
	}
}
