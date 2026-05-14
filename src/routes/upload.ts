import type { FastifyInstance } from "fastify";
import { ValidationError } from "../lib/errors.js";

/**
 * POST /upload?sessionId=&path= — multipart file upload.
 *
 * `sessionId` and the target `path` (a directory inside the session) are query
 * params, NOT multipart fields — that sidesteps the field-ordering footgun
 * where the file part can arrive before the fields. The multipart body carries
 * exactly one file.
 */
export async function uploadRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/upload",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["sessionId"],
          properties: {
            sessionId: { type: "string" },
            path: { type: "string", default: "" },
          },
        },
      },
    },
    async (request, reply) => {
      const { sessionId, path: targetDir } = request.query as {
        sessionId: string;
        path?: string;
      };
      const session = app.sessions.get(sessionId);
      app.sessions.touch(sessionId);

      if (!request.isMultipart()) {
        throw new ValidationError("Expected a multipart/form-data request");
      }
      const data = await request.file();
      if (!data) {
        throw new ValidationError("No file found in the multipart upload");
      }

      const result = await app.workspace.acceptUpload(
        session,
        targetDir ?? "",
        data.filename,
        data.file,
      );
      reply.code(201).send(result);
    },
  );
}
