package pg

import "testing"

// The shape check keeps a client-supplied string out of a `uuid` bind
// parameter, where a bad one is a 22P02 error rather than a false — which the
// caller would have to report as an internal failure, and which puts the
// caller's string in the database log.
func TestLooksLikeUUID(t *testing.T) {
	t.Parallel()
	good := []string{
		"00000000-0000-4000-8000-000000000001",
		"DEADBEEF-DEAD-4EEF-8EEF-DEADBEEFDEAD",
	}
	for _, s := range good {
		if !looksLikeUUID(s) {
			t.Errorf("%q rejected", s)
		}
	}
	bad := []string{
		"",
		"ws_7f3a",
		"00000000-0000-4000-8000-00000000000",   // short
		"00000000-0000-4000-8000-0000000000011", // long
		"00000000_0000_4000_8000_000000000001",  // wrong separators
		"0000000g-0000-4000-8000-000000000001",  // not hex
		"'; DROP TABLE projects; --          ",
	}
	for _, s := range bad {
		if looksLikeUUID(s) {
			t.Errorf("%q accepted", s)
		}
	}
}

// A presence entry with an empty label renders as a nameless ghost cursor, so
// there is always a fallback — and the handle wins, because `name` is free text
// and two collaborators called "Alex" would render as one person.
func TestUsernamePrefersTheHandleAndAlwaysReturnsSomething(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		user User
		want string
	}{
		{"handle wins", User{ID: "abcdefgh-0000-4000-8000-000000000001", Name: "Alex Smith", Handle: "alex"}, "alex"},
		{"blank handle falls back to the name", User{ID: "abcdefgh-0000-4000-8000-000000000001", Name: "Alex Smith", Handle: "  "}, "Alex Smith"},
		{"neither falls back to the id", User{ID: "abcdefgh-0000-4000-8000-000000000001"}, "user-abcdefgh"},
		{"nothing at all still has a label", User{}, "user"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.user.Username(); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
