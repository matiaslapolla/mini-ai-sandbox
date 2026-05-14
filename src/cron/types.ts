/**
 * `active` — scheduled and live in memory. `removed` — explicitly removed (or
 * retired because its session ended / its schedule stopped parsing). Removed
 * rows are kept in sqlite for history; only `active` jobs are re-armed on boot.
 */
export type CronStatus = "active" | "removed";

/**
 * A scheduled command. Definitions persist in the `cron_jobs` sqlite table and
 * are reloaded on boot — a restart must not drop schedules. `nextRunAt` is a
 * cache of the croner scheduler's next fire time, refreshed after every tick.
 */
export interface CronRecord {
  id: string;
  sessionId: string;
  /** Cron expression (5- or 6-field; 6-field includes seconds). */
  schedule: string;
  /** Shell command run via `bash -c` in the session workspace on each tick. */
  command: string;
  status: CronStatus;
  createdAt: string;
  /** ISO timestamp of the most recent tick, or null if it has never run. */
  lastRunAt: string | null;
  /** ISO timestamp of the next scheduled tick, or null when there is none. */
  nextRunAt: string | null;
}
