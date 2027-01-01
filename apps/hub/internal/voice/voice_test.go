package voice

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// The rig is a REAL internal/hub, not a fake: workspace-room membership is the
// thing the isolation rule is defined against, and a fake that answered
// WorkspaceOf from a map would be testing the map. internal/hub.Client carries
// no net.Conn, so a real hub with real rooms needs no network — which is the
// property that makes this possible at all.
type rig struct {
	t   *testing.T
	hub *hub.Hub
	reg *Registry
	ctx context.Context
}

func newRig(t *testing.T, ice ...ICEServer) *rig {
	t.Helper()
	h := hub.New(hub.Options{InstanceID: "test", SendBuffer: 64})
	return &rig{
		t:   t,
		hub: h,
		reg: New(Options{Workspaces: h, Sender: h, ICE: ice}),
		ctx: context.Background(),
	}
}

// connect puts a client in a workspace room and drains the presence traffic that
// causes, so a test's assertions only ever see voice frames it provoked.
func (r *rig) connect(connectionID, workspaceID string) *hub.Client {
	r.t.Helper()
	c := hub.NewClient(connectionID, "user-"+connectionID, "name-"+connectionID, 64)
	r.hub.Join(r.ctx, c, workspaceID)
	drain(c)
	return c
}

type envelope struct {
	V       int             `json:"v"`
	Event   string          `json:"event"`
	Payload json.RawMessage `json:"payload"`
}

// drain empties a client's outbound queue. Every path under test is synchronous
// — SendTo is a non-blocking channel send — so whatever a call owed a client is
// already queued by the time the call returns, and a test that has to sleep
// would be testing the scheduler.
func drain(c *hub.Client) []envelope {
	var out []envelope
	for {
		select {
		case frame := <-c.Out():
			var e envelope
			if err := json.Unmarshal(frame, &e); err == nil {
				out = append(out, e)
			}
		default:
			return out
		}
	}
}

// voiceFrames is drain, minus the presence traffic a workspace room produces.
func voiceFrames(c *hub.Client) []envelope {
	var out []envelope
	for _, e := range drain(c) {
		if strings.HasPrefix(e.Event, "voice:") {
			out = append(out, e)
		}
	}
	return out
}

func only(t *testing.T, c *hub.Client, event string) envelope {
	t.Helper()
	frames := voiceFrames(c)
	if len(frames) != 1 {
		t.Fatalf("%s: want exactly one voice frame, got %d: %s", c.ID, len(frames), summarise(frames))
	}
	if frames[0].Event != event {
		t.Fatalf("%s: want %s, got %s", c.ID, event, frames[0].Event)
	}
	if frames[0].V != contract.ContractVersion {
		t.Fatalf("%s: frame carries v=%d, want %d", c.ID, frames[0].V, contract.ContractVersion)
	}
	return frames[0]
}

func nothing(t *testing.T, c *hub.Client) {
	t.Helper()
	if frames := voiceFrames(c); len(frames) != 0 {
		t.Fatalf("%s: expected no voice frames, got %s", c.ID, summarise(frames))
	}
}

func summarise(frames []envelope) string {
	var names []string
	for _, f := range frames {
		names = append(names, f.Event+string(f.Payload))
	}
	return strings.Join(names, " | ")
}

func decode[T any](t *testing.T, e envelope) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(e.Payload, &v); err != nil {
		t.Fatalf("decoding %s: %v", e.Event, err)
	}
	return v
}

func ids(ps []Participant) []string {
	out := make([]string, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.ConnectionID)
	}
	return out
}

// ── The roster ───────────────────────────────────────────────────────────────

// The defect this closes is the original design's: `voice-join` answered through a
// Socket.io ack callback, which a raw socket does not have, so the roster had to
// become a named event or a joining browser would have nobody to offer to.
func TestJoinAnswersWithTheRosterAndAnnouncesToPeersOnly(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	c := r.connect("conn-c", "ws-1") // in the workspace, never in the call

	if err := r.reg.Join(r.ctx, a); err != nil {
		t.Fatalf("A join: %v", err)
	}
	first := decode[ParticipantsPayload](t, only(t, a, contract.ServerVoiceParticipants))
	if got := ids(first.Participants); len(got) != 1 || got[0] != "conn-a" {
		t.Fatalf("A's own roster = %v, want [conn-a]", got)
	}
	if first.WorkspaceID != "ws-1" {
		t.Fatalf("roster names workspace %q, want ws-1", first.WorkspaceID)
	}
	// B and C are in the WORKSPACE, not the CALL: an empty room somebody joined
	// is not news to anybody outside it.
	nothing(t, b)
	nothing(t, c)

	if err := r.reg.Join(r.ctx, b); err != nil {
		t.Fatalf("B join: %v", err)
	}
	second := decode[ParticipantsPayload](t, only(t, b, contract.ServerVoiceParticipants))
	if got := ids(second.Participants); len(got) != 2 || got[0] != "conn-a" || got[1] != "conn-b" {
		t.Fatalf("B's roster = %v, want [conn-a conn-b]", got)
	}
	joined := decode[JoinedPayload](t, only(t, a, contract.ServerVoiceJoined))
	if joined.Participant.ConnectionID != "conn-b" || joined.Participant.UserID != "user-conn-b" {
		t.Fatalf("A was told about %+v, want conn-b", joined.Participant)
	}
	if joined.Participant.IsMuted {
		t.Fatalf("a fresh participant must not arrive muted")
	}
	nothing(t, c)
}

func TestJoinWithoutAWorkspaceIsRefused(t *testing.T) {
	r := newRig(t)
	// Registered with the hub, never in a room — a connection that has upgraded
	// but not sent workspace:join.
	c := hub.NewClient("conn-loose", "user-loose", "loose", 64)
	r.hub.Register(c)

	if err := r.reg.Join(r.ctx, c); err != ErrNoWorkspace {
		t.Fatalf("join without a workspace: got %v, want ErrNoWorkspace", err)
	}
	nothing(t, c)
	if got := r.reg.Participants("ws-1"); len(got) != 0 {
		t.Fatalf("a refused join left %v in the room", ids(got))
	}
}

func TestRejoinResendsTheRosterWithoutReannouncing(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	mustJoin(t, r, a, b)

	if err := r.reg.Join(r.ctx, b); err != nil {
		t.Fatalf("B rejoin: %v", err)
	}
	only(t, b, contract.ServerVoiceParticipants)
	// A already built a peer connection for B off the first announcement;
	// telling it again would have it tear that down and rebuild it.
	nothing(t, a)
}

// ── Room isolation: the rule the package exists for ──────────────────────────

func TestOfferReachesItsTargetAndNobodyElse(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	c := r.connect("conn-c", "ws-1")
	mustJoin(t, r, a, b)

	if err := r.reg.Relay(r.ctx, a, contract.ClientVoiceOffer, Signal{
		Target: "conn-b", SDP: "v=0 offer-from-a",
	}); err != nil {
		t.Fatalf("A → B offer: %v", err)
	}

	got := decode[SDPPayload](t, only(t, b, contract.ServerVoiceOffer))
	if got.FromConnectionID != "conn-a" || got.FromUserID != "user-conn-a" || got.FromUsername != "name-conn-a" {
		t.Fatalf("relayed offer names %+v, want conn-a/user-conn-a/name-conn-a", got)
	}
	if got.SDP != "v=0 offer-from-a" {
		t.Fatalf("sdp was altered in flight: %q", got.SDP)
	}
	// Not echoed to the sender, and not leaked to the workspace member who is
	// not in the call. A broadcast offer would have every other participant
	// answer a session description that was not meant for it.
	nothing(t, a)
	nothing(t, c)
}

func TestAWorkspaceMemberOutsideTheCallCannotSignalIntoIt(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	c := r.connect("conn-c", "ws-1")
	mustJoin(t, r, a, b)

	// C is in the workspace and can see B in presence, so it knows B's
	// connection id. That is exactly the attack the room check answers.
	err := r.reg.Relay(r.ctx, c, contract.ClientVoiceOffer, Signal{
		Target: "conn-b", SDP: "v=0 unsolicited",
	})
	if err != ErrNotInVoice {
		t.Fatalf("C → B offer: got %v, want ErrNotInVoice", err)
	}
	nothing(t, b)
	nothing(t, a)

	// And the mirror image: a participant cannot signal a workspace member who
	// has not joined the call.
	if err := r.reg.Relay(r.ctx, a, contract.ClientVoiceIce, Signal{
		Target: "conn-c", Candidate: json.RawMessage(`{"candidate":"candidate:1 1 udp"}`),
	}); err != ErrPeerNotInRoom {
		t.Fatalf("A → C ice: got %v, want ErrPeerNotInRoom", err)
	}
	nothing(t, c)
}

func TestACallInAnotherWorkspaceIsUnreachable(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	d := r.connect("conn-d", "ws-2")
	mustJoin(t, r, a, b, d)

	if err := r.reg.Relay(r.ctx, d, contract.ClientVoiceAnswer, Signal{
		Target: "conn-b", SDP: "v=0 answer-from-another-workspace",
	}); err != ErrPeerNotInRoom {
		t.Fatalf("D(ws-2) → B(ws-1): got %v, want ErrPeerNotInRoom", err)
	}
	nothing(t, b)
	nothing(t, a)
}

func TestSignalValidation(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	mustJoin(t, r, a, b)

	cases := []struct {
		name  string
		event string
		in    Signal
		want  error
	}{
		{"no target", contract.ClientVoiceOffer, Signal{SDP: "v=0"}, ErrNoTarget},
		{"self target", contract.ClientVoiceOffer, Signal{Target: "conn-a", SDP: "v=0"}, ErrSelfTarget},
		{"no sdp", contract.ClientVoiceOffer, Signal{Target: "conn-b"}, ErrNoSDP},
		{"no answer sdp", contract.ClientVoiceAnswer, Signal{Target: "conn-b"}, ErrNoSDP},
		{"no candidate", contract.ClientVoiceIce, Signal{Target: "conn-b"}, ErrNoCandidate},
		{"null candidate", contract.ClientVoiceIce, Signal{Target: "conn-b", Candidate: json.RawMessage("null")}, ErrNoCandidate},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := r.reg.Relay(r.ctx, a, tc.event, tc.in); err != tc.want {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
			nothing(t, b)
		})
	}
}

func TestIceCandidateIsRelayedByteIdentically(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	mustJoin(t, r, a, b)

	// Fields the hub has never heard of, in an order it did not choose. The hub
	// does not parse candidates, and a hub that re-encoded them would be a
	// second definition of the contract's IceCandidate.
	raw := `{"candidate":"candidate:842163049 1 udp 1677729535 8.8.8.8 54321 typ srflx","sdpMid":"0","sdpMLineIndex":0,"usernameFragment":"abcd","futureField":true}`
	if err := r.reg.Relay(r.ctx, a, contract.ClientVoiceIce, Signal{
		Target: "conn-b", Candidate: json.RawMessage(raw),
	}); err != nil {
		t.Fatalf("A → B ice: %v", err)
	}
	got := decode[IcePayload](t, only(t, b, contract.ServerVoiceIce))
	if string(got.Candidate) != raw {
		t.Fatalf("candidate was rewritten:\n got %s\nwant %s", got.Candidate, raw)
	}
	if got.FromConnectionID != "conn-a" {
		t.Fatalf("ice names %q as sender", got.FromConnectionID)
	}
}

// ── Leaving ──────────────────────────────────────────────────────────────────

// The path that matters: a browser that closes, crashes or loses its network
// never sends voice:leave. This is what internal/ws calls from its disconnect
// defer.
func TestLeaveOnDisconnectTellsTheRemainingPeers(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	c := r.connect("conn-c", "ws-1")
	mustJoin(t, r, a, b)

	// Exactly what the transport does on a dropped connection.
	if !r.reg.Leave(r.ctx, a) {
		t.Fatalf("Leave reported A was not in a call")
	}
	r.hub.Unregister(r.ctx, a, hub.ReasonDisconnected)

	left := decode[LeftPayload](t, only(t, b, contract.ServerVoiceLeft))
	if left.ConnectionID != "conn-a" || left.UserID != "user-conn-a" || left.WorkspaceID != "ws-1" {
		t.Fatalf("voice:left = %+v, want conn-a/user-conn-a/ws-1", left)
	}
	nothing(t, c)

	if got := ids(r.reg.Participants("ws-1")); len(got) != 1 || got[0] != "conn-b" {
		t.Fatalf("roster after A left = %v, want [conn-b]", got)
	}
	// Idempotent: the transport calls this unconditionally, including for the
	// overwhelming majority of connections that never joined a call.
	if r.reg.Leave(r.ctx, a) {
		t.Fatalf("second Leave reported a departure that had already happened")
	}
	nothing(t, b)
}

func TestLeavingTheWorkspaceLeavesTheCall(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	mustJoin(t, r, a, b)

	// A sends workspace:leave and stays connected — it never said anything
	// about voice. The workspace room is the authority: it is out of the call.
	r.hub.Leave(r.ctx, a, hub.ReasonLeft)
	drain(a)

	if err := r.reg.Roster(r.ctx, b); err != nil {
		t.Fatalf("B roster: %v", err)
	}
	frames := voiceFrames(b)
	if len(frames) != 2 || frames[0].Event != contract.ServerVoiceLeft || frames[1].Event != contract.ServerVoiceParticipants {
		t.Fatalf("want voice:left then voice:participants, got %s", summarise(frames))
	}
	if got := ids(decode[ParticipantsPayload](t, frames[1]).Participants); len(got) != 1 || got[0] != "conn-b" {
		t.Fatalf("roster = %v, want [conn-b]", got)
	}
	// And A cannot signal back into the call it has left.
	if err := r.reg.Relay(r.ctx, a, contract.ClientVoiceOffer, Signal{Target: "conn-b", SDP: "v=0"}); err != ErrNotInVoice {
		t.Fatalf("A → B after leaving the workspace: got %v, want ErrNotInVoice", err)
	}
}

func TestSwitchingWorkspacesLeavesTheOldCall(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	mustJoin(t, r, a, b)

	// One connection is one seat. hub.Join leaves the old room implicitly, and
	// the call has to follow or B keeps offering to somebody who left.
	r.hub.Join(r.ctx, a, "ws-2")
	drain(a)
	if err := r.reg.Join(r.ctx, a); err != nil {
		t.Fatalf("A join ws-2 voice: %v", err)
	}

	left := decode[LeftPayload](t, only(t, b, contract.ServerVoiceLeft))
	if left.ConnectionID != "conn-a" || left.WorkspaceID != "ws-1" {
		t.Fatalf("voice:left = %+v, want conn-a leaving ws-1", left)
	}
	if got := ids(r.reg.Participants("ws-1")); len(got) != 1 || got[0] != "conn-b" {
		t.Fatalf("ws-1 roster = %v, want [conn-b]", got)
	}
	if got := ids(r.reg.Participants("ws-2")); len(got) != 1 || got[0] != "conn-a" {
		t.Fatalf("ws-2 roster = %v, want [conn-a]", got)
	}
}

// ── Mute ─────────────────────────────────────────────────────────────────────

func TestMuteReachesTheWholeCallIncludingTheSender(t *testing.T) {
	r := newRig(t)
	a := r.connect("conn-a", "ws-1")
	b := r.connect("conn-b", "ws-1")
	c := r.connect("conn-c", "ws-1")
	mustJoin(t, r, a, b)

	if err := r.reg.Mute(r.ctx, a, true); err != nil {
		t.Fatalf("A mute: %v", err)
	}
	for _, client := range []*hub.Client{a, b} {
		got := decode[MutePayload](t, only(t, client, contract.ServerVoiceMute))
		if got.ConnectionID != "conn-a" || got.UserID != "user-conn-a" || !got.IsMuted {
			t.Fatalf("%s saw %+v, want conn-a muted", client.ID, got)
		}
	}
	nothing(t, c)

	// Absolute, not a toggle: the same value twice is the same state, and the
	// roster carries it so a client that joins mid-call renders the mic icons
	// correctly.
	if err := r.reg.Mute(r.ctx, a, true); err != nil {
		t.Fatalf("A mute again: %v", err)
	}
	drain(a)
	drain(b)
	for _, p := range r.reg.Participants("ws-1") {
		if p.ConnectionID == "conn-a" && !p.IsMuted {
			t.Fatalf("roster lost A's mute state: %+v", p)
		}
		if p.ConnectionID == "conn-b" && p.IsMuted {
			t.Fatalf("B was muted by A's frame: %+v", p)
		}
	}
}

func TestMuteAndRosterOutsideACallAreRefused(t *testing.T) {
	r := newRig(t)
	c := r.connect("conn-c", "ws-1")

	if err := r.reg.Mute(r.ctx, c, true); err != ErrNotInVoice {
		t.Fatalf("mute outside a call: got %v, want ErrNotInVoice", err)
	}
	if err := r.reg.Roster(r.ctx, c); err != ErrNotInVoice {
		t.Fatalf("roster outside a call: got %v, want ErrNotInVoice", err)
	}
	nothing(t, c)
}

// ── ICE configuration ────────────────────────────────────────────────────────

func TestServersWithoutTURN(t *testing.T) {
	got := Servers("", "", "", nil)
	if len(got) != 1 {
		t.Fatalf("want STUN only, got %+v", got)
	}
	if len(got[0].URLs) != 1 || got[0].URLs[0] != DefaultSTUNURL {
		t.Fatalf("default STUN = %+v, want %s", got[0].URLs, DefaultSTUNURL)
	}
	if got[0].Username != "" || got[0].Credential != "" {
		t.Fatalf("STUN needs no credentials, got %+v", got[0])
	}
	// Encoded, `urls` must be an array and the empty credentials must be absent
	// rather than empty strings — the browser rejects an RTCIceServer whose
	// username is present but blank.
	blob, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if want := `[{"urls":["stun:stun.l.google.com:19302"]}]`; string(blob) != want {
		t.Fatalf("encoded as %s, want %s", blob, want)
	}
}

func TestServersWithTURN(t *testing.T) {
	got := Servers(" turns:turn.vessel.dev:5349 ", " relay-user ", " relay-secret ", nil)
	if len(got) != 2 {
		t.Fatalf("want STUN and TURN, got %+v", got)
	}
	if got[0].URLs[0] != DefaultSTUNURL {
		t.Fatalf("STUN must stay first, got %+v", got[0])
	}
	turn := got[1]
	if len(turn.URLs) != 1 || turn.URLs[0] != "turns:turn.vessel.dev:5349" {
		t.Fatalf("TURN url = %+v, want the trimmed value", turn.URLs)
	}
	if turn.Username != "relay-user" || turn.Credential != "relay-secret" {
		t.Fatalf("TURN credentials = %q/%q, want them trimmed", turn.Username, turn.Credential)
	}
}

// A URL without credentials is still served: an operator who set TURN_URL meant
// to have a relay, and dropping it silently is how a misconfiguration becomes
// invisible. The browser's ICE log is where it should surface.
func TestServersWithTURNURLButNoCredentials(t *testing.T) {
	got := Servers("turn:turn.vessel.dev:3478", "", "", nil)
	if len(got) != 2 {
		t.Fatalf("want the TURN entry served anyway, got %+v", got)
	}
	if got[1].Username != "" || got[1].Credential != "" {
		t.Fatalf("invented credentials: %+v", got[1])
	}
}

func TestTheJoinerIsHandedTheICEConfiguration(t *testing.T) {
	turn := Servers("turn:turn.vessel.dev:3478", "relay-user", "relay-secret", nil)
	r := newRig(t, turn...)
	a := r.connect("conn-a", "ws-1")

	if err := r.reg.Join(r.ctx, a); err != nil {
		t.Fatalf("A join: %v", err)
	}
	got := decode[ParticipantsPayload](t, only(t, a, contract.ServerVoiceParticipants))
	if len(got.ICEServers) != 2 {
		t.Fatalf("iceServers = %+v, want STUN and TURN", got.ICEServers)
	}
	if got.ICEServers[1].Credential != "relay-secret" {
		t.Fatalf("the TURN credential did not reach the client: %+v", got.ICEServers[1])
	}

	// And on a roster re-request, so a client can pick up a rotated credential
	// without rejoining the call.
	if err := r.reg.Roster(r.ctx, a); err != nil {
		t.Fatalf("A roster: %v", err)
	}
	again := decode[ParticipantsPayload](t, only(t, a, contract.ServerVoiceParticipants))
	if len(again.ICEServers) != 2 {
		t.Fatalf("roster re-request dropped the ICE configuration: %+v", again)
	}
}

// A registry built with no ICE list still serves STUN. An empty iceServers
// array reaches the browser as a peer connection that can only ever talk to the
// same LAN, and it fails with no error anybody can see.
func TestRegistryWithoutICEFallsBackToSTUN(t *testing.T) {
	r := newRig(t)
	if got := r.reg.ICEServers(); len(got) != 1 || got[0].URLs[0] != DefaultSTUNURL {
		t.Fatalf("fallback ICE = %+v, want the default STUN entry", got)
	}
}

// ── Concurrency ──────────────────────────────────────────────────────────────

// Asserts only that nothing deadlocks, races or leaks under -race: with peers
// joining, signalling and leaving at once the ORDER of frames is genuinely
// unspecified, and asserting one would be asserting a coincidence.
func TestConcurrentJoinSignalLeave(t *testing.T) {
	r := newRig(t)
	const peers = 16
	clients := make([]*hub.Client, peers)
	for i := range clients {
		clients[i] = r.connect("conn-"+string(rune('a'+i)), "ws-1")
	}

	var wg sync.WaitGroup
	for i, c := range clients {
		wg.Add(1)
		go func(i int, c *hub.Client) {
			defer wg.Done()
			for n := 0; n < 20; n++ {
				_ = r.reg.Join(r.ctx, c)
				_ = r.reg.Mute(r.ctx, c, n%2 == 0)
				_ = r.reg.Relay(r.ctx, c, contract.ClientVoiceIce, Signal{
					Target:    clients[(i+1)%peers].ID,
					Candidate: json.RawMessage(`{"candidate":"x"}`),
				})
				_ = r.reg.Roster(r.ctx, c)
				if n%3 == 0 {
					r.reg.Leave(r.ctx, c)
				}
			}
		}(i, c)
		// Drained continuously, or a 64-frame queue fills and the hub evicts the
		// client mid-test — which is correct behaviour and not what is under test.
		wg.Add(1)
		go func(c *hub.Client) {
			defer wg.Done()
			for n := 0; n < 400; n++ {
				drain(c)
			}
		}(c)
	}
	wg.Wait()

	for _, c := range clients {
		r.reg.Leave(r.ctx, c)
	}
	if got := r.reg.Participants("ws-1"); len(got) != 0 {
		t.Fatalf("room not empty after everybody left: %v", ids(got))
	}
	r.reg.mu.Lock()
	defer r.reg.mu.Unlock()
	if len(r.reg.rooms) != 0 || len(r.reg.where) != 0 {
		t.Fatalf("registry leaked state: rooms=%v where=%v", r.reg.rooms, r.reg.where)
	}
}

func mustJoin(t *testing.T, r *rig, clients ...*hub.Client) {
	t.Helper()
	for _, c := range clients {
		if err := r.reg.Join(r.ctx, c); err != nil {
			t.Fatalf("%s join: %v", c.ID, err)
		}
	}
	for _, c := range clients {
		drain(c)
	}
}
