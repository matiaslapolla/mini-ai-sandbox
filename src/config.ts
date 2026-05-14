import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Runtime configuration. Built once at boot from environment variables.
 * Every value has a safe default except RUNTIME_TOKEN, which is intentionally
 * nullable — an unset token means the API is unauthenticated (a loud warning
 * is logged at boot in that case).
 */
export interface Config {
  nodeEnv: "development" | "production" | "test";
  host: string;
  port: number;
  /** Absolute path under which every session workspace directory lives. */
  workspaceRoot: string;
  /** Absolute path for runtime state (sqlite db, etc). Kept out of session dirs. */
  stateDir: string;
  /** sqlite database path, or ":memory:" for tests. */
  dbPath: string;
  /** Bearer token required on every API call. null = unauthenticated (dev only). */
  runtimeToken: string | null;
  logLevel: string;
  version: string;
  /** Number of recent events retained in the EventBus ring buffer for SSE replay. */
  eventBufferSize: number;
  /** Default wall-clock timeout for foreground /exec commands. */
  execTimeoutMs: number;
  /** Cap on stdout/stderr accumulated into a synchronous /exec HTTP response. */
  execMaxOutputBytes: number;
  /** Global request body size limit (Fastify bodyLimit). */
  bodyLimitBytes: number;
  /** Max size of a single uploaded file. */
  maxUploadBytes: number;
  /** Idle duration after which a session is eligible for reaping. `<= 0` disables the reaper. */
  sessionIdleMs: number;
  /** Lead time before the reap deadline at which a `session_idle_warning` fires. */
  sessionIdleWarningMs: number;
  /** How often the idle reaper sweeps the active session list. */
  sessionReaperIntervalMs: number;
  /** Whether reaping an idle session also purges its workspace directory. */
  sessionReapPurge: boolean;
  /** Grace period between SIGTERM and SIGKILL when terminating a process. */
  processKillGraceMs: number;
}

function readPackageVersion(): string {
  try {
    // Resolves correctly both from src/ (dev) and dist/ (built): ../package.json.
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value: string | undefined, fallback: string): string {
  return value === undefined || value.trim() === "" ? fallback : value;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return value === "true" || value === "1";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawNodeEnv = str(env.NODE_ENV, "development");
  const nodeEnv: Config["nodeEnv"] =
    rawNodeEnv === "production" || rawNodeEnv === "test" ? rawNodeEnv : "development";

  const workspaceRoot = path.resolve(str(env.WORKSPACE_ROOT, "/workspace"));
  const stateDir = path.resolve(str(env.STATE_DIR, path.join(workspaceRoot, ".sandbox")));
  const dbPath = env.DB_PATH ?? path.join(stateDir, "runtime.db");

  const token = env.RUNTIME_TOKEN?.trim();

  return {
    nodeEnv,
    host: str(env.HOST, "0.0.0.0"),
    port: num(env.PORT, 8080),
    workspaceRoot,
    stateDir,
    dbPath,
    runtimeToken: token && token.length > 0 ? token : null,
    logLevel: str(env.LOG_LEVEL, nodeEnv === "test" ? "silent" : "info"),
    version: readPackageVersion(),
    eventBufferSize: num(env.EVENT_BUFFER_SIZE, 1000),
    execTimeoutMs: num(env.EXEC_TIMEOUT_MS, 120_000),
    execMaxOutputBytes: num(env.EXEC_MAX_OUTPUT_BYTES, 1_048_576),
    bodyLimitBytes: num(env.BODY_LIMIT_BYTES, 1_048_576),
    maxUploadBytes: num(env.MAX_UPLOAD_BYTES, 104_857_600),
    sessionIdleMs: num(env.SESSION_IDLE_MS, 1_800_000),
    sessionIdleWarningMs: num(env.SESSION_IDLE_WARNING_MS, 300_000),
    sessionReaperIntervalMs: num(env.SESSION_REAPER_INTERVAL_MS, 60_000),
    sessionReapPurge: bool(env.SESSION_REAP_PURGE, false),
    processKillGraceMs: num(env.PROCESS_KILL_GRACE_MS, 5_000),
  };
}
