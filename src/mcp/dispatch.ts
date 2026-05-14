import type { FastifyInstance } from "fastify";
import { ValidationError } from "../lib/errors.js";
import { safeSessionPath } from "../lib/paths.js";
import type { ResourceLimits } from "../process/spawn.js";
import type { FileEncoding } from "../workspace/types.js";

/**
 * Executes one MCP tool call against the runtime's managers, in-process.
 *
 * The `/mcp` endpoint runs inside the runtime, so this dispatches straight to
 * `app.sessions` / `app.workspace` / `app.processes` / `app.cron` — no HTTP
 * round-trip. It mirrors the thin glue the REST routes use (session lookup,
 * `touch`, `safeSessionPath`); the managers do the real validation and event
 * emission, so behaviour stays identical to the REST surface.
 *
 * Tool names and argument shapes match `SANDBOX_TOOLS` in `sdk/tools.ts` — the
 * one catalog that also backs the SDK's HTTP tool adapter.
 */
export async function dispatchTool(
  app: FastifyInstance,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    // ── Sessions ─────────────────────────────────────────────────────────────
    case "sandbox_create_session":
      return app.sessions.create({
        id: args.id as string | undefined,
        metadata: args.metadata as Record<string, unknown> | undefined,
      });

    case "sandbox_list_sessions":
      return { sessions: app.sessions.list() };

    case "sandbox_end_session": {
      const id = args.sessionId as string;
      const purge = (args.purge as boolean | undefined) ?? false;
      await app.sessions.end(id, "explicit", { purge });
      return { id, ended: true, purged: purge };
    }

    // ── Exec & processes ─────────────────────────────────────────────────────
    case "sandbox_exec": {
      const session = app.sessions.get(args.sessionId as string);
      app.sessions.touch(session.id);
      const cwd = await safeSessionPath(session.workspacePath, (args.cwd as string) ?? "");
      return app.processes.runForeground({
        sessionId: session.id,
        command: args.command as string,
        cwd,
        env: args.env as Record<string, string> | undefined,
        limits: args.limits as ResourceLimits | undefined,
        timeoutMs: (args.timeoutMs as number | undefined) ?? app.config.execTimeoutMs,
      });
    }

    case "sandbox_start_process": {
      const session = app.sessions.get(args.sessionId as string);
      app.sessions.touch(session.id);
      const cwd = await safeSessionPath(session.workspacePath, (args.cwd as string) ?? "");
      return app.processes.startBackground({
        sessionId: session.id,
        command: args.command as string,
        cwd,
        env: args.env as Record<string, string> | undefined,
        limits: args.limits as ResourceLimits | undefined,
      });
    }

    case "sandbox_kill_process":
      return app.processes.kill(
        args.processId as string,
        (args.signal as NodeJS.Signals | undefined) ?? "SIGTERM",
      );

    case "sandbox_list_processes":
      return {
        processes: app.processes.list({
          sessionId: args.sessionId as string | undefined,
          includeFinished: (args.includeFinished as boolean | undefined) ?? false,
        }),
      };

    // ── Files ────────────────────────────────────────────────────────────────
    case "sandbox_read_file": {
      const session = app.sessions.get(args.sessionId as string);
      app.sessions.touch(session.id);
      return app.workspace.readFile(
        session,
        args.path as string,
        (args.encoding as FileEncoding | undefined) ?? "utf8",
      );
    }

    case "sandbox_write_file": {
      const session = app.sessions.get(args.sessionId as string);
      app.sessions.touch(session.id);
      return app.workspace.writeFile(
        session,
        args.path as string,
        args.content as string,
        (args.encoding as FileEncoding | undefined) ?? "utf8",
      );
    }

    case "sandbox_delete_file": {
      const session = app.sessions.get(args.sessionId as string);
      app.sessions.touch(session.id);
      return app.workspace.deleteFile(
        session,
        args.path as string,
        (args.recursive as boolean | undefined) ?? false,
      );
    }

    case "sandbox_list_files": {
      const session = app.sessions.get(args.sessionId as string);
      app.sessions.touch(session.id);
      return app.workspace.tree(session, (args.path as string | undefined) ?? "", {
        maxDepth: args.maxDepth as number | undefined,
      });
    }

    // ── Cron ─────────────────────────────────────────────────────────────────
    case "sandbox_create_cron": {
      const record = app.cron.create({
        sessionId: args.sessionId as string,
        schedule: args.schedule as string,
        command: args.command as string,
      });
      app.sessions.touch(record.sessionId);
      return record;
    }

    case "sandbox_list_cron":
      return { cronJobs: app.cron.list({ sessionId: args.sessionId as string | undefined }) };

    case "sandbox_remove_cron":
      return app.cron.remove(args.cronId as string);

    default:
      throw new ValidationError(`Unknown tool: ${name}`);
  }
}
