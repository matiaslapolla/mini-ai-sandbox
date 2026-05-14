import { mkdirSync } from "node:fs";
import fp from "fastify-plugin";
import { SessionManager } from "../session/session-manager.js";

/**
 * Session manager plugin. Ensures WORKSPACE_ROOT exists, constructs the
 * SessionManager (which warms its cache from sqlite), and decorates it.
 */
export const sessionManagerPlugin = fp(
  (app, _opts, done) => {
    mkdirSync(app.config.workspaceRoot, { recursive: true });

    const manager = new SessionManager({
      workspaceRoot: app.config.workspaceRoot,
      db: app.db,
      events: app.events,
    });

    app.decorate("sessions", manager);
    app.log.info({ restored: manager.list().length }, "session manager ready");
    done();
  },
  { name: "session-manager", dependencies: ["event-bus", "sqlite"] },
);
