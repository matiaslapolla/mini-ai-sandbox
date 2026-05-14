import type { EventBus } from "../events/event-bus.js";
import type { ProcessManager } from "../process/process-manager.js";
import type { SessionManager } from "./session-manager.js";

export interface IdleReaperDeps {
  sessions: SessionManager;
  processes: ProcessManager;
  events: EventBus;
  /** Sessions idle longer than this are reaped. `<= 0` disables the reaper. */
  idleMs: number;
  /** Lead time before the reap deadline at which a `session_idle_warning` fires. */
  warningMs: number;
  /** How often to sweep the active session list. */
  intervalMs: number;
  /** Whether reaping also purges the session's workspace directory from disk. */
  purge: boolean;
}

/**
 * Ends sessions that have gone idle past `SESSION_IDLE_MS`. This is the runtime
 * lifecycle backstop — without it `/workspace` grows unbounded and abandoned
 * shells linger forever.
 *
 * Each sweep, per active session:
 *  - past the idle deadline → reap: SIGTERM its still-running processes (a
 *    process must never outlive its session), then `SessionManager.end()` with
 *    reason `idle_timeout`.
 *  - inside the warning window → emit `session_idle_warning` once.
 *  - active again (idle dropped below the warning window) → clear the warning
 *    latch so a later idle period warns afresh.
 *
 * The sweep timer is `unref`'d — it must never, on its own, keep the process
 * alive — and overlapping sweeps are skipped so a slow `end()` (purge) can't
 * pile up.
 */
export class IdleReaper {
  readonly #sessions: SessionManager;
  readonly #processes: ProcessManager;
  readonly #events: EventBus;
  readonly #idleMs: number;
  /** Idle duration at which the warning fires — `idleMs - warningMs`, floored at 0. */
  readonly #warnThreshold: number;
  readonly #intervalMs: number;
  readonly #purge: boolean;
  /** Sessions already warned this idle period — prevents repeat warnings. */
  readonly #warned = new Set<string>();
  #timer?: NodeJS.Timeout;
  #sweeping = false;

  constructor(deps: IdleReaperDeps) {
    this.#sessions = deps.sessions;
    this.#processes = deps.processes;
    this.#events = deps.events;
    this.#idleMs = deps.idleMs;
    this.#warnThreshold = Math.max(0, deps.idleMs - deps.warningMs);
    this.#intervalMs = Math.max(1, deps.intervalMs);
    this.#purge = deps.purge;
  }

  /** Begin periodic sweeps. No-op when the reaper is disabled (`idleMs <= 0`). */
  start(): void {
    if (this.#idleMs <= 0 || this.#timer) return;
    this.#timer = setInterval(() => void this.sweep(), this.#intervalMs);
    this.#timer.unref();
  }

  /** Stop sweeping. Called from the plugin's onClose hook. */
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /**
   * Run one sweep. Driven by the interval, but also callable directly so a test
   * can trigger a deterministic sweep instead of waiting on wall-clock timing.
   */
  async sweep(): Promise<void> {
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      const now = Date.now();
      // `list()` returns a snapshot, so reaping (which mutates the cache) mid-loop is safe.
      for (const session of this.#sessions.list()) {
        const idleMs = now - Date.parse(session.lastActiveAt);
        if (idleMs >= this.#idleMs) {
          await this.#reap(session.id);
        } else if (idleMs >= this.#warnThreshold) {
          if (!this.#warned.has(session.id)) {
            this.#warned.add(session.id);
            this.#events.emit({
              type: "session_idle_warning",
              sessionId: session.id,
              idleMs,
              reapAt: new Date(Date.parse(session.lastActiveAt) + this.#idleMs).toISOString(),
            });
          }
        } else {
          // Active again — drop the latch so a future idle period warns afresh.
          this.#warned.delete(session.id);
        }
      }
    } finally {
      this.#sweeping = false;
    }
  }

  async #reap(sessionId: string): Promise<void> {
    this.#warned.delete(sessionId);
    // Kill still-running processes first — they must not outlive their session.
    for (const proc of this.#processes.list({ sessionId })) {
      try {
        this.#processes.kill(proc.id, "SIGTERM");
      } catch {
        // Raced to completion between list() and kill() — fine.
      }
    }
    try {
      await this.#sessions.end(sessionId, "idle_timeout", { purge: this.#purge });
    } catch {
      // Raced with an explicit DELETE /sessions/:id — already ended, fine.
    }
  }
}
