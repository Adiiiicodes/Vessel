// Figma MCP transport — INTENTIONALLY EMPTY placeholder (do not delete).
//
// The Figma ingestion pipeline sits behind one stable boundary:
//
//   figmaFileToDesignContext(raw, imageFillsMap, renderedRefs) → FigmaContext
//   (see figma-transform.util.ts)
//
// Everything downstream (staging, the /internal/figma/* proxy, the Anton/DAX
// agents) depends ONLY on that boundary and on the FigmaContext schema —
// never on HOW the raw design data was fetched.
//
// Today the data source is the Figma REST API (figma-client.util.ts). If
// Figma ever opens its MCP server (`mcp:connect`) to third parties, the
// MCP-backed fetchers land HERE with the same method surface as FigmaClient
// (getFileNodes / renderImages / getImageFills / getMe), and the service
// swaps REST→MCP behind the boundary without touching the agents, the
// contract, or figma-context.json consumers.
//
// Until then this module exports nothing on purpose.

export {};
