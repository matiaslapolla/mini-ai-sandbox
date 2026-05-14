import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import { loggerOptions } from "./lib/logger.js";
import { authPlugin } from "./plugins/auth.js";
import { errorHandlerPlugin } from "./plugins/error-handler.js";
import { eventBusPlugin } from "./plugins/event-bus.js";
import { processManagerPlugin } from "./plugins/process-manager.js";
import { sessionManagerPlugin } from "./plugins/session-manager.js";
import { sqlitePlugin } from "./plugins/sqlite.js";
import { workspaceManagerPlugin } from "./plugins/workspace-manager.js";
import { registerRoutes } from "./routes/index.js";

/**
 * Build a fully-wired Fastify instance — but do not listen. Used by both the
 * real entrypoint (index.ts) and the test harness.
 *
 * Plugin registration order IS the dependency order. Fastify runs onClose
 * hooks in reverse, so the event bus (registered first) closes last and is
 * still alive to receive the shutdown events that later plugins emit.
 */
export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({
    logger: loggerOptions(config),
    bodyLimit: config.bodyLimitBytes,
    disableRequestLogging: config.nodeEnv === "test",
  });

  // Available to every downstream plugin and route as `app.config`.
  app.decorate("config", config);

  // Infrastructure.
  await app.register(eventBusPlugin);
  await app.register(sqlitePlugin);
  await app.register(errorHandlerPlugin);
  await app.register(authPlugin);

  // Managers.
  await app.register(sessionManagerPlugin);
  await app.register(workspaceManagerPlugin);
  await app.register(processManagerPlugin);

  // Multipart parsing for /upload. The route reads `sessionId`/`path` from the
  // query string, so only the file itself comes through multipart.
  await app.register(multipart, {
    limits: { fileSize: config.maxUploadBytes, files: 1 },
  });

  await app.register(registerRoutes);

  await app.ready();
  return app;
}
