import type { FastifyInstance } from "fastify";
import type { FileEncoding } from "../workspace/types.js";

const ENCODING_SCHEMA = { type: "string", enum: ["utf8", "base64"], default: "utf8" } as const;

/**
 * File CRUD inside a session workspace. Every route resolves the session first
 * (404 if it doesn't exist), marks it active, then delegates to WorkspaceManager
 * — which owns path safety and `file_*` event emission.
 */
export async function fileRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/files/read",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "path"],
          properties: {
            sessionId: { type: "string" },
            path: { type: "string" },
            encoding: ENCODING_SCHEMA,
          },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const { sessionId, path, encoding } = request.body as {
        sessionId: string;
        path: string;
        encoding: FileEncoding;
      };
      const session = app.sessions.get(sessionId);
      app.sessions.touch(sessionId);
      return app.workspace.readFile(session, path, encoding);
    },
  );

  app.post(
    "/files/write",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "path", "content"],
          properties: {
            sessionId: { type: "string" },
            path: { type: "string" },
            content: { type: "string" },
            encoding: ENCODING_SCHEMA,
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { sessionId, path, content, encoding } = request.body as {
        sessionId: string;
        path: string;
        content: string;
        encoding: FileEncoding;
      };
      const session = app.sessions.get(sessionId);
      app.sessions.touch(sessionId);
      const result = await app.workspace.writeFile(session, path, content, encoding);
      reply.code(result.created ? 201 : 200).send(result);
    },
  );

  app.post(
    "/files/delete",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "path"],
          properties: {
            sessionId: { type: "string" },
            path: { type: "string" },
            recursive: { type: "boolean", default: false },
          },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const { sessionId, path, recursive } = request.body as {
        sessionId: string;
        path: string;
        recursive?: boolean;
      };
      const session = app.sessions.get(sessionId);
      app.sessions.touch(sessionId);
      return app.workspace.deleteFile(session, path, recursive ?? false);
    },
  );

  app.get(
    "/files/tree",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["sessionId"],
          properties: {
            sessionId: { type: "string" },
            path: { type: "string", default: "" },
            maxDepth: { type: "integer", minimum: 1, maximum: 32 },
          },
        },
      },
    },
    async (request) => {
      const { sessionId, path, maxDepth } = request.query as {
        sessionId: string;
        path?: string;
        maxDepth?: number;
      };
      const session = app.sessions.get(sessionId);
      app.sessions.touch(sessionId);
      return app.workspace.tree(session, path ?? "", { maxDepth });
    },
  );
}
