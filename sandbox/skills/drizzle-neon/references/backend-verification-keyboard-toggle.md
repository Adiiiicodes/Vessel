# Keyboard toggle verification (Space and Enter on a checkbox)

Companion to `backend-verification.md`: the format reference for the `keyboard-toggle` scenario kind. Read it only when the required kinds include `keyboard-toggle`.

## Explicit checkbox keyboard requests

When the brief explicitly requests both Space and Enter for a checkbox/toggle,
provide a `keyboard-toggle` scenario in addition to existing required kinds.
Create a uniquely named `${RUN}` fixture with a successful HTTP POST, capture its
ID, sign into the actual client UI and navigate to the fixture. Use that captured
ID in BOTH the checkbox selector and the exact mutation path. Final independent
database evidence uses the fixture name as key and the real Boolean column false.
The required sequence is Space to true, read the same real endpoint to prove
stored true, Enter to false, reload and assert the same checkbox false. No click,
check or uncheck step substitutes for either key.

Key step shape: `{ "op": "press", "selector": "[data-testid='prop-${PROP_ID}']",
"key": "Space", "checked": true, "noScroll": true, "mutation": {
"target": "api", "method": "PATCH", "path": "/props/${PROP_ID}", "status": 200 } }`.
Enter step shape: `{ "op": "press", "selector": "[data-testid='prop-${PROP_ID}']",
"key": "Enter", "checked": false, "noScroll": true, "mutation": {
"target": "api", "method": "PATCH", "path": "/props/${PROP_ID}", "status": 200 } }`.
Both examples specify `noScroll: true`. Omission still enforces no scrolling; explicit false/null is invalid.
Only Space/Enter keys are accepted. The trusted runner requires a unique enabled
role=checkbox with opposite initial aria-checked, presses the real key and observes
exactly one successful owned-route mutation, resulting aria-checked and no page
scroll. Use the same selector/mutation for Enter with checked false.
Between keys: `{ "op": "http", "target": "api", "method": "GET",
"path": "/props/${PROP_ID}", "status": 200,
"json": { "path": "prop.packed", "value": true } }` proves an actual JSON Boolean,
not substring text. Adapt field/route names to your real API.
For a real list-only API, GET the existing collection route instead and use
`"json": { "path": "props", "match": { "field": "id", "value": "${PROP_ID}" },
"field": "packed", "value": true }`. The captured ID must come from the same
uniquely named fixture POST and appear in both the press selector and mutation
path. The trusted runner requires an array of at most 1000 records, exactly one
strict typed identity match and an actual Boolean field. No added test-only item
route, truthy string, substring or arbitrary predicate is accepted. Scalar Boolean
assertions remain supported. After reload:
`{ "op": "checked", "selector": "[data-testid='prop-${PROP_ID}']", "value": false }`.
Existing deadlines, scenario/step limits, owned routes and cleanup still apply.
HTTP/browser sessions are separate: authenticate both, retaining existing coverage.
