import { createReadStream } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";

/**
 * GET /download/*?sessionId= — stream a file out of a session workspace.
 *
 * The wildcard segment is the path relative to the session root. The response
 * is always `Content-Disposition: attachment` (never inline) so the runtime
 * can't be coerced into serving active content into someone's browser.
 */
export async function downloadRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/download/*",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["sessionId"],
          properties: { sessionId: { type: "string" } },
        },
      },
    },
    async (request, reply) => {
      const { sessionId } = request.query as { sessionId: string };
      const relPath = (request.params as Record<string, string>)["*"] ?? "";

      const session = app.sessions.get(sessionId);
      app.sessions.touch(sessionId);

      const { abs, size, rel } = await app.workspace.resolveForDownload(session, relPath);
      const safeName = path.basename(rel).replace(/["\\\r\n]/g, "_");

      return reply
        .header("Content-Disposition", `attachment; filename="${safeName}"`)
        .header("Content-Length", String(size))
        .type("application/octet-stream")
        .send(createReadStream(abs));
    },
  );
}
