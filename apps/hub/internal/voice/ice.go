package voice

import (
	"log/slog"
	"strings"
)

// DefaultSTUNURL is the STUN server every client is handed when nothing else is
// configured.
//
// Google's public STUN is what the source's frontend hardcoded and what the
// whole web defaults to. It is fine for what STUN does — telling a browser its
// own public address — and it is a third party the hub cannot rely on: it is
// used because a self-hosted STUN server for the one thing STUN does would be
// infrastructure with no return, and because a peer that cannot reach it fails
// over to TURN when TURN is configured.
const DefaultSTUNURL = "stun:stun.l.google.com:19302"

// ICEServer is one entry of the browser's RTCConfiguration.iceServers.
//
// The field names ARE the browser's: this value is handed to `new
// RTCPeerConnection({ iceServers })` unmodified, so renaming anything here
// breaks the only consumer there is. `urls` is an array even for a single URL —
// the browser accepts both, and one shape is one fewer thing for a client to
// branch on.
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// Servers builds the ICE configuration a joining client is handed.
//
// WHY THE HUB SERVES THIS AT ALL, rather than the frontend hardcoding it as the
// source did: STUN ONLY WORKS WHEN THE NAT COOPERATES. Two peers behind
// symmetric NAT — which is most corporate networks and a good deal of mobile
// carrier NAT — get a candidate pair that can never connect, and the call fails
// with no error anybody can see, because ICE just runs out of candidates. The
// answer is a TURN relay, and a TURN relay needs credentials, and credentials
// cannot be hardcoded in a frontend bundle. So the server has to hand them out,
// which means the server has to own the whole list.
//
// TURN is OPTIONAL and absent by default. A hub with no TURN_URL behaves exactly
// as the source did — STUN only — and says so at boot rather than leaving an
// operator to discover it from a user who cannot hear anybody.
//
// THE CREDENTIAL IS STATIC AND SHARED. Every authenticated client is handed the
// same TURN username and password, which is a relay anybody who can open a hub
// socket can use for as long as the credential lives. The right answer is the
// TURN REST scheme (RFC 5766 §10 / draft-uberti-behave-turn-rest): a
// time-limited username of `<expiry>:<user>` and an HMAC of it under a shared
// secret, minted per join. That is a change to whatever operates the TURN server
// as much as to this function, so it is written down here and in .agent/memory.md
// rather than half-done.
func Servers(turnURL, turnUsername, turnCredential string, log *slog.Logger) []ICEServer {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}

	servers := []ICEServer{{URLs: []string{DefaultSTUNURL}}}

	turnURL = strings.TrimSpace(turnURL)
	if turnURL == "" {
		log.Warn("no TURN server configured; peers behind symmetric NAT will fail to connect",
			"stun", DefaultSTUNURL, "set", "TURN_URL, TURN_USERNAME, TURN_CREDENTIAL")
		return servers
	}

	turn := ICEServer{
		URLs:       []string{turnURL},
		Username:   strings.TrimSpace(turnUsername),
		Credential: strings.TrimSpace(turnCredential),
	}
	if turn.Username == "" || turn.Credential == "" {
		// Served anyway. Silently dropping a relay an operator deliberately
		// configured would be worse than serving one the browser may fail to
		// allocate on: the failure is then visible in the browser's ICE log
		// instead of nowhere.
		log.Warn("TURN_URL is set without both TURN_USERNAME and TURN_CREDENTIAL; most TURN servers refuse an unauthenticated allocation",
			"turn_url", turnURL, "has_username", turn.Username != "", "has_credential", turn.Credential != "")
	}
	servers = append(servers, turn)

	// The URL and whether it is authenticated, never the credential itself.
	log.Info("ICE configuration ready",
		"stun", DefaultSTUNURL, "turn", turnURL,
		"turn_authenticated", turn.Username != "" && turn.Credential != "")
	return servers
}
