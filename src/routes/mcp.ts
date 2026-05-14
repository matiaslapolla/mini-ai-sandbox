import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { buildMcpServer } from "../mcp/server.js";

/**
 * `/mcp` — Model Context Protocol over Streamable HTTP, stateless mode.
 *
 * A Mastra/MCP agent points an `MCPClient` at this URL with the runtime token
 * in the `Authorization` header and gets the runtime's operations as MCP tools
 * — no SDK import, a clean protocol boundary.
 *
 * Stateless: a fresh `Server` + `StreamableHTTPServerTransport` per request, so
 * there's no MCP-layer session state (the runtime's own sessions are the unit
 * of state). Auth is the standard bearer check — MCP clients send headers, so
 * `auth.ts` needs no special case for this route.
 */
export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  // Hijacked responses are detached from Fastify's lifecycle; track in-flight
  // transports so a slow request can't keep `app.close()` waiting forever.
  const open = new Set<() => void>();
  app.addHook("onClose", async () => {
    for (const closeConnection of open) closeConnection();
  });

  app.route({
    method: ["POST", "GET", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      const server = buildMcpServer(app);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

      let cleanedUp = false;
      const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        open.delete(cleanup);
        void transport.close();
        void server.close();
      };
      open.add(cleanup);
      reply.raw.on("close", cleanup);

      reply.hijack();
      try {
        await server.connect(transport);
        // Fastify already consumed and parsed the body, so the transport reads
        // it from the third argument rather than the (drained) request stream.
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } catch (err) {
        app.log.error({ err }, "mcp request handling failed");
        cleanup();
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { "Content-Type": "application/json" });
          reply.raw.end(JSON.stringify({ error: "mcp_error", message: "MCP request handling failed" }));
        } else if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    },
  });
}
