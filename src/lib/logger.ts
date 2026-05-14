import type { Config } from "../config.js";
import type { FastifyServerOptions } from "fastify";

/**
 * Fastify logger options derived from config. Fastify uses pino natively, so
 * this is passed straight to the Fastify constructor.
 *
 * - test: logging disabled entirely (keeps test output clean).
 * - development: pretty-printed via pino-pretty.
 * - production: plain JSON pino (one line per log, ready for shipping).
 */
export function loggerOptions(config: Config): FastifyServerOptions["logger"] {
  if (config.nodeEnv === "test" || config.logLevel === "silent") {
    return false;
  }

  if (config.nodeEnv === "development") {
    return {
      level: config.logLevel,
      transport: {
        target: "pino-pretty",
        options: { translateTime: "HH:MM:ss.l", ignore: "pid,hostname" },
      },
    };
  }

  return { level: config.logLevel };
}
