import type { FastifyError } from "fastify";
import fp from "fastify-plugin";
import { SandboxError } from "../lib/errors.js";

/**
 * Centralized error handling. Maps the SandboxError hierarchy onto HTTP
 * responses by its `statusCode` / `code`, normalizes Fastify's own validation
 * errors, and ensures unexpected (500-class) failures also reach the event
 * stream as `error` events — a background consumer should never have to poll
 * HTTP logs to learn the runtime hiccuped.
 *
 * Depends on `event-bus` so `app.events` is guaranteed present.
 */
export const errorHandlerPlugin = fp(
  (app, _opts, done) => {
    app.setErrorHandler((error: FastifyError, request, reply) => {
      // Domain errors: trusted status + code + safe detail.
      if (error instanceof SandboxError) {
        reply.code(error.statusCode).send({
          error: error.code,
          message: error.message,
          ...(error.detail ? { detail: error.detail } : {}),
        });
        return;
      }

      // Fastify schema validation failures.
      if (error.validation) {
        reply.code(400).send({
          error: "validation_error",
          message: error.message,
          detail: error.validation,
        });
        return;
      }

      // Body too large / known Fastify codes.
      if (error.statusCode && error.statusCode < 500) {
        reply.code(error.statusCode).send({
          error: error.code ?? "request_error",
          message: error.message,
        });
        return;
      }

      // Anything else is a genuine runtime fault.
      request.log.error({ err: error }, "unhandled error");
      app.events.emit({
        type: "error",
        scope: "http",
        message: error.message,
        code: error.code,
        detail: { method: request.method, url: request.url },
      });
      reply.code(500).send({
        error: "internal_error",
        message: "An unexpected error occurred.",
      });
    });

    app.setNotFoundHandler((request, reply) => {
      reply.code(404).send({
        error: "not_found",
        message: `Route ${request.method} ${request.url} not found.`,
      });
    });

    done();
  },
  { name: "error-handler", dependencies: ["event-bus"] },
);
