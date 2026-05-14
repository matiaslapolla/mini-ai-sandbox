import fp from "fastify-plugin";
import { WorkspaceManager } from "../workspace/workspace-manager.js";

/**
 * Workspace manager plugin. Stateless aside from the EventBus reference — all
 * per-session state is the filesystem itself.
 */
export const workspaceManagerPlugin = fp(
  (app, _opts, done) => {
    app.decorate("workspace", new WorkspaceManager({ events: app.events }));
    app.log.info("workspace manager ready");
    done();
  },
  { name: "workspace-manager", dependencies: ["event-bus"] },
);
