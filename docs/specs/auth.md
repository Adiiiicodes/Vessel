# Auth behaviour specification

**Status:** normative for the M2 Go rewrite · **Date:** 2026-08-27 · **Source:** `apps/api/src/services/auth`, `apps/api/src/plugins/auth.ts`, `packages/shared/src/errors/http-errors.ts`

## What this document is for

The Go auth service replaces a working TypeScript implementation. A rewrite's
characteristic failure is not a crash — it is a **property quietly dropped**: a
grace window that was load-bearing, an error message that was deliberately vague,
a Redis key that something else reads. Each of those looks like a passing test
suite and a subtly broken product.

So this enumerates what must survive, written **before** the Go code exists. The
case table at the end is the acceptance criteria: the Go service is done when
every row passes against it, and the TS service passes the same table today.

> [!important]
> **The Redis keys in §2 are a contract between two processes, not an
> implementation detail.** The TS API's request hot path (`plugins/auth.ts`)
> reads `revoked:{jti}` and `revoked:user:{userId}` on **every authenticated
> request**, and will keep doing so after the Go service owns writing them. A
> renamed key does not fail — it silently stops revoking, which is a security
> regression that no test on either side will notice.

---

## 1. Tokens

Asymmetric **RS256**, explicit algorithm on both sign and verify. Verification
pins `algorithms: ['RS256']` and `issuer` — never accept a token whose algorithm
comes from its own header.

### Access token

| Claim | Value |
|---|---|
| `sub` | user id (uuid) |
| `jti` | a fresh `randomUUID()` per token — **not** the session id |
| `type` | `"access"` — rejected if anything else |
| `iss` | `config.jwt.issuer` |
| `iat`, `exp` | standard; lifetime `JWT_ACCESS_EXPIRY` (**7 days** by default) |

### Refresh token

| Claim | Value |
|---|---|
| `sub` | user id |
| `jti` | **the session id** — this is what makes a refresh token revocable by deleting its row |
| `type` | `"refresh"` — rejected if anything else |
| `iat`, `exp` | lifetime `JWT_REFRESH_EXPIRY` (7 days default) |

**The `type` check is not decoration.** Without it an access token is a valid
refresh token and vice versa, because they are signed by the same key with the
same issuer. Verification must reject a payload that is missing `type`, `sub` or
`jti`, and reject a `type` that does not match the expected one.

### Transport

The refresh token is delivered as an **HttpOnly cookie**, not in the body:

| Attribute | Production | Dev/test | Why |
|---|---|---|---|
| name | `refreshToken` | same | |
| path | `/auth` | same | never sent to data routes |
| `httpOnly` | true | true | |
| `secure` | true | false | `Set-Cookie; Secure` is dropped over plain http on localhost |
| `sameSite` | `none` | `lax` | the production frontend is cross-site to the API; a Strict/Lax cookie is never sent on the cross-site `POST /auth/refresh`, which silently logs users out on every reload. `None` requires `Secure`. CSRF is covered by `csrf-guard.ts`'s origin allow-list. |
| `maxAge` | `JWT_REFRESH_EXPIRY` seconds | same | |

`clearCookie` on logout **must repeat path + secure + sameSite**, or the browser
will not overwrite a `SameSite=None` cookie.

`POST /auth/refresh` still accepts `refreshToken` in the body as an optional
field — a migration affordance for older frontends. The cookie takes precedence.

---

## 2. Redis keys — THE CROSS-PROCESS CONTRACT

Every key below is read or written by the TS API as well as the Go service.
**Names, value formats and TTLs are frozen.**

| Key | Value | TTL | Written by | Read by |
|---|---|---|---|---|
| `revoked:{jti}` | `"1"` | `JWT_ACCESS_EXPIRY` | logout, logout-all | **TS `plugins/auth.ts`, every request** |
| `revoked:user:{userId}` | `String(Date.now())` — **milliseconds** | `JWT_ACCESS_EXPIRY` | password reset | **TS `plugins/auth.ts`, every request** |
| `refresh:replay:{sha256(refreshToken)}` | `JSON.stringify(TokenPairDto)` | **15 s** | refresh (CAS winner) | refresh (CAS loser) |
| `pwreset:{sha256(token)}` | `String(userId)` | 30 min | forgot-password | reset-password |
| `otp:verify:{email}` | `"{sha256(code)}:{userId}"` | 10 min | send/resend OTP | verify-email |
| `otp:attempts:{email}` | integer, via `INCR` | 30 min | verify-email (on failure) | verify-email |
| `otp:locked:{email}` | `"1"` | 30 min | verify-email (5th failure) | verify-email, resend-otp |
| `otp:cooldown:{email}` | `"1"` | **30 s** | send/resend OTP | resend-otp |

Notes that are easy to get wrong in a rewrite:

- **`revoked:user:` stores MILLISECONDS, and the check compares SECONDS.**
  `plugins/auth.ts` computes `iat < Math.floor(epochMs / 1000)`. Writing seconds
  into that key makes the comparison meaningless.
- **The epoch comparison is STRICTLY less-than.** JWT `iat` has whole-second
  granularity, so a token minted in the same second as the epoch write compares
  equal and must survive — otherwise a password reset invalidates the token it
  just issued.
- **An absent or unparseable epoch means "not revoked"**, never "revoke
  everything". A corrupt key must not lock a user out.
- `{email}` in the OTP keys is `email.toLowerCase().trim()`. Two casings of one
  address must not get two independent attempt counters.
- The reset and OTP keys store **hashes only**. The raw token/code exists only in
  the email.

---

## 3. Revocation, and why there are two mechanisms

`plugins/auth.ts` fetches both keys in **one `MGET`** on every authenticated
request, and rejects on either.

**Per-`jti` blocklist** kills exactly one token: the one on the request that
asked to log out. It cannot express "kill everything this user holds", because
the set of live `jti`s is never stored.

**Per-user epoch** closes that gap. Access tokens are stateless and last
`JWT_ACCESS_EXPIRY` — **7 days** by default. Deleting `sessions` rows, which is
what password reset originally did, only kills *refresh* tokens; a stolen access
token kept working for a week afterwards. So "I changed my password to lock the
attacker out" did not do that. One timestamp per user, not one key per token.

**A password reset must therefore do all three:** update the hash, delete every
session row, and bump the epoch. Dropping the third is invisible in testing and
reopens the original hole.

---

## 4. Refresh rotation: compare-and-swap with a 15-second grace window

A refresh token is **one-time use** and rotates on every call.

Rotation is a **compare-and-swap at the database**, not a read-modify-write:

```sql
UPDATE sessions
   SET refresh_token_hash = $new, expires_at = $exp, last_used_at = NOW()
 WHERE id = $sessionId AND refresh_token_hash = $presentedHash
```

Exactly one concurrent request can win. `rowCount > 0` is the win.

**The winner** issues the new pair and caches it at
`refresh:replay:{sha256(presented)}` for **15 seconds**.

**A loser** reads that key and returns **the same pair the winner issued**. It
does *not* get its own tokens, and it is *not* treated as reuse.

**A loser that finds nothing** is a genuine replay of a stale token: delete the
session and return 401.

> The grace window exists because two browser tabs, or a page that bootstraps and
> lazy-loads at once, share one cookie and refresh in the same instant. Without
> it the loser looks exactly like an attacker replaying a stolen token, and the
> user is logged out of a session they were actively using.

The loser's read **retries up to 6 times at 50 ms** (~300 ms) before giving up,
covering the window between the winner's DB commit and its Redis write.

Caching is **best-effort**: a Redis failure must never fail the *winning*
refresh. The cost of a missed cache is one unlucky sibling's spurious logout.

Ordering that must be preserved: an **expired session is rejected before
rotation is attempted**, and its row deleted.

---

## 5. Error responses, and the ones that are deliberately unhelpful

Shape (from `plugins/error-handler.ts`):

```json
{ "error": { "code": "UNAUTHORIZED", "message": "Invalid email or password" } }
```

| Class | HTTP | `code` |
|---|---|---|
| `BadRequestError` | 400 | `BAD_REQUEST` |
| `UnauthorizedError` | 401 | `UNAUTHORIZED` |
| `ForbiddenError` | 403 | `FORBIDDEN` |
| `NotFoundError` | 404 | `NOT_FOUND` |
| `ConflictError` | 409 | `CONFLICT` |
| `TooManyRequestsError` | 429 | `TOO_MANY_REQUESTS` |
| schema validation | 400 | `VALIDATION_ERROR` |

### Anti-enumeration — three places where a *worse* message is the correct one

1. **Login** returns the identical `401 "Invalid email or password"` for: no such
   user, wrong password, **and an OAuth-only account with no password hash**. The
   third is the one a rewrite gets wrong: a helpful "this account uses Google"
   tells an attacker the address is registered.
2. **Forgot-password** returns **200 unconditionally** — unknown address,
   OAuth-only account, and even a failed email delivery. Delivery errors are
   logged, never surfaced.
3. **Resend-OTP** succeeds for unknown and already-verified addresses.

**Registration is the deliberate exception:** a duplicate email returns
**409 `CONFLICT` "An account with this email already exists"**. Registration
cannot hide it — the address either becomes yours or it does not — so the
enumeration is inherent to the operation rather than something the message leaks.

---

## 6. OTP email verification

Code: **6 digits**, `randomInt(100000, 1000000)`, SHA-256 hashed before storage.

| Rule | Value |
|---|---|
| code TTL | 10 min |
| max attempts | **5** |
| lockout after 5 | 30 min |
| resend cooldown | 30 s |

Issuing a new code **replaces** the stored code, **resets the attempt counter**,
and **starts a new cooldown**. It does **not** clear a lockout.

On a wrong code: `INCR` the counter, `EXPIRE` it to the lockout window, and
return `401` naming the **remaining** attempts, singular/plural correct
(`"1 attempt remaining"` / `"3 attempts remaining"`). On the 5th: set the lock,
delete the code and counter, and return the lockout message.

On the correct code: delete **all three** of `otp:verify:`, `otp:attempts:` and
`otp:locked:`, then mark the account verified. Leaving `otp:locked:` behind locks
a user out immediately after they successfully verified.

Resend checks **cooldown first, then lockout** — both `429`. The order matters
only for which message a locked-and-cooling user sees, and it is pinned so the
two implementations agree.

Registration fires an OTP **best-effort and asynchronously**: a mail outage must
not fail the registration that already succeeded.

---

## 7. Sessions

`sessions` stores the **SHA-256 hex hash** of the refresh token, never the token.
The same hashing is used for the CAS predicate and the replay-cache key, so all
three agree.

- Logout: blocklist the access `jti`, and delete the session named by the refresh
  token's `jti`. An invalid refresh token during logout is **ignored** — logout
  must not fail.
- Logout-all: blocklist the current `jti`, delete every session for the user.
- A session past `expires_at` is rejected and deleted on sight.

---

## 8. HTTP case table

Acceptance criteria. Every row must hold for the Go service, and holds for the TS
service today.

| # | Endpoint | Given | When | Then |
|---|---|---|---|---|
| 1 | `POST /auth/register` | unused email | valid body | `201`, user + tokens, `Set-Cookie: refreshToken` (HttpOnly, Path=/auth) |
| 2 | `POST /auth/register` | email exists | same email | `409 CONFLICT` |
| 3 | `POST /auth/register` | — | password < 8 chars | `400 VALIDATION_ERROR` |
| 4 | `POST /auth/register` | mail server down | valid body | `201` — OTP failure never fails registration |
| 5 | `POST /auth/register` | success | — | `otp:verify:{email}` and `otp:cooldown:{email}` exist |
| 6 | `POST /auth/login` | valid credentials | correct password | `200`, tokens, cookie set |
| 7 | `POST /auth/login` | no such user | any password | `401` `"Invalid email or password"` |
| 8 | `POST /auth/login` | user exists | wrong password | `401`, **byte-identical message to #7** |
| 9 | `POST /auth/login` | OAuth-only account | any password | `401`, **byte-identical message to #7** |
| 10 | `POST /auth/refresh` | valid cookie | — | `200`, **new** pair, new cookie; old refresh token now rejected |
| 11 | `POST /auth/refresh` | valid token | sent twice concurrently | **both `200`, identical pair**, session alive |
| 12 | `POST /auth/refresh` | token consumed > 15 s ago | replayed | `401`, **session deleted** |
| 13 | `POST /auth/refresh` | session past `expires_at` | — | `401`, session deleted |
| 14 | `POST /auth/refresh` | garbage token | — | `401` |
| 15 | `POST /auth/refresh` | access token presented as refresh | — | `401` (`type` mismatch) |
| 16 | `POST /auth/logout` | valid access + refresh | — | `200`, cookie cleared, `revoked:{jti}` set, session gone |
| 17 | `POST /auth/logout` | valid access, garbage refresh | — | `200` — logout never fails |
| 18 | any authed route | token whose `jti` is blocklisted | — | `401 "Token has been revoked"` |
| 19 | `POST /auth/forgot-password` | unknown email | — | `200`, no Redis key written |
| 20 | `POST /auth/forgot-password` | OAuth-only account | — | `200`, no Redis key written |
| 21 | `POST /auth/forgot-password` | real account, mail down | — | `200`, `pwreset:` key **still written** |
| 22 | `POST /auth/reset-password` | valid token | new password | `200`; all sessions deleted; `revoked:user:{id}` set |
| 23 | `POST /auth/reset-password` | same token again | — | `401` — single use |
| 24 | `POST /auth/reset-password` | after reset | old access token on any authed route | `401` — **the epoch check** |
| 25 | `POST /auth/reset-password` | after reset | token minted in the same second as the epoch | **accepted** — strict `<` |
| 26 | `POST /auth/verify-email` | correct code | — | `200`, `email_verified` true, all three OTP keys gone |
| 27 | `POST /auth/verify-email` | wrong code, 1st time | — | `401` `"… 4 attempts remaining."` |
| 28 | `POST /auth/verify-email` | wrong code, 4th time | — | `401` `"… 1 attempt remaining."` (singular) |
| 29 | `POST /auth/verify-email` | wrong code, 5th time | — | `401` lockout message; `otp:locked:` set; code deleted |
| 30 | `POST /auth/verify-email` | locked | correct code | `401` — lockout beats a correct code |
| 31 | `POST /auth/resend-otp` | within 30 s | — | `429` cooldown message |
| 32 | `POST /auth/resend-otp` | locked | after cooldown | `429` lockout message |
| 33 | `POST /auth/resend-otp` | unknown email | — | `200`, **identical body to a real resend** — no enumeration |
| 34 | `POST /auth/resend-otp` | valid resend | — | attempt counter reset, new cooldown, **lockout NOT cleared** |
| 35 | `POST /auth/verify-email` | code issued for `User@X.com` | submitted as `user@x.com` | accepted — key is lowercased/trimmed |

---

## 9. Success bodies

These are user-visible and two of them are load-bearing: the anti-enumeration
endpoints return the SAME body whether or not anything happened, so the wording
must be conditional. A rewrite that returns `"A code has been sent"` for an
address that received nothing has broken the contract in §5 while still passing
a status-code assertion.

| Endpoint | 200 body |
|---|---|
| `POST /auth/verify-email` | `{ "message": "Email verified successfully." }` |
| `POST /auth/resend-otp` | `{ "message": "If your email is pending verification, a new code has been sent." }` |
| `POST /auth/forgot-password` | `{ "message": "If an account exists for that email, a reset link has been sent." }` |
| `POST /auth/reset-password` | `{ "message": "Password has been reset successfully" }` |

`register` (201), `login`, `refresh` and `logout` return their DTOs, defined by
`AuthContract` in `packages/shared` — the Go service must serve the same shapes,
because the TS contract package is what the frontend types against.

---

## 10. Out of scope for the rewrite

`/auth/google`, `/auth/github` and `/auth/apple` stay in TypeScript for M2. They
mint tokens through the same `createSession` path, so the Go service must not
change the session table's shape or the token claims while they still exist.
