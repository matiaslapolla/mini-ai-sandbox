import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import fp from "fastify-plugin";

/**
 * sqlite plugin. Opens a single `node:sqlite` database (zero npm dependency),
 * enables WAL mode, and applies the schema idempotently. The DB is a
 * write-through audit/history mirror — live process control lives in memory
 * (see ProcessManager). It survives restarts so the runtime can report
 * orphaned processes and reload cron definitions.
 *
 * Schema versioning is intentionally minimal (idempotent CREATE TABLE IF NOT
 * EXISTS). A real migration runner is a documented future improvement.
 *
 * Note: `db.exec()` below is the node:sqlite SQL-execution API — it runs a
 * static schema string, not a shell command.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  status          TEXT NOT NULL,
  workspace_path  TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  last_active_at  TEXT NOT NULL,
  metadata        TEXT
);

CREATE TABLE IF NOT EXISTS processes (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  pid          INTEGER,
  command      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  status       TEXT NOT NULL,
  cwd          TEXT NOT NULL,
  exit_code    INTEGER,
  signal       TEXT,
  reason       TEXT,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  duration_ms  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_processes_session ON processes (session_id);
CREATE INDEX IF NOT EXISTS idx_processes_status ON processes (status);

CREATE TABLE IF NOT EXISTS cron_jobs (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  schedule     TEXT NOT NULL,
  command      TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_run_at  TEXT,
  next_run_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_session ON cron_jobs (session_id);
`;

export const sqlitePlugin = fp(
  (app, _opts, done) => {
    const { dbPath } = app.config;

    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA);

    app.decorate("db", db);

    app.addHook("onClose", (_instance, hookDone) => {
      try {
        db.close();
      } catch (err) {
        app.log.warn({ err }, "error closing sqlite database");
      }
      hookDone();
    });

    app.log.info({ dbPath }, "sqlite database ready");
    done();
  },
  { name: "sqlite" },
);
