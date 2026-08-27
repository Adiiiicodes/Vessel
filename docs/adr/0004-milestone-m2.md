# ADR-0004 — Milestone M2: authentication moves to Go

**Status:** accepted · **Date:** 2026-08-27

## What M2 was for

M1 ended with a substrate — a workspace that could be created, previewed, slept
and woken — and one authentication system written in TypeScript inside the API.
M2's job was to lift authentication out of that process into a service of its
own, in Go, **without anybody noticing**: the same users, the same sessions, the
same tokens, the same Redis keys, the same error sentences.

That last clause is the whole difficulty. A rewrite's characteristic failure is
not a crash, it is **a property quietly dropped** — a grace window that was
load-bearing, an error message that was deliberately vague, a key something else
reads. Each of those looks exactly like a passing test suite.

So M2 began by writing `docs/specs/auth.md` **before any Go existed**: the token
shapes, the two revocation mechanisms, the CAS rotation, the anti-enumeration
rules, and a 25-row case table that the TypeScript service passed on the day it
was written. The Go service is done when the same table passes against it, and
the milestone is done when the edge sends real traffic there and the old
implementation is deleted rather than left running.

## The flow, through the edge

Every call below is `https://api.vessel.localhost` — one hostname, terminated by
Caddy, routed to `auth:4000` for `/auth/*` and to `api:3000` for everything else.
Nothing here talks to either service directly, because the routing is part of
what is under test.

```
POST /auth/register                              201   + Set-Cookie: refreshToken; Path=/auth; HttpOnly
POST /auth/verify-email                          200   (OTP read from the auth service's own log)
POST /auth/login                                 200
GET  /users/me            (TS, Go token)         200
GET  /auth/me             (Go, session identity) 200   {"user":{…"emailVerified":true…}}
GET  /auth/me             (no Bearer)            401
POST /auth/refresh        (cookie)               200
POST /auth/refresh        (concurrent A)         200
POST /auth/refresh        (concurrent B)         200   bodies byte-identical: YES
POST /auth/refresh        (replayed, +20 s)      401   "Refresh token has been revoked"
POST /auth/logout                                200
GET  /users/me            (TS, revoked token)    401   "Token has been revoked"
GET  /auth/me             (Go, revoked token)    401
POST /auth/login          (second session)       200
GET  /users/me            (TS, pre-reset)        200
POST /auth/forgot-password                       200   (reset link read from the same log)
POST /auth/reset-password                        200
GET  /users/me            (TS, pre-reset token)  401   "Token has been revoked"
POST /auth/login          (NEW password)         200
POST /auth/login          (OLD password)         401
```

Two lines in that sequence carry the milestone.

**`GET /users/me → 200` with a Go-minted token.** The TypeScript API verified a
token it did not issue, with the RS256 public key of a private key it no longer
holds, and answered. No call was made between the services to arrange it.

**`GET /users/me → 401 "Token has been revoked"`, twice.** Once after a logout
performed by the Go service, once after a password reset performed by the Go
service. The API was not told; it read `revoked:{jti}` and `revoked:user:{id}`
out of the Redis both services share, which is the seam the whole design rests
on (spec §2).

## The surface, and who serves it

`infra/edge/Caddyfile` splits `api.vessel.localhost` into two `handle` blocks:
`/auth/*` to `auth:4000`, everything else to `api:3000`.

| Route | Served by | Auth | Per-path limit |
|---|---|---|---|
| `POST /auth/register` | Go | — | 5/min |
| `POST /auth/login` | Go | — | 10/min |
| `POST /auth/refresh` | Go | refresh cookie (body as fallback) | 30/min |
| `POST /auth/logout` | Go | Bearer | none — global `rl:{ip}` |
| `POST /auth/logout-all` | Go | Bearer | none — global `rl:{ip}` |
| **`GET /auth/me`** | **Go** | **Bearer** | **none — global `rl:{ip}`** |
| `POST /auth/verify-email` | Go | — | 10/5m |
| `POST /auth/resend-otp` | Go | — | 5/10m |
| `POST /auth/forgot-password` | Go | — | 5/15m |
| `POST /auth/reset-password` | Go | — | 10/15m |
| `POST /auth/google` | Go | — | 10/min (503: unconfigured) |
| `POST /auth/github` | Go | — | 10/min (503: unconfigured) |
| `POST /auth/apple` | **nobody** | — | 404 — see *What is deferred* |
| `GET /users/me` and every other route | TypeScript | Bearer, verified locally | global |

`GET /auth/me` is new in this milestone and is not a duplicate of `/users/me`.
`/users/me` is the API's **profile** resource — it returns `bio` and `phone` and
it is where a profile is edited. `/auth/me` is the **session's** answer to "who
is this token for", served by the service that issued the token, in the same
`{user: …}` shape register and login already return, so a client stores one value
from three endpoints. The frontend calls it on every page load, and before this
milestone it existed nowhere.

The limits are `AuthContract`'s, not the Go service's own — see the decisions
below.

## Exit criteria

| Criterion | Status |
|---|---|
| Register through the edge | **met** — 201, `Set-Cookie: refreshToken; Path=/auth; HttpOnly` |
| Login through the edge | **met** — 200 |
| Refresh through the edge, by cookie | **met** — 200, rotated |
| Two concurrent refreshes with one token | **met** — both 200, **byte-identical bodies** |
| A replayed refresh token after the grace | **met** — 401, session revoked |
| Logout through the edge | **met** — 200 |
| Email OTP verification through the edge | **met** — 200, code read from the service's own log |
| Password reset through the edge | **met** — 200, old password 401, new password 200 |
| **A revoked token rejected by the TypeScript API** | **met** — 401 after logout AND after reset |
| `GET /auth/me` — the session's own identity | **met** — 200 wrapped as `{user}`, 401 without a Bearer |
| The TypeScript implementation is deleted | **met** — 3,083 LOC removed; `api:3000/auth/login` → 404 |
| Wrong password says nothing | **met** — 401, byte-identical to an unknown address |

## The measurements

| | |
|---|---|
| `vessel-auth:dev` image | **32.4 MB** (`docker images`); the binary inside it is 13.6 MB |
| Login through the edge | **297 ms median**, 10 runs, all 200 (min 267 · max 362) |
| The same login in-network (api → `auth:4000`) | 348 ms — **the edge costs nothing measurable** |
| Go tests | **170 test functions**, 9 packages, `go test ./...` **41.1 s** |
| Go tests under `-race` | **green, 8 m 55 s** — `httpapi` alone is 531 s of it |
| TypeScript suite, before T059 | 281 files · 4,666 tests (4,567 pass / 99 skip) · 97 s |
| TypeScript suite, after T059 | **278 files · 4,597 tests (4,498 pass / 99 skip) · 127 s** |
| TypeScript LOC deleted | **3,083** (16 source files, 5 test files) |
| The commit's net diff | 36 files, +645 / −3,228 |

**A login is a bcrypt and nothing else.** 297 ms through Caddy versus 348 ms
in-network is not a measurement of the edge, it is two samples of a cost-12
bcrypt compare on a laptop under load. Do not read a routing cost into it; there
isn't one to find.

## The decisions

**A one-hour access token, not seven days.** The TypeScript service issued
`JWT_ACCESS_EXPIRY=7d`, which is what made the per-user revocation epoch
necessary in the first place: a stolen access token outlived a password reset by
a week. One hour bounds that to an hour. The epoch stays anyway — an hour is
still an hour — but the two mechanisms now agree about the size of the window
they are covering.

**bcrypt truncates at 72 bytes, and Go was made to agree.** `node.bcrypt.js`
produced every hash in the `users` table and silently truncates the password at
72 bytes; Go's `x/crypto/bcrypt` refuses a longer one outright. The schema allows
128 characters. Left alone, a user who registered a long password through
TypeScript could never log in through Go, and registering one through Go would
500. The Go service truncates explicitly to match. The TypeScript side was NOT
changed to truncate explicitly, deliberately: slicing a UTF-8 string to 72 BYTES
in JavaScript can split a multi-byte character and feed bcrypt different bytes
than node's own truncation does, breaking precisely the users it would protect.

**The issuer is pinned to `microdolphin`.** The Go service's compiled-in default
is `vessel`. The TypeScript API pins the issuer when it verifies, so a Go service
signing with its own default mints tokens the API rejects — a 401 on every
request with both halves individually correct. `JWT_ISSUER` is therefore passed
to the auth container explicitly, and an access-token test asserts a `vessel`
token is refused.

**The rate-limit keys are shared with the TypeScript limiter.** Both services
write `rl:{ip}:{path}` with the numbers in `AuthContract`. That makes them one
counter with two writers rather than two limits, so the Go constants copy the
contract's values instead of choosing "a modest 10/min" — a stricter local number
would mean the same key compared against 10 by one process and 5 by the other,
with the answer depending on which service replied. The contract table outlived
the routes it described (T059) for exactly this reason.

**Mail is dispatched off the request path.** The stated reason is that a mail
outage must not fail a registration that already succeeded. The better reason is
that `forgot-password` and `resend-otp` are anti-enumeration endpoints, and
awaiting delivery makes their response TIME depend on the thing their response
BODY is careful not to reveal: a registered address costs an HTTPS round trip, an
unknown one returns immediately, the bodies are identical, and a stopwatch is a
perfectly good oracle.

**A rotation re-mints rather than returning the same bytes.** See defect 3.

**The API keeps no signing key.** `JWT_PRIVATE_KEY` was removed from the
TypeScript service's environment schema in T059. It only verifies now, and a key
it cannot read is a key it cannot leak.

## The seven defects M2 found by running it

None of these was visible in a green test suite. Every one was found by putting
two real implementations in front of each other.

1. **The issuer mismatch.** The Go default is `vessel`; this deployment is
   `microdolphin`. Two correct services, one 401 on every authenticated request.
   Found when the first Go-minted token met the TypeScript guard.

2. **The PEM keys arrive escaped.** `infra/compose/env/api.env` holds each key on
   ONE line, because a compose `env_file` has no multi-line syntax, so the file
   contains a literal `\n` two-character sequence. The TypeScript API un-escapes
   it on load and had done so quietly for months. The Go service read the same
   file and died at boot with `private key: no PEM block found` — which reads
   like a bad key rather than a good key badly transcribed.

3. **A rotated refresh token that was byte-identical to the one it replaced.** A
   refresh token's claims are `{sub, jti, type, iat, exp, iss}`, and on a
   rotation `sub` and `jti` are unchanged by definition. Mint the replacement in
   the same whole second and every claim matches; RS256 is deterministic, so the
   "new" token IS the old one. The CAS predicate is
   `refresh_token_hash = $presented`, so the UPDATE writes back the same hash and
   keeps matching: both concurrent refreshes win, the caller gets two different
   pairs where the spec requires one, and the consumed token stays valid.
   **The TypeScript implementation has the same bug** — `jsonwebtoken` sets `iat`
   in whole seconds too. Found by asserting the concurrent-refresh case, not by
   reading either implementation.

4. **The same bug's second head, found by this review.** The repair for defect 3
   compared the new token against the token PRESENTED and bumped `iat` by a
   second on a collision. That is not enough: a rotation may then reproduce the
   token from TWO steps back —

   ```
   R1 signed in second T
   R1 → R2   identical to R1, so bumped: iat = T+1
   R2 → R3   signed at T (the clock is still in second T); differs from the
             presented R2, so accepted — and IS R1, byte for byte
   ```

   A consumed credential becomes the session's current one again: the CAS accepts
   it, no replay is detected, and the one-time-use property lapses for the token
   most likely to be sitting in a log. It surfaced in the M2 lifecycle run as a
   refresh token replayed 20 seconds after the 15-second grace answering **200**
   where the same probe in isolation answered 401. Fixed by forcing `iat`
   strictly forward, which makes the chain monotonic so a rotated token cannot
   equal ANY ancestor rather than merely its parent.

5. **GitHub's public profile email was trusted.** The TypeScript `githubAuth`
   seeds the address from the public profile email and overwrites it only if a
   verified one turns up. Sign-in falls back to matching on email address when
   the provider id is unknown, and that match LINKS the sign-in to an existing
   password account — so an account with no verified address still signs in as
   whatever its owner typed into a form. The Go implementation ignores the
   profile email entirely: only `/user/emails`, which carries GitHub's own
   `verified` flag, may decide.

6. **`logout-all` had no route.** `AuthService.logoutAll` existed in TypeScript
   and `auth.routes.ts` never mounted it. "Sign out everywhere" was unreachable.

7. **`CORS_ORIGINS` had the wrong scheme.** It listed
   `http://app.vessel.localhost`; the edge serves that host over **https**, so
   every XHR from the containerised frontend arrived with an https `Origin`,
   missed the allow-list and was blocked. Nothing server-side reports this — it
   is a browser-console network error that reads as "the API is down". Found by
   the frontend work, not by any test on this side, which is the general shape
   of the category: a value that is wrong only in the one environment no test
   runs in. Fixed in the compose `api` service, where `environment:` outranks
   the `.env` that carried the stale value.

## What is deferred

**No OAuth sign-in has ever happened.** `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID`
and `GITHUB_CLIENT_SECRET` are empty in this repository, the service logs
`oauth providers google=false github=false` at boot, and both routes answer
`503 OAUTH_PROVIDER_NOT_CONFIGURED`. Google's production JWKS was fetched and
parsed against the real internet and a token with a live `kid` failed on
`crypto/rsa: verification error` rather than "unknown key", so the verifier is
reaching Google — but a genuine consent screen needs a browser and cannot be
driven from here.

**Apple sign-in exists in neither service.** It was a 503 "not configured"
scaffold in TypeScript and was not in the Go rewrite's scope, so since T059
`POST /auth/apple` is a **404** from the Go router rather than a 503. `apps/web`
does not call it. This supersedes `docs/specs/auth.md` §10, which says the three
OAuth routes stay in TypeScript for M2: Google and GitHub moved to Go in T057 and
Apple moved nowhere.

**Resend has never been called.** `RESEND_API_KEY` is empty, so every live run
used the log-only mailer and read the OTP and the reset link out of the service's
own WARN line. `ResendMailer` is covered by unit tests against an `httptest`
server — request shape, bearer header, a 422 surfaced as an error, the credential
staying out of the log — but no email has been delivered by this code, and the
`from` address needs a domain verified in Resend before one will be.

**The cross-language token tests skip in CI without a `pnpm install`.** The Go
suite's cross-verification against the TypeScript signer needs node modules
present; CI's Go job does not install them, so those cases skip rather than fail.
They run locally.

**`Secure` / `SameSite=None` on the refresh cookie is unit-tested only.** The
production branch of the cookie attributes has never been set by a real browser
over real TLS — development runs the `SameSite=Lax` branch, because a `Secure`
cookie is dropped over plain http on localhost and would make development look
like a broken login.

**`.env.example` no longer documents the auth service's variables.** It is
generated from the API's env schema, and T059 removed eight keys from that schema
because the API stopped reading them. `JWT_PRIVATE_KEY` is still genuinely
required — by `apps/auth` — and `scripts/gen-dev-secrets.sh` still generates it
into the `api.env` both containers load. A developer who reads only
`.env.example` will not see it; `authd --help`, `docs/specs/auth.md` and the
compose file do.

**`JWT_ACCESS_EXPIRY` means two different things now.** The tokens are one hour
(the Go service's pinned value); the API's `7d` is what it uses as the TTL on the
revocation records it writes. 168× longer than needed, erring in the safe
direction — a revocation outliving the token it revokes — and worth collapsing to
one number.

## Consequences

**Authentication is a service.** It boots in its own container, holds the only
signing key, owns twelve routes — register, login, refresh, logout, logout-all,
verify-email, resend-otp, forgot-password, reset-password, google, github, me —
and is reached the way a browser reaches it.
The TypeScript API's role is now verification: a public key, two Redis reads on
every authenticated request, and no auth code of its own.

**The seam is Redis and Postgres, not an API call.** Nothing on the request path
calls between the two services. That is why the migration could be finished by
deleting code rather than by wiring an integration, and it is also the constraint
to remember: `revoked:{jti}` and `revoked:user:{userId}` are a contract, and
renaming one does not fail — it silently stops revoking.

**Carried into M3:** the OAuth credentials remain unset and Apple remains
unimplemented; the hub (`apps/hub`) still authenticates its heartbeats with a
member's bearer token rather than `INTERNAL_SHARED_SECRET`; and `/ws` is still
served by the API, the last of the three surfaces the edge comment promised to
split.

## Implementation

| what | where |
|---|---|
| The service | `apps/auth/` — `cmd/authd`, `internal/{config,httpapi,oauth,store,token,mailer,health}` |
| The behaviour it had to preserve | `docs/specs/auth.md` — its case table is the acceptance criteria |
| Interop proved rather than assumed | `apps/auth/internal/token/` — the tests shell out to the API's own `jsonwebtoken` |
| The API's half: verification only, no signing key | `apps/api/src/plugins/auth.ts`, `apps/api/src/config/env/auth.ts` |
| The Redis revocation keys the two processes share | `revoked:{jti}` / `revoked:user:{userId}` — written by `apps/auth/internal/store`, read on every authenticated request in `apps/api/src/plugins/auth.ts` |
| The edge route that made deleting the TypeScript implementation safe | `infra/edge/Caddyfile` → `handle /auth/*`, including the CORS block that belongs in `apps/auth/internal/httpapi` and says so |
| One keypair across three services, by there being one file | `scripts/gen-dev-secrets.sh` → `infra/compose/env/api.env`, loaded by api, auth and hub |
| OAuth, implemented and unproven for want of credentials | `apps/auth/internal/oauth/`, `apps/auth/internal/httpapi/oauth.go` |
