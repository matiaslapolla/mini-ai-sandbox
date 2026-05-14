import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config.js";
import type { CronManager } from "../cron/cron-manager.js";
import type { EventBus } from "../events/event-bus.js";
import type { ProcessManager } from "../process/process-manager.js";
import type { IdleReaper } from "../session/idle-reaper.js";
import type { SessionManager } from "../session/session-manager.js";
import type { WorkspaceManager } from "../workspace/workspace-manager.js";

/**
 * Decorator augmentation. Each manager plugin decorates the Fastify instance so
 * routes can reach it as `app.<name>` without import spaghetti. Later phases add
 * `browser` here.
 */
declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    events: EventBus;
    db: DatabaseSync;
    sessions: SessionManager;
    workspace: WorkspaceManager;
    processes: ProcessManager;
    cron: CronManager;
    idleReaper: IdleReaper;
  }
}
