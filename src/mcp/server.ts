import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance } from "fastify";
import { SANDBOX_TOOLS } from "../sdk/tools.js";
import { dispatchTool } from "./dispatch.js";

/**
 * Build a fresh low-level MCP `Server` for one Streamable HTTP request.
 *
 * The runtime runs the MCP endpoint in *stateless* mode — a new Server +
 * transport per request — so a Server's handlers can safely close over `app`
 * without cross-request transport sharing.
 *
 * It uses the low-level `Server` rather than `McpServer` on purpose: `Server`
 * lets us advertise the tool catalog with the exact JSON Schemas the REST
 * routes already use, so the runtime needs no Zod dependency for MCP.
 */
export function buildMcpServer(app: FastifyInstance): Server {
  const server = new Server(
    { name: "mini-ai-sandbox", version: app.config.version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: SANDBOX_TOOLS.map(
      (definition): Tool => ({
        name: definition.name,
        description: definition.description,
        // JsonSchema is structurally an MCP input schema; the cast just bridges
        // our strict interface to MCP's index-signature'd type.
        inputSchema: definition.inputSchema as Tool["inputSchema"],
      }),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params;
    try {
      const result = await dispatchTool(app, name, args ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      // Surface domain errors (bad session id, path traversal, …) to the agent
      // as a tool error rather than tearing the MCP connection down.
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: message }], isError: true };
    }
  });

  return server;
}
