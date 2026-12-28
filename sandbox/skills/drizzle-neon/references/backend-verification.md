# Backend behavior verification contract (version 1)

Only when the required kinds include `keyboard-toggle` (the brief explicitly asks for both Space and Enter on a checkbox/toggle), read `/opt/resources/skills/drizzle-neon/references/backend-verification-keyboard-toggle.md` for its scenario format; otherwise skip it.

Write backend.verify.json in the client app root (/app or /app/website), including companion API scenarios with target api. This is a test description, not executable JavaScript. Test the actual application endpoints/UI; do not add a test-only success route. No new application dependency is needed. The platform runner and Chromium are preinstalled.

For web + app, the website owns this manifest. When the build prompt or `/app/.astra/required-verification.json` (re-read it after any context
compaction) requires
`kind: "shared"`, fill a real website form with a unique `${RUN}_web` entity key, click save, wait for
success, and assert that same unique value with a `text` step in the website UI.
Use `goto` with `target: "web"` for the website (:3000) and `target: "mobile"` for
the Expo preview (:3001). Sign into both clients with the same real test account
when the product requires accounts. Include database evidence for the newly created
entity, with a distinct test key from other scenarios. An API-only test cannot
prove the shared client flow. Then `goto` the mobile client, fill the real mobile form with a distinct
`${RUN}_mobile` key, click save and text-assert the new record on mobile. At least ONE of the two keys
must also be text-asserted in the OTHER client, after a `goto` to that client (either direction: a
website record shown on mobile, or a mobile record shown on the website); an echo on the creating
client's own success page does not count. Include independent database evidence for both new
records, with keys matching their form fill values. Never display one client's private data (owner
notes, block reasons, other customers' details) in the other client to satisfy a test: pick the
crossing direction the product already shows (for example a public booking created on the website
appears in the owner's app). Only the website agent writes the backend.

When `mobile-session` is required, prove authentication in the mobile UI:
`goto` with `target: "mobile"` and the path of the screen that actually holds the sign-in fields
(in an Expo Router tab app that is usually the account tab, e.g. `/account`, not `/`; find the
`testID` in `app/` first), fill the real test credentials, click login,
`text`-assert a protected UI element, `reload`, `text`-assert that same protected
element again, click logout, then assert that protected selector `hidden`.
Wait for login success before reload. This uses the existing shared account from
the registration scenario; do not invent a second backend or test-only login.

A login (or any sign-in) scenario must end with a `text` or `hidden` step whose text exists ONLY after sign-in (the signed-in
user's email, a "Sign out" button, a dashboard heading), never text that the sign-in page itself shows (its title, its
eyebrow, "Studio admin", "Front desk sign in"). Such a step passes before the login happens, the session cookie never
lands, and every later scenario runs signed out. The runner waits for the request a `click` started, but it cannot know that
your assertion is meaningless.

```json
{
  "version": 1,
  "scenarios": [
    {
      "name": "Register a real account",
      "kind": "register",
      "steps": [
        { "op": "http", "target": "api", "method": "POST", "path": "/auth/register",
          "body": { "email": "${RUN}@example.invalid", "password": "${PASSWORD}", "name": "Verify Run", "consent": true },
          "status": 201, "contains": "\"ok\":true", "capture": { "TOKEN": "token", "USER_ID": "user.id" } }
      ],
      "evidence": [{ "table": "users", "keyColumn": "email", "keyValue": "${RUN}@example.invalid" }]
    },
    {
      "name": "Reject a bad password", "kind": "invalid",
      "steps": [{ "op": "http", "target": "api", "method": "POST", "path": "/auth/login",
        "body": { "email": "${RUN}@example.invalid", "password": "wrong-password" }, "status": 401 }]
    },
    {
      "name": "A token survives a new request", "kind": "session",
      "steps": [{ "op": "http", "target": "api", "method": "GET", "path": "/auth/me",
        "headers": { "authorization": "Bearer ${TOKEN}" }, "status": 200, "contains": "${RUN}@example.invalid" }]
    }
  ]
}
```

This abbreviated example is NOT a complete suite. Add every kind the build prompt requires:
read, invalid; register for signup; login/session/logout/unauthorized for auth;
create/update/delete for requested mutations; ownership for private per-user data.
Use multiple HTTP steps in one scenario to trace an operation. Captures are dotted JSON
paths and persist into subsequent scenarios. ${RUN} and ${PASSWORD} are platform-generated
unique values. ${ADMIN_EMAIL} / ${ADMIN_PASSWORD} are available for operator UI sign-in;
never put actual credentials in this file. Variable names must be uppercase.

HTTP steps: op http; target web (port 3000, default) or api (5000); method GET/POST/PUT/PATCH/DELETE/HEAD;
relative path; exact numeric status; optional JSON body, headers, contains text, capture map.
In JSON body values, an exact whole placeholder such as `"${BIKE_ID}"` preserves a captured
JSON number as a number. Captured strings remain strings, including numeric-looking strings.
Embedded text, URL paths, headers and browser field values use string substitution. Capture
the real API response ID; do not weaken numeric API validation to accommodate a test fixture.
Redirects are not automatically followed. Cookies issued by HTTP responses persist between scenarios.

Browser steps for Next Server Actions / actual form wiring:
- `{ "op": "goto", "path": "/signup" }`
- `{ "op": "fill", "selector": "input[name=email]", "value": "${RUN}@example.invalid" }`
- `{ "op": "fill", "selector": "input[name=password]", "value": "${PASSWORD}" }`
- `{ "op": "select", "selector": "select[name=category]", "value": "hero" }` selects a native option by value.
- `{ "op": "check", "selector": "input[name=consent]" }` and `uncheck` set native checkbox/radio state.
- `{ "op": "click", "selector": "button[type=submit]" }`
- `{ "op": "text", "selector": "main", "value": "Welcome" }`
- `{ "op": "reload" }` followed by text assertions proves persisted session/records. Put it after a `goto` in the same scenario; a separate "session" scenario is `[goto <protected page>, text ...]` (or `goto`, `reload`, `text`).
- `{ "op": "hidden", "selector": "..." }` asserts an element is hidden/absent.
Browser cookie/storage state persists across scenarios. Use real stable CSS selectors; never
arbitrary JS. Keep the suite small: prefer existing JSON APIs for CRUD/ownership checks,
and short browser flows for actual form wiring, session reload and shared-client reads.
Next Server Actions must still be tested through their real forms; do not invent an API.
Each scenario has at most 30 steps (60 for a shared scenario exercising both complete client forms) and the manifest at most 20 scenarios. The host
allows up to 30 seconds for HTTP-only scenarios or 90 seconds for browser flows,
within a 120-second total suite budget. Use stable form names/test selectors and
observable results, not exact marketing copy. HTTP cookie sessions and browser
sessions are separate: explicitly sign into each client before protected browser
operations. Each scenario starts a fresh browser page, restoring cookies/localStorage;
**start every browser scenario with `goto`** (a session, logout or read scenario is
`goto` the protected page first, then `reload`, `click`, `text`). A scenario whose first
step is `reload`, `click` or `text` is not wrong for the platform, which opens the page the
previous scenario ended on, but only a `goto` says which page you mean.
After submitting a form, assert an observable success state before reloading or navigating:
the click completing does not prove an asynchronous write has finished. Then assert the saved
record after reload. Navigation returning HTTP 400 or above fails the scenario.

Every create/register/update/delete scenario requires independent database evidence.
Evidence uses real SQL table/column names and a unique keyValue containing ${RUN}; no tokens or
passwords in evidence. The SQL name is the string inside the column call: `doneToday: boolean('done_today')`
is `done_today`, and the table is the first `pgTable('habits', ...)` argument. The host maps the TypeScript
property spelling to the SQL one when it can read schema.ts, but a name that exists in neither fails the
scenario as a manifest error and costs a repair turn. Optional column/value verifies an exact stored value after an update.
Use JSON `"value": null` with a real `column` to prove SQL NULL after clearing an optional field.
For example, `{ "table": "services", "keyColumn": "description", "keyValue": "${RUN} service", "column": "mileage", "value": null }`.
The host still requires exactly one matching database row and compares its column to actual SQL NULL.
The string `"null"` means literal text and never matches SQL NULL; omit value only for row-existence evidence.
JSON `"value": true` or `false` also requires a real column and compares the native stored boolean.
A text column containing `"true"` cannot satisfy JSON boolean evidence. Existing string-value checks still compare SQL text.
JSON body substitution also preserves exact captured null and boolean values, while embedded substitutions stay strings.
`absent: true` verifies deletion or rejected insertion. Negative scenarios must demonstrate
rejection, not a 200 success message. Test a second user's attempt to change a first user's private row.
Manifest checklist (the host parser rejects a scenario that misses one of these; each miss costs a repair turn):
1. Every create, register, update, delete, login and logout scenario executes its operation: a browser `click` step after the `fill` steps,
   or an http POST/PUT/PATCH/DELETE step whose status is below 400. goto, fill and text alone never count.
2. create, register, update and delete each carry independent database evidence (`{ table, keyColumn, keyValue }`).
   - create and register: evidence that the row EXISTS, never `absent: true`.
   - update: the changed value, a `column` AND `value` beside the unchanged keyColumn/keyValue.
   - delete: `absent: true`.
   - every keyValue contains the literal ${RUN} (never a captured id); every table/column is a real SQL name.
3. invalid, unauthorized, ownership and consent scenarios prove a rejection (the shapes in the rule above).
4. shared: one record created in each client, each text-asserted, at least one seen in the OTHER client (the shared rule in the main format section).
5. mobile-session, in this order after `goto` with target "mobile": click login, then the FIRST `text` step names the protected element, `reload`,
   a `text` step with exactly that selector AND value again, click logout, `hidden` on exactly that selector.
The success state a create scenario asserts with a browser `text` step must render the value the scenario just entered
(for example "Booked for ${RUN}_web", not a generic "Booking confirmed"): build the UI success state to echo it.

A negative scenario (`invalid`, `unauthorized`, `ownership`, `consent`) is valid only when it contains ONE of: an http step whose `status` is 4xx/5xx;
for `unauthorized` and `ownership` also a GET/HEAD whose `status` is a 3xx (the runner never follows redirects, so a protected page that sends a
signed-out visitor to sign-in is `{ "op": "http", "method": "GET", "path": "/admin", "status": 307 }`); a browser `text` or `hidden` step on the
rejection message after the `click`; or evidence `absent: true` for the row that must not exist, after a `click` or a POST/PUT/PATCH/DELETE (a
scenario that sends nothing proves nothing). A Server Action form has no HTTP status, so test it in the browser, never with an http step expecting 200.

Keep the evidence lookup key stable across create, update and delete. For example, create
a note with `title: "${RUN} note"`, capture `NOTE_ID` for its HTTP path, and update its
description. Update evidence must include all of
`{ "table": "notes", "keyColumn": "title", "keyValue": "${RUN} note", "column": "description", "value": "Updated description" }`.
Delete evidence uses the same title key with `absent: true`. A captured `${NOTE_ID}` is
valid in an HTTP path but NOT in evidence keyValue: the host only resolves literal `${RUN}`
there. A changed title alone is insufficient update evidence and can prevent safe cleanup.

The platform checks records HOST-side after each scenario; model-authored status text cannot
substitute for actual persistence. Create/register keys must be absent before the scenario.
Cleanup removes only test-created records, in reverse order, by exact unique key. Provide an
actual delete flow when the brief requests deletion. Do not use an existing customer's row.
No secrets, response tokens, passwords or raw SQL errors are printed by the runner.
Failure reports identify the one-based step, operation, safe failure code and HTTP status
when available. Invalid manifests, missing selectors, readiness/network timeouts and
ambiguous expectations produce an inconclusive verdict rather than claiming the app
is broken or verified. Valid scenarios before a malformed test still run; tests after
it remain unverified because they may depend on its account/record. Missing required
coverage never passes. Confirmed rejected operations or missing persisted evidence
still block delivery. The platform can run at most one behavior repair, recompiling/restarting
and rechecking schema and live evidence each time. Preserve existing scenario names, kinds
and feature assertions during repairs. Cleanup failure stops repairs to avoid more mutations.

The runner waits for each Next.js form control to hydrate before filling or clicking it.
`browser_not_ready` means that control did not hydrate within the bounded readiness wait;
inspect failed client chunks/runtime errors rather than changing password policy, auth or
database validation. A visible server-rendered form is not proof its client handlers are ready.

Use `{ "op": "reset" }` to start an unauthenticated browser/HTTP cookie session. Bearer clients sign out by discarding their token: call logout, reset, and assert a protected request without Authorization returns 401. Stateless logout does not revoke a previously issued token.

For shared data, start from each authenticated collection and click its real create button before filling the form. A direct URL to a hidden form does not prove the user can reach it. Use ordinary valid input values, including typed numeric payloads and date-only values matching backend validation; assert the saved record in both UIs.

## Security negative scenarios (reference set)

Add these beside the happy path when the app has accounts and personal-data forms. They use the kinds above, so no new kind is needed.

```json
{ "name": "Reject registration without consent", "kind": "invalid",
  "steps": [{ "op": "http", "target": "api", "method": "POST", "path": "/auth/register",
    "body": { "email": "${RUN}-nc@example.invalid", "password": "${PASSWORD}" }, "status": 400 }],
  "evidence": [{ "table": "users", "keyColumn": "email", "keyValue": "${RUN}-nc@example.invalid", "absent": true }] },
{ "name": "No token, no access", "kind": "unauthorized",
  "steps": [{ "op": "http", "target": "api", "method": "GET", "path": "/auth/me", "status": 401 }] },
{ "name": "Another account cannot read it", "kind": "ownership",
  "steps": [{ "op": "http", "target": "api", "method": "GET", "path": "/notes/${NOTE_ID}",
    "headers": { "authorization": "Bearer ${OTHER_TOKEN}" }, "status": 404 }] },
{ "name": "Delete my account", "kind": "update",
  "steps": [{ "op": "http", "target": "api", "method": "DELETE", "path": "/auth/me",
    "headers": { "authorization": "Bearer ${TOKEN}" }, "status": 204 }],
  "evidence": [{ "table": "users", "keyColumn": "email", "keyValue": "${RUN}@example.invalid", "absent": true }] }
```

A web form whose Server Action returns an object (no HTTP status) is verified in the browser: `fill` the fields, leave `input[name=consent]` unticked, `click` submit, `text`-assert the validation message, and give database evidence `"absent": true` for the unique `${RUN}` value. Never repeat bad logins against the `operator` account: eleven failures lock the owner out of the preview for 15 minutes.

## Optional security scenarios (never required)

The platform already checks the security headers, the privacy page, the sign-in limit, consent and account deletion of the companion
API itself, from a separate file you cannot edit. You may add the same kinds for routes you wrote; none is ever a required kind.

- `throttle`: ONE http step, `POST` to your login route with a `${RUN}_throttle@example.invalid` email and a wrong password,
  `"repeat": 11`, `"status": 429`. The limit is per email plus client address, 10 failures (a higher ceiling of 50 applies to the email alone); never use the operator account.
- `consent`: `POST` the sign-up or form route WITHOUT `consent`, `"status": 400`; the form handler must validate `consent: true`.
- `account-delete`: register a `${RUN}` account (capture the token), `DELETE` the account route with it (`204`), then call a
  protected route with the same token and expect `401` (`"statusIn": [401, 404]` also works).
- http step extras: `"expectHeaders": { "x-content-type-options": "nosniff" }` (header name to substring, case-insensitive, at most 8),
  `"notContains": "${RUN}"` (the response must not echo it, for example a public page), `"statusIn": [401, 403]` instead of `status`,
  `"repeat": 2..15` (only the last response is judged).
