// @vessel/contract — the wire vocabulary every surface shares.
//
// Two contracts live here and they share ONE version number (CONTRACT_VERSION):
//
//   events/socket.ts — the workspace WebSocket. Collaboration, files, terminals,
//                      voice, workspace lifecycle. Spoken by the browser, the Go
//                      hub (apps/hub) and the TypeScript API.
//   events/stream.ts — the agent turn's server-sent events. Spoken by the API's
//                      generation routes and consumed by the IDE's agent panel.
//
// The Go mirror is apps/hub/internal/contract/events.go and
// `pnpm check:contract` fails the build if the two drift.

export * from './events/socket';
export * from './events/stream';
