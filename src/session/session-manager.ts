import { mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { EventBus } from "../events/event-bus.js";
import type { SessionEndReason } from "../events/schema.js";
import { ConflictError, SessionNotFoundError } from "../lib/errors.js";
import { newSessionId } from "../lib/ids.js";
import { sanitizeSessionId } from "../lib/paths.js";
import type { SessionRecord, SessionStatus } from "./types.js";

interface SessionRow {
  id: string;
  status: string;
  workspace_path: string;
  created_at: string;
  last_active_at: string;
  metadata: string | null;
}

function rowToRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    status: row.status as SessionStatus,
    workspacePath: row.workspace_path,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
  };
}

export interface SessionManagerDeps {
  workspaceRoot: string;
  db: DatabaseSync;
  events: EventBus;
}

/**
 * Owns session lifecycle: directory creation under WORKSPACE_ROOT, the sqlite
 * metadata mirror, and `session_*` events.
 *
 * The in-memory cache is the source of truth for *active* sessions and is
 * warmed from sqlite on construction — so sessions survive a runtime restart
 * (their directories persist on the workspace volume).
 */
export class SessionManager {
  readonly #workspaceRoot: string;
  readonly #db: DatabaseSync;
  readonly #events: EventBus;
  readonly #cache = new Map<string, SessionRecord>();

  readonly #insertStmt: StatementSync;
  readonly #updateStatusStmt: StatementSync;
  readonly #touchStmt: StatementSync;

  constructor(deps: SessionManagerDeps) {
    this.#workspaceRoot = deps.workspaceRoot;
    this.#db = deps.db;
    this.#events = deps.events;

    this.#insertStmt = this.#db.prepare(
      `INSERT INTO sessions (id, status, workspace_path, created_at, last_active_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.#updateStatusStmt = this.#db.prepare(
      `UPDATE sessions SET status = ?, last_active_at = ? WHERE id = ?`,
    );
    this.#touchStmt = this.#db.prepare(
      `UPDATE sessions SET last_active_at = ? WHERE id = ?`,
    );

    // Warm the cache with sessions that survived a restart. node:sqlite returns
    // untyped row objects, so the cast goes through `unknown` — the schema in
    // sqlite.ts is the source of truth for these column names.
    const rows = this.#db
      .prepare(`SELECT * FROM sessions WHERE status = 'active'`)
      .all() as unknown as SessionRow[];
    for (const row of rows) {
      this.#cache.set(row.id, rowToRecord(row));
    }
  }

  /** All currently-active sessions. */
  list(): SessionRecord[] {
    return [...this.#cache.values()];
  }

  /** Active session lookup. Throws SessionNotFoundError if missing or ended. */
  get(id: string): SessionRecord {
    const sanitized = sanitizeSessionId(id);
    const record = this.#cache.get(sanitized);
    if (!record || record.status !== "active") {
      throw new SessionNotFoundError(sanitized);
    }
    return record;
  }

  /** Absolute, realpath-verified workspace directory for a session. */
  rootOf(id: string): string {
    return this.get(id).workspacePath;
  }

  async create(
    opts: { id?: string; metadata?: Record<string, unknown> } = {},
  ): Promise<SessionRecord> {
    const id = opts.id ? sanitizeSessionId(opts.id) : newSessionId();
    if (this.#cache.has(id)) {
      throw new ConflictError(`Session already exists: ${id}`, { sessionId: id });
    }

    const dir = path.join(this.#workspaceRoot, id);
    await mkdir(dir, { recursive: true });
    // Store the realpath so containment checks have a stable, symlink-free base.
    const workspacePath = await realpath(dir);

    const now = new Date().toISOString();
    const record: SessionRecord = {
      id,
      status: "active",
      workspacePath,
      createdAt: now,
      lastActiveAt: now,
      metadata: opts.metadata ?? null,
    };

    this.#insertStmt.run(
      id,
      record.status,
      workspacePath,
      now,
      now,
      record.metadata ? JSON.stringify(record.metadata) : null,
    );
    this.#cache.set(id, record);

    this.#events.emit({
      type: "session_started",
      sessionId: id,
      createdAt: now,
      workspacePath,
    });
    return record;
  }

  /** Mark a session as recently active. No-op for unknown/ended sessions. */
  touch(id: string): void {
    const record = this.#cache.get(id);
    if (!record) return;
    const now = new Date().toISOString();
    record.lastActiveAt = now;
    this.#touchStmt.run(now, id);
  }

  /**
   * End a session. With `purge`, the workspace directory is deleted from disk;
   * otherwise the files are left in place and only the lifecycle row is closed.
   */
  async end(
    id: string,
    reason: SessionEndReason,
    opts: { purge?: boolean } = {},
  ): Promise<void> {
    const sanitized = sanitizeSessionId(id);
    const record = this.#cache.get(sanitized);
    if (!record || record.status !== "active") {
      throw new SessionNotFoundError(sanitized);
    }

    const now = new Date().toISOString();
    record.status = "ended";
    record.lastActiveAt = now;
    this.#updateStatusStmt.run("ended", now, sanitized);
    this.#cache.delete(sanitized);

    if (opts.purge) {
      await rm(record.workspacePath, { recursive: true, force: true });
    }

    this.#events.emit({ type: "session_ended", sessionId: sanitized, reason });
  }
}
