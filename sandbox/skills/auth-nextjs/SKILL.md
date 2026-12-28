---
name: auth-nextjs
description: Canonical Node authentication for Next.js cookie sessions and Fastify bearer tokens, including operator and database account modes.
---

# Authentication: reuse the shipped backend

Choose the mode the brief asks for. Operator-only login uses ADMIN_EMAIL / ADMIN_PASSWORD; public accounts use the database. Never invent a public registration route for a single operator. Never implement accounts with localStorage, arrays, filesystem JSON or fake success.

## Next.js 14

- `lib/auth.ts` is the canonical Node runtime implementation. Keep it. It exports async `hashPassword` / `verifyPassword`, signed `createSessionToken` / `verifySessionToken`, `createSession`, `getSession`, `destroySession`, `requireSession`. It also exports the login throttle `loginLocked` / `recordLoginFailure` / `clearLoginFailures`.
- `lib/auth-actions.ts` provides complete `registerAccount`, `loginAccount`, `loginOperator`, `currentAccount`, `logoutAccount`, `deleteAccount` actions on database-capable scaffolds. Wire forms to these; do not replace them with a different token/hash recipe.
- Account mode: add `export { users } from './accounts';` to `lib/db/schema.ts`. The shipped `lib/db/accounts.ts` has a database-enforced unique normalized email and hashed password. The platform applies the compiled schema. Do not run migration commands yourself.
- Operator mode needs no users table. On a blank scaffold use `lib/auth.ts` and validate ADMIN_EMAIL / ADMIN_PASSWORD server-side, constant-time password comparison, then `createSession('operator')`. Throttle it like `loginOperator` does: return early when `loginLocked('operator')`, call `recordLoginFailure('operator')` on a wrong password and `clearLoginFailures('operator')` on success. No literal fallback credentials.
- Server Actions run in the Node runtime, not Edge. Verify signatures in protected server layouts and in EVERY protected mutation. Cookie presence in middleware is never authorization. Do not import this module into middleware or Client Components.
- AUTH_SECRET is platform-owned and injected BEFORE use, even without a DB. SESSION_SECRET is an old compatibility alias. Never generate, rotate, log or expose secrets in application code.
- Session payload is `{ sub: string, iat: unixSeconds, exp: unixSeconds }`; the format is `base64url(payload).base64url(HMAC)`. Keep seconds throughout. Password hashes are `scrypt:saltHex:hashHex`, with the async shipped verifier.
- On non-redirect success return a total `{ ok: true, data? }`; on failure `{ ok: false, error: string }`. Await the DB write and session creation before success. Do not catch redirect/notFound control-flow.
- For Next apps using cookie sessions, browser auth forms use `registerAccountAndRedirect(values, '/dashboard')`, `loginAccountAndRedirect(values, '/dashboard')`, `loginOperatorAndRedirect(values, '/dashboard')` `logoutAccountAndRedirect('/login')` or `deleteAccountAndRedirect('/')`, with the real destination for this app. These helpers navigate from the Server Action after a successful session mutation; rejected credentials return the ordinary safe error result. Do not add a second client `router.push` / `router.refresh` or catch the action's redirect. Cookie changes re-render the current server page; a login/signup page that redirects authenticated visitors can otherwise race the client's navigation. Keep those page guards and protected-page authorization. Shared web/mobile products continue using their companion API's Bearer flow.
- Consumers must check that the awaited result is a non-null object with an `ok` discriminator. Display safe fixed errors, never SQL/stack text.
- Never hand-write session cookie options: `createSession`/`destroySession` in `lib/auth.ts` own them (`SESSION_COOKIE_OPTIONS`: httpOnly, host-only, Path=/, Secure; SameSite=None + Partitioned under `next dev` because the dashboard preview is a cross-site iframe, SameSite=Lax in the published build). A session cookie set any other way with SameSite=Lax is dropped inside the preview and every sign-in bounces back to the login page. Do not weaken the published policy.
- Protected row reads, updates and deletes include the session's owner id in the SQL predicate. Do not trust a client owner id. A protected layout alone does not protect a Server Action.
- Account apps MUST offer delete-my-account (right to erasure, DPDP Act 2023). `deleteAccount` verifies the session, refuses the operator, deletes the `users` row by session `sub` and clears the cookie. Every user-owned table gets `ON DELETE CASCADE` on its owner id, or its rows are deleted first. On a scaffold without `lib/auth-actions.ts`, write the same session-verified action.
- A signup form that collects personal data shows a required, unticked consent checkbox linking `/privacy` and validates `consent: z.literal(true)` on the server; keep `/privacy` linked from the footer. Never log emails, passwords, tokens or other personal data.
- Logout clears the cookie. Stateless token copies remain valid until expiry; if the brief requires revocation on every device, persist sessions/revocation in the DB.

## Companion Fastify backend

- `src/lib/auth.ts` supplies the same scrypt/HMAC format as the web baseline, with `createToken`, `verifyToken`, `bearerFromHeader`, `requireAuth`, `requireOwnership`.
- Opt in by exporting users from `src/db/accounts.ts` in `src/db/schema.ts`, then register the shipped `registerAuthRoutes` from `src/routes/auth.ts` in `src/app.ts`.
- Routes: POST /auth/register, POST /auth/login, GET /auth/me, DELETE /auth/me (deletes the signed-in account, `204`; the client then discards its token, which stays signature-valid until expiry but no longer resolves a user). Responses include `{ ok: true, token, user: { id, email } }`; failed input/auth/write returns stable non-2xx JSON. Never return passwordHash.
- Clients send Authorization: Bearer token. Use the mobile client's existing secure token storage and apiFetch; never send platform credentials.
- `/auth/login` is throttled per email with `loginLocked` / `recordLoginFailure` / `clearLoginFailures` from `src/lib/auth.ts` and answers 429 while locked. Keep that on any login route you add.
- Private mutations authenticate first and constrain ownership in the database. Race-sensitive invariants require constraints or an atomic conditional write, not check-then-write.

## Evidence required

Provide `backend.verify.json` with executable HTTP scenarios for each requested account/data operation, including invalid input, bad password, missing auth, ownership denial, create/read/update/delete and persistence across reload. Use the real routes and unique `${RUN}` test values. A rendered page or build success is not evidence of a working account.

## Security and privacy (the platform checks these after your build)

- Filter every read or write of user-owned rows by the session user id in the SQL `where` (`and(eq(t.id, id), eq(t.userId, Number(session.sub)))`) and return 404 when no row matches. Middleware alone is never authorisation.
- A login handler you add calls `loginLocked(key)` first, `recordLoginFailure(key)` after a bad password and `clearLoginFailures(key)` on success; the shipped actions already do.
- When `lib/auth-actions.ts` exports `exportMyData`, wire it and `deleteAccount` to visible controls on an account page, and give every table you add that belongs to a user `.references(() => users.id, { onDelete: 'cascade' })`.
- When `lib/log-safe.ts` exists, log failures with `logSafeError('scope', err)`; never log an error object, an email or a form payload.
- Registration shows `ConsentField` (see `forms-and-validation`) and sends `consent: true`; the shipped action requires it when the baseline is present.
- When `lib/sso-core.ts` exists, single sign-on is already built: on the sign-in page (a Server Component) render `<SsoButtons providers={publicProviders()} returnTo="/..." />` from `@/components/auth/SsoButtons` and `@/lib/sso-core`. Never write OAuth, OpenID or callback code yourself and never ask the user for a client id or secret: the site owner switches providers on later in the server environment. The error code arrives as `?sso_error=` on `/login`.
- When the project has a `server/` Fastify backend with `src/routes/sso.ts`, the app side is `listSsoProviders()` and `signInWithSso(id, { consent })` from `@/lib/sso`.
