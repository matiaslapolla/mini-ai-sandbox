import type { DatabaseSync, StatementSync } from "node:sqlite";
import { Cron } from "croner";
import type { EventBus } from "../events/event-bus.js";
import { CronNotFoundError, ValidationError } from "../lib/errors.js";
import { newCronId } from "../lib/ids.js";
import type { ProcessManager } from "../process/process-manager.js";
import type { SessionManager } from "../session/session-manager.js";
import type { CronRecord } from "./types.js";

interface CronRow {
  id: string;
  session_id: string;
  schedule: string;
  command: string;
  status: string;
  created_at: string;
  last_run_at: string | null;
  next_run_at: string | null;
}

function rowToRecord(row: CronRow): CronRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    schedule: row.schedule,
    command: row.command,
    status: row.status as CronRecord["status"],
    createdAt: row.created_at,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
  };
}

export interface CronManagerDeps {
  db: DatabaseSync;
  events: EventBus;
  sessions: SessionManager;
  processes: ProcessManager;
}

/**
 * Owns scheduled commands. `croner` (dependency-light, no transitive deps) does
 * the cron-expression parsing and scheduling; this manager wires it to the rest
 * of the runtime:
 *
 *  - Definitions persist in the `cron_jobs` sqlite table and are re-armed by
 *    `reload()` on boot — a restart must not drop schedules.
 *  - Each tick runs the command through `ProcessManager` as a `kind: "cron"`
 *    process, so its `process_*` events are linkable via the `processId` on
 *    `cron_executed`.
 *  - The live `#schedulers` map is the in-memory control surface; sqlite is the
 *    durable record.
 */
export class CronManager {
  readonly #db: DatabaseSync;
  readonly #events: EventBus;
  readonly #sessions: SessionManager;
  readonly #processes: ProcessManager;
  /** Live croner schedulers, keyed by cron id. */
  readonly #schedulers = new Map<string, Cron>();

  readonly #insertStmt: StatementSync;
  readonly #updateRunStmt: StatementSync;
  readonly #updateNextRunStmt: StatementSync;
  readonly #removeStmt: StatementSync;
  readonly #selectOneStmt: StatementSync;
  readonly #selectActiveStmt: StatementSync;
  readonly #selectBySessionStmt: StatementSync;

  constructor(deps: CronManagerDeps) {
    this.#db = deps.db;
    this.#events = deps.events;
    this.#sessions = deps.sessions;
    this.#processes = deps.processes;

    this.#insertStmt = this.#db.prepare(
      `INSERT INTO cron_jobs (id, session_id, schedule, command, status, created_at, last_run_at, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#updateRunStmt = this.#db.prepare(
      `UPDATE cron_jobs SET last_run_at = ?, next_run_at = ? WHERE id = ?`,
    );
    this.#updateNextRunStmt = this.#db.prepare(
      `UPDATE cron_jobs SET next_run_at = ? WHERE id = ?`,
    );
    this.#removeStmt = this.#db.prepare(
      `UPDATE cron_jobs SET status = 'removed', next_run_at = NULL WHERE id = ?`,
    );
    this.#selectOneStmt = this.#db.prepare(`SELECT * FROM cron_jobs WHERE id = ?`);
    this.#selectActiveStmt = this.#db.prepare(
      `SELECT * FROM cron_jobs WHERE status = 'active' ORDER BY created_at`,
    );
    this.#selectBySessionStmt = this.#db.prepare(
      `SELECT * FROM cron_jobs WHERE status = 'active' AND session_id = ? ORDER BY created_at`,
    );
  }

  /**
   * Re-arm every active cron job from sqlite. Called once on boot — a restart
   * must not drop schedules. Returns the count restored.
   */
  reload(): number {
    const rows = this.#selectActiveStmt.all() as unknown as CronRow[];
    let restored = 0;
    for (const row of rows) {
      try {
        const job = this.#buildJob(row.id, row.session_id, row.schedule, row.command);
        this.#schedulers.set(row.id, job);
        this.#updateNextRunStmt.run(job.nextRun()?.toISOString() ?? null, row.id);
        restored++;
      } catch (err) {
        // A stored schedule that no longer parses — retire it rather than
        // carrying a dead row that can never fire.
        this.#removeStmt.run(row.id);
        this.#events.emit({
          type: "cron_failed",
          sessionId: row.session_id,
          cronId: row.id,
          message: `failed to reload schedule: ${(err as Error).message}`,
        });
      }
    }
    return restored;
  }

  /** Schedule a new cron job. Validates the session and the cron expression. */
  create(params: { sessionId: string; schedule: string; command: string }): CronRecord {
    // Throws SessionNotFoundError (404) for an unknown or ended session.
    const session = this.#sessions.get(params.sessionId);

    const id = newCronId();
    const createdAt = new Date().toISOString();

    let job: Cron;
    try {
      job = this.#buildJob(id, session.id, params.schedule, params.command);
    } catch (err) {
      throw new ValidationError(`Invalid cron schedule: ${(err as Error).message}`, {
        schedule: params.schedule,
      });
    }
    this.#schedulers.set(id, job);
    const nextRunAt = job.nextRun()?.toISOString() ?? null;

    try {
      this.#insertStmt.run(
        id,
        session.id,
        params.schedule,
        params.command,
        "active",
        createdAt,
        null,
        nextRunAt,
      );
    } catch (err) {
      // Roll the scheduler back so it can't fire against a row that doesn't exist.
      job.stop();
      this.#schedulers.delete(id);
      throw err;
    }

    this.#events.emit({
      type: "cron_scheduled",
      sessionId: session.id,
      cronId: id,
      schedule: params.schedule,
      command: params.command,
      nextRunAt,
    });

    return {
      id,
      sessionId: session.id,
      schedule: params.schedule,
      command: params.command,
      status: "active",
      createdAt,
      lastRunAt: null,
      nextRunAt,
    };
  }

  /** Active cron jobs, optionally scoped to one session. */
  list(opts: { sessionId?: string } = {}): CronRecord[] {
    const rows = (
      opts.sessionId
        ? this.#selectBySessionStmt.all(opts.sessionId)
        : this.#selectActiveStmt.all()
    ) as unknown as CronRow[];
    return rows.map(rowToRecord);
  }

  /** A single cron job — active or removed. Throws CronNotFoundError if unknown. */
  get(id: string): CronRecord {
    const row = this.#selectOneStmt.get(id) as unknown as CronRow | undefined;
    if (!row) throw new CronNotFoundError(id);
    return rowToRecord(row);
  }

  /**
   * Remove a cron job: stop its scheduler and close the row. Idempotent — an
   * already-removed job reports `removed: false`.
   */
  remove(id: string): { id: string; removed: boolean } {
    const row = this.#selectOneStmt.get(id) as unknown as CronRow | undefined;
    if (!row) throw new CronNotFoundError(id);

    const job = this.#schedulers.get(id);
    if (job) {
      job.stop();
      this.#schedulers.delete(id);
    }

    if (row.status !== "active") return { id, removed: false };

    this.#removeStmt.run(id);
    this.#events.emit({ type: "cron_removed", sessionId: row.session_id, cronId: id });
    return { id, removed: true };
  }

  /** Stop every scheduler. Called from the plugin's onClose hook. */
  stopAll(): void {
    for (const job of this.#schedulers.values()) job.stop();
    this.#schedulers.clear();
  }

  /** Count of live schedulers — exposed for diagnostics and tests. */
  get scheduledCount(): number {
    return this.#schedulers.size;
  }

  #buildJob(id: string, sessionId: string, schedule: string, command: string): Cron {
    // `unref`: the scheduler timer must never, on its own, keep the process
    // alive. `catch`: an unexpected throw in a tick must not tear down the
    // scheduler loop — surface it as cron_failed and keep going.
    return new Cron(
      schedule,
      {
        unref: true,
        catch: (err: unknown) => {
          this.#events.emit({
            type: "cron_failed",
            sessionId,
            cronId: id,
            message: `cron tick threw: ${(err as Error).message}`,
          });
        },
      },
      () => this.#tick(id, sessionId, command),
    );
  }

  /**
   * One scheduled execution. Spawns the command through ProcessManager as a
   * `kind: "cron"` process so its `process_*` events link back via `processId`,
   * then records the run. A tick whose session has ended fails and retires the
   * job — it would otherwise fire forever against a dead workspace.
   */
  #tick(id: string, sessionId: string, command: string): void {
    const startedAt = new Date().toISOString();

    let workspacePath: string;
    try {
      workspacePath = this.#sessions.get(sessionId).workspacePath;
    } catch {
      this.#events.emit({
        type: "cron_failed",
        sessionId,
        cronId: id,
        message: "session is no longer active",
      });
      this.remove(id);
      return;
    }

    let processId: string;
    try {
      processId = this.#processes.startCron({
        sessionId,
        command,
        cwd: workspacePath,
      }).processId;
    } catch (err) {
      this.#events.emit({
        type: "cron_failed",
        sessionId,
        cronId: id,
        message: `failed to spawn cron command: ${(err as Error).message}`,
      });
      return;
    }

    const nextRunAt = this.#schedulers.get(id)?.nextRun()?.toISOString() ?? null;
    this.#updateRunStmt.run(startedAt, nextRunAt, id);

    this.#events.emit({
      type: "cron_executed",
      sessionId,
      cronId: id,
      processId,
      startedAt,
    });
  }
}
