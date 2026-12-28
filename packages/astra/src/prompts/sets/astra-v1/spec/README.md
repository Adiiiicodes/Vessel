# astra-v1 behavioural specs

Clean-room input for the `astra-v1` prompt set (docs/astra-rebuild/15-prompt-rewrite.md). Each file states what one
model-visible item must do, taken from the tool and loop code and from docs/astra-rebuild/02-harness-internals.md
sections 3 and 11. The v1 texts in `../text/` are written from these specs only. The specs are excluded from the
n-gram check; the texts and `../params.ts` are not.

Contract strings that stay byte-identical because the code, the host or a parser depends on them (see
`../allowlist.txt`): tool and argument names, tool error strings, the five summary headings, the prefix-parser anchors.
