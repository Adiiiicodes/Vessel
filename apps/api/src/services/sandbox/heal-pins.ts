// Version pins for the preview self-heal's `npm install`.
//
// Its own file because two places need it and they now live in two modules:
// `buildDepScanScript` splices it into the in-container scan script, and the
// boot phase reports a healed package as `<name>@<pin>`.

/**
 * Known-compatible versions for packages the preview self-heal installs. A bare
 * `npm install <pkg>` resolves to `latest`, whose newest major can break against
 * the API the code generator emits. Pin those here.
 *
 * - zustand: codegen emits the v4 store API —
 *   `create<T>()(persist(..., { storage: createJSONStorage(() => localStorage) }))`.
 *   zustand v5 reworked exports/peer requirements and breaks that import in a
 *   Next.js 14 build, so pin to the last stable v4. Update deliberately if the
 *   generator is moved to the v5 API.
 */
export const PINNED_HEAL_DEP_VERSIONS: Record<string, string> = {
  zustand: '4.5.5',
};
