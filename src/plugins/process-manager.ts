import fp from "fastify-plugin";
import { ProcessManager } from "../process/process-manager.js";

/**
 * Process manager plugin. The onClose hook terminates every live process
 * before the runtime exits — registered after event-bus/sqlite so it closes
 * before them (the bus must still be alive to receive `process_exited`).
 */
export const processManagerPlugin = fp(
  (app, _opts, done) => {
    const manager = new ProcessManager({
      db: app.db,
      events: app.events,
      killGraceMs: app.config.processKillGraceMs,
      maxOutputBytes: app.config.execMaxOutputBytes,
    });

    app.decorate("processes", manager);

    app.addHook("onClose", async () => {
      await manager.shutdownAll();
    });

    app.log.info("process manager ready");
    done();
  },
  { name: "process-manager", dependencies: ["event-bus", "sqlite"] },
);
