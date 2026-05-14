import type { FastifyInstance } from "fastify";
import type { SessionRecord } from "../session/types.js";

/**
 * Session lifecycle + the snapshot endpoints a consumer uses to reconstruct
 * state on connect (alongside the SSE replay buffer).
 */
function toDto(session: SessionRecord) {
  return {
    id: session.id,
    status: session.status,
    workspacePath: session.workspacePath,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    metadata: session.metadata,
  };
}

export async function sessionRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/sessions",
    {
      schema: {
        body: {
          type: "object",
          properties: {
            id: { type: "string" },
            metadata: { type: "object", additionalProperties: true },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        id?: string;
        metadata?: Record<string, unknown>;
      };
      const session = await app.sessions.create({ id: body.id, metadata: body.metadata });
      reply.code(201).send(toDto(session));
    },
  );

  app.get("/sessions", async () => ({
    sessions: app.sessions.list().map(toDto),
  }));

  app.get("/sessions/:id", async (request) => {
    const { id } = request.params as { id: string };
    return toDto(app.sessions.get(id));
  });

  app.delete(
    "/sessions/:id",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { purge: { type: "boolean", default: false } },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const { purge } = request.query as { purge?: boolean };
      await app.sessions.end(id, "explicit", { purge: purge ?? false });
      return { id, ended: true, purged: purge ?? false };
    },
  );
}
