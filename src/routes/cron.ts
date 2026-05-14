import type { FastifyInstance } from "fastify";

interface CreateBody {
  sessionId: string;
  schedule: string;
  command: string;
}

/**
 * Scheduled-command control + the snapshot endpoints (`/cron/list`,
 * `/cron/:id`) a consumer uses to reconstruct cron state on connect.
 */
export async function cronRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/cron/create",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "schedule", "command"],
          properties: {
            sessionId: { type: "string" },
            schedule: { type: "string", minLength: 1 },
            command: { type: "string", minLength: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const body = request.body as CreateBody;
      // `create` validates the session (404) and the cron expression (400).
      const record = app.cron.create(body);
      app.sessions.touch(body.sessionId);
      reply.code(201).send(record);
    },
  );

  app.get(
    "/cron/list",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { sessionId: { type: "string" } },
        },
      },
    },
    async (request) => {
      const { sessionId } = request.query as { sessionId?: string };
      return { cronJobs: app.cron.list({ sessionId }) };
    },
  );

  app.post(
    "/cron/remove",
    {
      schema: {
        body: {
          type: "object",
          required: ["cronId"],
          properties: { cronId: { type: "string" } },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const { cronId } = request.body as { cronId: string };
      return app.cron.remove(cronId);
    },
  );

  app.get("/cron/:id", async (request) => {
    const { id } = request.params as { id: string };
    return app.cron.get(id);
  });
}
