import type { FastifyInstance } from "fastify";
import { cronRoutes } from "./cron.js";
import { downloadRoutes } from "./download.js";
import { eventsRoutes } from "./events.js";
import { execRoutes } from "./exec.js";
import { fileRoutes } from "./files.js";
import { healthRoutes } from "./health.js";
import { mcpRoutes } from "./mcp.js";
import { processRoutes } from "./process.js";
import { sessionRoutes } from "./sessions.js";
import { uploadRoutes } from "./upload.js";

/**
 * Mounts every route module. Later phases register their route modules here
 * (browser).
 */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoutes);
  await app.register(sessionRoutes);
  await app.register(fileRoutes);
  await app.register(uploadRoutes);
  await app.register(downloadRoutes);
  await app.register(execRoutes);
  await app.register(processRoutes);
  await app.register(eventsRoutes);
  await app.register(cronRoutes);
  await app.register(mcpRoutes);
}
