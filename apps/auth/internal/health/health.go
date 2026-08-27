// Package health answers "can this service actually serve a request", which is
// a different question from "is the process running".
//
// The distinction is the whole point. A readiness probe that reports ready
// because the process started will take traffic during a rollout while its
// database is unreachable, and every request it accepts will fail. So readiness
// here is a real round trip to each datastore, and it names the one that failed:
// an operator reading `{"postgres":"down"}` at 3am is being told where to look.
package health

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

// Probe budget. Short on purpose: a readiness check that hangs is indistinguishable
// from one that fails, and the orchestrator is already timing us.
const probeTimeout = 2 * time.Second

// Status is one dependency's answer.
type Status struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// Report is the whole answer.
type Report struct {
	Ready    bool              `json:"ready"`
	Checks   map[string]Status `json:"checks"`
	Duration int64             `json:"duration_ms"`
}

// Checker holds the clients the probe uses. Either may be nil, which is reported
// as not-ready rather than skipped — a missing client is a wiring bug, and
// silently passing a check for a dependency that was never connected is exactly
// the optimism this package exists to avoid.
type Checker struct {
	DB    *pgxpool.Pool
	Redis *redis.Client
}

// Check probes every dependency and reports. It never returns an error: the
// report IS the outcome.
func (c *Checker) Check(ctx context.Context) Report {
	start := time.Now()
	rep := Report{Ready: true, Checks: map[string]Status{}}

	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()

	rep.Checks["postgres"] = c.checkPostgres(ctx)
	rep.Checks["redis"] = c.checkRedis(ctx)

	for _, s := range rep.Checks {
		if !s.OK {
			rep.Ready = false
		}
	}
	rep.Duration = time.Since(start).Milliseconds()
	return rep
}

func (c *Checker) checkPostgres(ctx context.Context) Status {
	if c.DB == nil {
		return Status{OK: false, Error: "no connection pool configured"}
	}
	if err := c.DB.Ping(ctx); err != nil {
		return Status{OK: false, Error: err.Error()}
	}
	return Status{OK: true}
}

func (c *Checker) checkRedis(ctx context.Context) Status {
	if c.Redis == nil {
		return Status{OK: false, Error: "no client configured"}
	}
	if err := c.Redis.Ping(ctx).Err(); err != nil {
		return Status{OK: false, Error: err.Error()}
	}
	return Status{OK: true}
}
