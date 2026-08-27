package config

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// hoursPerDay is the whole of what a day means here.
//
// Not a calendar day: no timezone, no DST, no leap second. `ms()` — the parser
// the TypeScript API uses for these same variables — does exactly this
// (`d * 86400000`), and a token lifetime that changed by an hour twice a year
// depending on the deployment's timezone would be a worse kind of correct.
const hoursPerDay = 24

// ParseDuration is time.ParseDuration plus the `Nd` day unit.
//
// > [!important] IT EXISTS BECAUSE ONE .env FILE FEEDS TWO PARSERS.
// > The repository root's `.env` carries `JWT_ACCESS_EXPIRY=7d` and
// > `JWT_REFRESH_EXPIRY=180d`, written for the TypeScript API's `ms()`. Go's
// > time.ParseDuration knows ns/us/ms/s/m/h and NOTHING LONGER — "d" is not a
// > unit it has ever accepted — so authd read that file and refused to boot:
// >
// >	auth: refusing to start: invalid environment value(s):
// >	JWT_ACCESS_EXPIRY (expected a duration like 15m or 168h)
// >
// > The compose file works around it by restating both variables (`1h`, `168h`)
// > in the service's `environment:` block, which is why the container is
// > healthy. Anyone running `go run ./cmd/authd` against the same `.env` — the
// > documented way to run a working copy — hit the refusal instead.
//
// Only the whole-string `Nd` form is special-cased; everything else is handed
// to the standard library unchanged, so `1h`, `168h`, `90s` and `1h30m` keep
// meaning precisely what they did. `7d` is deliberately NOT rewritten to
// `168h0m0s` before parsing a compound like `1d12h`: `ms()` does not accept
// compounds either, and a spelling that works here and fails in the TypeScript
// service is the same divergence in the other direction.
func ParseDuration(raw string) (time.Duration, error) {
	s := strings.TrimSpace(raw)
	if days, ok := strings.CutSuffix(s, "d"); ok {
		// A fractional day is what `ms()` accepts ("0.5d"), so it is accepted
		// here too rather than rejected as a typo.
		n, err := strconv.ParseFloat(days, 64)
		if err != nil {
			return 0, fmt.Errorf("%q is not a number of days", raw)
		}
		return time.Duration(n * hoursPerDay * float64(time.Hour)), nil
	}
	return time.ParseDuration(s)
}
