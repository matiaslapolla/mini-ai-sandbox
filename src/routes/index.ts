import type { FastifyInstance } from "fastify";
import { downloadRoutes } from "./download.js";
import { execRoutes } from "./exec.js";
import { fileRoutes } from "./files.js";
import { healthRoutes } from "./health.js";
import { processRoutes } from "./process.js";
import { sessionRoutes } from "./sessions.js";
import { uploadRoutes } from "./upload.js";

/**
 * Mounts every route module. Later phases register their route modules here
 * (cron, events stream, browser).
 */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoutes);
  await app.register(sessionRoutes);
  await app.register(fileRoutes);
  await app.register(uploadRoutes);
  await app.register(downloadRoutes);
  await app.register(execRoutes);
  await app.register(processRoutes);
}
