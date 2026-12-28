---
name: self-verify-and-repair
description: Repair one concrete platform-reported type, build, or preview failure without starting duplicate verifiers or looping.
---

# Repair a platform verification finding

The platform owns verification. After the build turn it runs, in order:

1. the template typecheck;
2. an isolated production build in `.next-verify`;
3. bounded live-route and browser probes;
4. at most one repair turn when those checks find a real defect.

You are in that repair turn. Fix the findings already present in the prompt. Do **not** run
`npm run typecheck`, `npm run build:verify`, `next build`, curl probes, or another dev server.
The platform reruns the required checks after your edit. Duplicate verification wastes the
repair budget and can contend with the preview.

The environment is offline and `node_modules` is frozen. Never run `npm install`, change a
dependency, or replace a working feature with a stub.

## Repair protocol

- Start at the first reported file and line. Inspect only the files needed for that finding.
- Make the smallest source change that fixes the actual error.
- Preserve requested behavior. Deleting a route, button, form, or data path is not a repair.
- Never rewrite a whole file for a local defect.
- Do not reread the project tree or revisit findings already resolved by the same edit.
- If one approach has already failed, simplify the implementation instead of repeating it.
- When the named findings are addressed, stop immediately and return control to the platform.

## Common targeted fixes

| Finding | Repair |
| --- | --- |
| Missing value import or module | Verify the source export, then add the correct named/default import or fix the path. |
| Hook, event handler, `window`, or storage in a Server Component | Move the interactive part into a small `'use client'` component; keep page metadata on the server. |
| Function passed from Server to Client | Keep the handler inside the client component and pass serializable data only. |
| Remote/local image cannot resolve | Use an existing staged asset or an allowed URL; do not install a package or weaken config. |
| Hydration mismatch | Move nondeterministic browser-only reads (`Date.now`, random values, storage) into `useEffect`. |
| Database connection during build | Move `getDb()` into a request handler, server action, or dynamic request-time component. |
| Route renders an error overlay | Fix the first runtime exception or bad import shown by the platform finding. |

## Never damage the live preview

The live Next dev server uses `.next`. A bare `npm run build` or `next build` can replace its
chunk graph and leave every route returning stale-chunk errors. The platform's isolated build
uses `.next-verify`; only the platform runs it. Never start a second `npm run dev` or Expo
server—the supervised preview is already running.

Done means the reported findings have been repaired in source. Stop there; the platform proves
the result.
