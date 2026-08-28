// The in-container identity that owns a workspace, and the uid -> name map.
//
// Two constants that everything touching a container needs and that nothing
// about the generation PIPELINE owns. They lived in `pipeline.service.ts`, so
// `container.service.ts` imported the 15,000-line pipeline to learn the string
// 'vessel' — a cycle between the two files that has been there since T042 and
// that this file removes. `pipeline.service.ts` re-exports both, so no caller
// changes.

/**
 * The in-container identity that OWNS a generated/cloned workspace: `astra`,
 * uid 1100 in the sandbox image, and the ONLY identity that writes /app — the
 * agent, the staged starter template, the hydrated volume and the
 * partial/convert repo clone all run as it.
 *
 * It used to be one uid by necessity: /app was root-owned mode 1777 + sticky
 * with no CAP_CHOWN to reconcile a mismatch. Since T042 it is one uid by
 * DESIGN — /app is owned by this user at 0755 — which is why an exec here
 * should name this constant rather than a literal. Four staging execs still
 * said 'astra', a user the image stopped having at T040, and would have failed
 * on the first template stage.
 */
export const WORKSPACE_USER = 'vessel';

/** uid → the in-container user name a `docker exec` should run as. Unknown uids
 *  are passed through numerically, which Docker's `User` field accepts. */
export function containerUserForUid(uid: number): string {
  if (uid === 0) return 'root';
  if (uid === 1100) return WORKSPACE_USER;
  if (uid === 1000) return 'dax'; // legacy image
  return String(uid);
}
