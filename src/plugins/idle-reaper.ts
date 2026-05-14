import fp from "fastify-plugin";
import { IdleReaper } from "../session/idle-reaper.js";

/**
 * Idle-reaper plugin. Constructs the IdleReaper, starts its sweep timer, and
 * decorates it (so a consumer/test can force a sweep). Registered after
 * session-manager and process-manager — reaping ends sessions and kills their
 * processes. The onClose hook stops the timer before the runtime exits.
 */
export const idleReaperPlugin = fp(
  (app, _opts, done) => {
    const reaper = new IdleReaper({
      sessions: app.sessions,
      processes: app.processes,
      events: app.events,
      idleMs: app.config.sessionIdleMs,
      warningMs: app.config.sessionIdleWarningMs,
      intervalMs: app.config.sessionReaperIntervalMs,
      purge: app.config.sessionReapPurge,
    });

    reaper.start();
    app.decorate("idleReaper", reaper);

    app.addHook("onClose", async () => {
      reaper.stop();
    });

    app.log.info(
      {
        idleMs: app.config.sessionIdleMs,
        intervalMs: app.config.sessionReaperIntervalMs,
        enabled: app.config.sessionIdleMs > 0,
      },
      "idle reaper ready",
    );
    done();
  },
  { name: "idle-reaper", dependencies: ["event-bus", "session-manager", "process-manager"] },
);
