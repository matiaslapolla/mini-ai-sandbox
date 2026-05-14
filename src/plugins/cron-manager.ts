import fp from "fastify-plugin";
import { CronManager } from "../cron/cron-manager.js";

/**
 * Cron manager plugin. Constructs the CronManager, re-arms persisted schedules
 * from sqlite (`reload()`), and decorates it. Registered after session-manager
 * and process-manager — a cron tick resolves its session and spawns through
 * both. The onClose hook stops every scheduler before the runtime exits.
 */
export const cronManagerPlugin = fp(
  (app, _opts, done) => {
    const manager = new CronManager({
      db: app.db,
      events: app.events,
      sessions: app.sessions,
      processes: app.processes,
    });

    const restored = manager.reload();
    app.decorate("cron", manager);

    app.addHook("onClose", async () => {
      manager.stopAll();
    });

    app.log.info({ restored }, "cron manager ready");
    done();
  },
  {
    name: "cron-manager",
    dependencies: ["event-bus", "sqlite", "session-manager", "process-manager"],
  },
);
