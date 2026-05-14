import type { FastifyInstance } from "fastify";

/**
 * GET /health — unauthenticated liveness probe. Intentionally minimal: it must
 * never leak session lists, config, or anything an unauthenticated caller
 * shouldn't see.
 */
export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async () => ({
    status: "ok",
    version: app.config.version,
    uptimeSeconds: Math.floor(process.uptime()),
  }));
}
