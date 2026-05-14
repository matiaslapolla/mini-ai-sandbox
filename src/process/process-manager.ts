import type { ChildProcess } from "node:child_process";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { EventBus } from "../events/event-bus.js";
import type { ProcessExitReason, ProcessKind } from "../events/schema.js";
import { ProcessNotFoundError } from "../lib/errors.js";
import { newProcessId } from "../lib/ids.js";
import { type ResourceLimits, spawnCommand } from "./spawn.js";
import type { ForegroundResult, ProcessRecord, ProcessStatus, StartResult } from "./types.js";

interface ProcessRow {
  id: string;
  session_id: string;
  pid: number | null;
  command: string;
  kind: string;
  status: string;
  cwd: string;
  exit_code: number | null;
  signal: string | null;
  reason: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
}

function rowToRecord(row: ProcessRow): ProcessRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    pid: row.pid,
    command: row.command,
    kind: row.kind as ProcessRecord["kind"],
    status: row.status as ProcessStatus,
    cwd: row.cwd,
    exitCode: row.exit_code,
    signal: row.signal,
    reason: row.reason as ProcessRecord["reason"],
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
  };
}

/** A running process plus the runtime handles needed to manage it. */
interface LiveProcess {
  record: ProcessRecord;
  child: ChildProcess;
  /** Shared stdout+stderr ordinal — lets a consumer reconstruct true output order. */
  seq: number;
  /** Pending SIGKILL escalation timer, if any. */
  killTimer?: NodeJS.Timeout;
  /** Set when the runtime is shutting this process down (drives the exit reason). */
  shuttingDown: boolean;
}

export interface ProcessManagerDeps {
  db: DatabaseSync;
  events: EventBus;
  killGraceMs: number;
  maxOutputBytes: number;
}

/** Parameters for launching a process. `cwd` is absolute and pre-resolved by the route. */
export interface LaunchParams {
  sessionId: string;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  limits?: ResourceLimits;
}

/**
 * Owns process lifecycle for both foreground (`/exec`) and background
 * (`/process/start`) commands.
 *
 *  - The in-memory `#registry` is the source of truth for *live* control —
 *    PIDs don't survive a restart, so a durable store can't drive kill/signal.
 *  - sqlite is a write-through history mirror. On construction, any row left in
 *    `running` state belonged to a dead runtime and is marked `orphaned`.
 *  - stdout/stderr are streamed to the EventBus as they arrive; foreground also
 *    accumulates a capped copy for the synchronous HTTP response.
 *  - Background processes are spawned `detached` (own process group) and
 *    `unref`'d so they outlive the request; the manager still holds the handle.
 */
export class ProcessManager {
  readonly #db: DatabaseSync;
  readonly #events: EventBus;
  readonly #killGraceMs: number;
  readonly #maxOutputBytes: number;
  readonly #registry = new Map<string, LiveProcess>();

  readonly #insertStmt: StatementSync;
  readonly #finishStmt: StatementSync;
  readonly #selectOneStmt: StatementSync;
  readonly #selectFinishedStmt: StatementSync;

  constructor(deps: ProcessManagerDeps) {
    this.#db = deps.db;
    this.#events = deps.events;
    this.#killGraceMs = deps.killGraceMs;
    this.#maxOutputBytes = deps.maxOutputBytes;

    this.#insertStmt = this.#db.prepare(
      `INSERT INTO processes (id, session_id, pid, command, kind, status, cwd, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#finishStmt = this.#db.prepare(
      `UPDATE processes SET status = ?, exit_code = ?, signal = ?, reason = ?,
       ended_at = ?, duration_ms = ? WHERE id = ?`,
    );
    this.#selectOneStmt = this.#db.prepare(`SELECT * FROM processes WHERE id = ?`);
    this.#selectFinishedStmt = this.#db.prepare(
      `SELECT * FROM processes WHERE status != 'running' ORDER BY started_at DESC LIMIT 500`,
    );

    // Any process still 'running' in sqlite belonged to a previous runtime
    // process — its PID is meaningless now. Mark it orphaned for honest
    // reconstruction.
    this.#db
      .prepare(`UPDATE processes SET status = 'orphaned', reason = 'orphaned' WHERE status = 'running'`)
      .run();
  }

  /** Spawn, register, persist, and wire stdout/stderr → events. */
  #launch(params: LaunchParams, kind: ProcessKind): LiveProcess {
    const id = newProcessId();
    const startedAt = new Date().toISOString();
    const child = spawnCommand({
      command: params.command,
      cwd: params.cwd,
      env: params.env,
      limits: params.limits,
    });

    const record: ProcessRecord = {
      id,
      sessionId: params.sessionId,
      pid: child.pid ?? null,
      command: params.command,
      kind,
      status: "running",
      cwd: params.cwd,
      exitCode: null,
      signal: null,
      reason: null,
      startedAt,
      endedAt: null,
      durationMs: null,
    };
    const live: LiveProcess = { record, child, seq: 0, shuttingDown: false };
    this.#registry.set(id, live);

    this.#insertStmt.run(
      id,
      params.sessionId,
      record.pid,
      params.command,
      kind,
      "running",
      params.cwd,
      startedAt,
    );

    this.#events.emit({
      type: "process_started",
      sessionId: params.sessionId,
      processId: id,
      pid: record.pid ?? -1,
      command: params.command,
      cwd: params.cwd,
      kind,
      startedAt,
    });

    child.stdout?.on("data", (buf: Buffer) => {
      this.#events.emit({
        type: "stdout",
        sessionId: params.sessionId,
        processId: id,
        seq: live.seq++,
        chunk: buf.toString("utf8"),
      });
    });
    child.stderr?.on("data", (buf: Buffer) => {
      this.#events.emit({
        type: "stderr",
        sessionId: params.sessionId,
        processId: id,
        seq: live.seq++,
        chunk: buf.toString("utf8"),
      });
    });
    child.on("error", (err) => {
      this.#finalize(live, { code: null, signal: null, reason: "spawn_error" });
      this.#events.emit({
        type: "error",
        scope: "process",
        sessionId: params.sessionId,
        message: `Failed to spawn process: ${err.message}`,
        detail: { processId: id },
      });
    });

    // Foreground processes are awaited by the request; detached ones
    // (background, cron) outlive it — don't let them pin the event loop.
    if (kind !== "foreground") child.unref();
    return live;
  }

  /** Idempotently mark a process finished: update record + sqlite, emit, deregister. */
  #finalize(
    live: LiveProcess,
    exit: { code: number | null; signal: string | null; reason: ProcessExitReason },
  ): void {
    if (live.record.status !== "running") return;

    if (live.killTimer) {
      clearTimeout(live.killTimer);
      live.killTimer = undefined;
    }

    const endedAt = new Date().toISOString();
    const durationMs = Date.parse(endedAt) - Date.parse(live.record.startedAt);
    const reason = live.shuttingDown ? "runtime_shutdown" : exit.reason;

    live.record.status = "exited";
    live.record.exitCode = exit.code;
    live.record.signal = exit.signal;
    live.record.reason = reason;
    live.record.endedAt = endedAt;
    live.record.durationMs = durationMs;

    this.#finishStmt.run("exited", exit.code, exit.signal, reason, endedAt, durationMs, live.record.id);
    this.#registry.delete(live.record.id);

    this.#events.emit({
      type: "process_exited",
      sessionId: live.record.sessionId,
      processId: live.record.id,
      pid: live.record.pid ?? -1,
      exitCode: exit.code,
      signal: exit.signal,
      durationMs,
      reason,
    });
  }

  /**
   * Signal a process's whole group. Every process is spawned detached (its own
   * group leader), so `process.kill(-pid)` reaches the command and anything it
   * spawned — no orphans.
   */
  #signalTree(live: LiveProcess, signal: NodeJS.Signals): void {
    const pid = live.child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return; // already gone
      this.#events.emit({
        type: "error",
        scope: "process",
        sessionId: live.record.sessionId,
        message: `Failed to signal process: ${(err as Error).message}`,
        detail: { processId: live.record.id, signal },
      });
    }
  }

  /**
   * Run a foreground command to completion. Streams output to the EventBus and
   * also returns a capped copy in the result. An optional timeout escalates
   * SIGTERM → SIGKILL.
   */
  async runForeground(
    params: LaunchParams & { timeoutMs?: number },
  ): Promise<ForegroundResult> {
    const live = this.#launch(params, "foreground");
    const { child, record } = live;

    let stdout = "";
    let stderr = "";
    let truncated = false;
    const cap = this.#maxOutputBytes;
    child.stdout?.on("data", (buf: Buffer) => {
      if (stdout.length < cap) stdout += buf.toString("utf8");
      else truncated = true;
    });
    child.stderr?.on("data", (buf: Buffer) => {
      if (stderr.length < cap) stderr += buf.toString("utf8");
      else truncated = true;
    });

    let timedOut = false;
    if (params.timeoutMs && params.timeoutMs > 0) {
      live.killTimer = setTimeout(() => {
        timedOut = true;
        this.#signalTree(live, "SIGTERM");
        live.killTimer = setTimeout(() => this.#signalTree(live, "SIGKILL"), this.#killGraceMs);
      }, params.timeoutMs);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      child.once("close", (code, signal) => {
        if (record.status === "running") {
          const reason: ProcessExitReason = timedOut ? "timeout" : signal ? "killed" : "exited";
          this.#finalize(live, { code, signal: signal ?? null, reason });
        }
        done();
      });
      // `error` is handled in #launch (finalizes as spawn_error); just unblock.
      child.once("error", done);
    });

    return {
      processId: record.id,
      exitCode: record.exitCode,
      signal: record.signal,
      reason: (record.reason as ProcessExitReason | null) ?? "exited",
      durationMs: record.durationMs ?? 0,
      stdout,
      stderr,
      truncated,
    };
  }

  /**
   * Start a detached, request-outliving process. Background (`/process/start`)
   * and cron-tick processes share this lifecycle — only the `kind` differs.
   */
  #startDetached(params: LaunchParams, kind: "background" | "cron"): StartResult {
    const live = this.#launch(params, kind);
    live.child.once("close", (code, signal) => {
      if (live.record.status === "running") {
        this.#finalize(live, {
          code,
          signal: signal ?? null,
          reason: signal ? "killed" : "exited",
        });
      }
    });
    return { processId: live.record.id, pid: live.record.pid };
  }

  /** Start a detached background process. Returns immediately. */
  startBackground(params: LaunchParams): StartResult {
    return this.#startDetached(params, "background");
  }

  /** Start a cron-tick process — same lifecycle as a background process. */
  startCron(params: LaunchParams): StartResult {
    return this.#startDetached(params, "cron");
  }

  /**
   * Kill a process by id. Idempotent: killing an already-finished process is a
   * no-op success. Sends `signal` (default SIGTERM) and escalates to SIGKILL
   * after the grace period if the process is still alive.
   */
  kill(processId: string, signal: NodeJS.Signals = "SIGTERM"): { processId: string; killed: boolean } {
    const live = this.#registry.get(processId);
    if (!live) {
      // Already finished? Idempotent success. Truly unknown? 404.
      const row = this.#selectOneStmt.get(processId);
      if (row) return { processId, killed: false };
      throw new ProcessNotFoundError(processId);
    }

    this.#signalTree(live, signal);
    if (live.killTimer) clearTimeout(live.killTimer);
    live.killTimer = setTimeout(() => {
      if (this.#registry.has(processId)) this.#signalTree(live, "SIGKILL");
    }, this.#killGraceMs);

    return { processId, killed: true };
  }

  /** A single process record — from the live registry, falling back to sqlite. */
  get(processId: string): ProcessRecord {
    const live = this.#registry.get(processId);
    if (live) return { ...live.record };
    const row = this.#selectOneStmt.get(processId) as unknown as ProcessRow | undefined;
    if (!row) throw new ProcessNotFoundError(processId);
    return rowToRecord(row);
  }

  /** List processes — live ones always, finished ones when requested. */
  list(opts: { sessionId?: string; includeFinished?: boolean } = {}): ProcessRecord[] {
    let result: ProcessRecord[] = [...this.#registry.values()].map((l) => ({ ...l.record }));
    if (opts.includeFinished) {
      const rows = this.#selectFinishedStmt.all() as unknown as ProcessRow[];
      result = [...result, ...rows.map(rowToRecord)];
    }
    if (opts.sessionId) {
      result = result.filter((r) => r.sessionId === opts.sessionId);
    }
    return result;
  }

  /**
   * Terminate every live process: SIGTERM the lot, wait the grace period,
   * SIGKILL survivors, then force-finalize any straggler whose `close` event
   * never arrived. Called from the plugin's onClose hook.
   */
  async shutdownAll(): Promise<void> {
    const live = [...this.#registry.values()];
    if (live.length === 0) return;

    for (const lp of live) {
      lp.shuttingDown = true;
      this.#signalTree(lp, "SIGTERM");
    }
    await sleep(this.#killGraceMs);

    for (const lp of [...this.#registry.values()]) {
      this.#signalTree(lp, "SIGKILL");
    }
    await sleep(200);

    for (const lp of [...this.#registry.values()]) {
      this.#finalize(lp, { code: null, signal: "SIGKILL", reason: "runtime_shutdown" });
    }
  }

  /** Count of currently-running processes. */
  get runningCount(): number {
    return this.#registry.size;
  }
}
