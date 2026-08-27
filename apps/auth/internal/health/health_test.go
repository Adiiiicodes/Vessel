package health

import (
	"context"
	"testing"
)

// A nil client must read as NOT ready. The tempting alternative — skip the check
// for a dependency that was never wired — makes an unwired service report ready,
// which is the precise failure this package exists to prevent.
func TestUnwiredDependenciesAreNotReady(t *testing.T) {
	rep := (&Checker{}).Check(context.Background())

	if rep.Ready {
		t.Error("Ready = true with no clients configured")
	}
	for _, name := range []string{"postgres", "redis"} {
		s, ok := rep.Checks[name]
		if !ok {
			t.Fatalf("no check reported for %q", name)
		}
		if s.OK {
			t.Errorf("%s reported OK with no client", name)
		}
		if s.Error == "" {
			t.Errorf("%s reported not-OK with no reason", name)
		}
	}
}

// Every dependency is reported, not just the first failure — the same reasoning
// as config.Load collecting all missing variables.
func TestReportCoversEveryDependency(t *testing.T) {
	rep := (&Checker{}).Check(context.Background())
	if len(rep.Checks) != 2 {
		t.Errorf("Checks has %d entries, want 2: %v", len(rep.Checks), rep.Checks)
	}
}

func TestDurationIsRecorded(t *testing.T) {
	rep := (&Checker{}).Check(context.Background())
	if rep.Duration < 0 {
		t.Errorf("Duration = %d", rep.Duration)
	}
}
