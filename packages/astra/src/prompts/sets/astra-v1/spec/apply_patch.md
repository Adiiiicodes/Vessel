# apply_patch (tools/apply-patch.ts, tools/patch.ts) - gpt-* models only

- Arg: `patchText`. Envelope `*** Begin Patch` ... `*** End Patch`. Sections: `*** Add File: p` (all body lines start with `+`), `*** Delete File: p`, `*** Update File: p` optionally followed by `*** Move to: q`, then hunks.
- Hunk: `@@` optionally followed by a context line (class or function header), then lines starting with a space (context), `-` or `+`. `*** End of File` marks an end-anchored hunk.
- Context is located by sequence matching that tolerates whitespace differences.
- Every hunk is validated before anything is written; one failure writes nothing.
- Paths resolve against the working directory. Output lists A/M/D paths.
