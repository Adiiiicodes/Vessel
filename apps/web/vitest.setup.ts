// Node >= 25 ships its own global localStorage/sessionStorage, which is unusable
// without --localstorage-file and shadows jsdom's. Put jsdom's back. No-op on Node 20.
const dom = (globalThis as { jsdom?: { window: Window } }).jsdom;
if (dom) {
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
  }
}
