import type { FastifyInstance } from "fastify";
import { safeSessionPath } from "../lib/paths.js";
import type { ResourceLimits } from "../process/spawn.js";

interface ExecBody {
  sessionId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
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

/**
 * POST /exec — run a foreground command to completion and return its full
 * result. Output also streams live over /events/stream; the response body is
 * the capped synchronous copy.
 *
 * `cwd` is a path relative to the session root; it is safety-checked the same
 * way file paths are. Note the documented limitation: once bash runs, the
 * command can `cd` anywhere in the container — cwd pins the start directory,
 * not a jail.
 */
export async function execRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/exec",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "command"],
          properties: {
            sessionId: { type: "string" },
            command: { type: "string", minLength: 1 },
            cwd: { type: "string", default: "" },
            timeoutMs: { type: "integer", minimum: 0 },
            env: { type: "object", additionalProperties: { type: "string" } },
            limits: LIMITS_SCHEMA,
          },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const body = request.body as ExecBody;
      const session = app.sessions.get(body.sessionId);
      app.sessions.touch(body.sessionId);

      const cwd = await safeSessionPath(session.workspacePath, body.cwd ?? "");
      return app.processes.runForeground({
        sessionId: session.id,
        command: body.command,
        cwd,
        env: body.env,
        limits: body.limits,
        timeoutMs: body.timeoutMs ?? app.config.execTimeoutMs,
      });
    },
  );
}
