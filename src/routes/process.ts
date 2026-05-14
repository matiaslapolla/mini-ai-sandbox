import type { FastifyInstance } from "fastify";
import { safeSessionPath } from "../lib/paths.js";
import type { ResourceLimits } from "../process/spawn.js";

interface StartBody {
  sessionId: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  limits?: ResourceLimits;
}

const LIMITS_SCHEMA = {
  type: "object",
  properties: {
    cpuSeconds: { type: "integer", minimum: 1 },
    fileSizeKb: { type: "integer", minimum: 1 },
    virtualMemoryKb: { type: "integer", minimum: 1 },
  },
  additionalProperties: false,
} as const;

// Only signals that make sense for terminating an agent process.
const KILL_SIGNALS = ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"] as const;

/**
 * Background process control + the snapshot endpoints (`/process/list`,
 * `/process/:id`) a consumer uses to reconstruct process state on connect.
 */
export async function processRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/process/start",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "command"],
          properties: {
            sessionId: { type: "string" },
            command: { type: "string", minLength: 1 },
            cwd: { type: "string", default: "" },
            env: { type: "object", additionalProperties: { type: "string" } },
            limits: LIMITS_SCHEMA,
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as StartBody;
      const session = app.sessions.get(body.sessionId);
      app.sessions.touch(body.sessionId);

      const cwd = await safeSessionPath(session.workspacePath, body.cwd ?? "");
      const result = app.processes.startBackground({
        sessionId: session.id,
        command: body.command,
        cwd,
        env: body.env,
        limits: body.limits,
      });
      reply.code(201).send(result);
    },
  );

  app.post(
    "/process/kill",
    {
      schema: {
        body: {
          type: "object",
          required: ["processId"],
          properties: {
            processId: { type: "string" },
            signal: { type: "string", enum: KILL_SIGNALS, default: "SIGTERM" },
          },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const { processId, signal } = request.body as {
        processId: string;
        signal?: NodeJS.Signals;
      };
      return app.processes.kill(processId, signal ?? "SIGTERM");
    },
  );

  app.get(
    "/process/list",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            includeFinished: { type: "boolean", default: false },
          },
        },
      },
    },
    async (request) => {
      const { sessionId, includeFinished } = request.query as {
        sessionId?: string;
        includeFinished?: boolean;
      };
      return { processes: app.processes.list({ sessionId, includeFinished }) };
    },
  );

  app.get("/process/:id", async (request) => {
    const { id } = request.params as { id: string };
    return app.processes.get(id);
  });
}
