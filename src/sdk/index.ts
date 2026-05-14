/**
 * mini-ai-sandbox SDK — the typed surface for consuming the runtime.
 *
 *  - `SandboxClient` — typed HTTP + SSE client (zero-dependency).
 *  - `SANDBOX_TOOLS` / `createSandboxTools` — the runtime's operations as agent
 *    tools (JSON Schema input; works with AI SDK and Mastra).
 *  - The full event contract, re-exported verbatim from `events/schema.ts` — so
 *    a consumer shares the exact `RuntimeEvent` types the runtime emits.
 *
 * For a remote agent that prefers a protocol boundary over importing this
 * package, the runtime also speaks MCP over Streamable HTTP at `POST /mcp`.
 */
export * from "../events/schema.js";
export * from "./types.js";
export { SandboxApiError, SandboxClient } from "./client.js";
export type { SandboxClientOptions, StreamEventsOptions } from "./client.js";
export { createSandboxTools, SANDBOX_TOOLS } from "./tools.js";
export type { JsonSchema, SandboxTool, SandboxToolDefinition } from "./tools.js";
