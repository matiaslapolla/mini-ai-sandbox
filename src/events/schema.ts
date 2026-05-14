/**
 * THE EVENT CONTRACT.
 *
 * Every observable runtime fact is one of these events. The SSE endpoint streams
 * them; the EventBus buffers them for replay; the Phase 5 client SDK re-exports
 * this file verbatim. Treat changes here as breaking API changes.
 *
 * Design notes:
 *  - `id` is a monotonic integer (NOT a uuid) so consumers can order events and
 *    detect gaps. It is unique per runtime process and resets on restart — which
 *    is why `runtime_started` exists: it tells consumers "every id before this is
 *    from a dead runtime, re-sync from REST snapshots."
 *  - Process events key on `processId` (runtime-assigned, stable) — never on
 *    `pid`, which the OS reuses and which is meaningless after a restart.
 *  - stdout/stderr carry a per-process `seq` so a session-filtered consumer can
 *    detect intra-process gaps without scanning the global id space.
 *  - File paths in events are always relative to the session root (never absolute
 *    — that would leak the workspace layout and break reconstruction).
 */

/** Common envelope stamped onto every event by the EventBus. */
export interface EventEnvelope {
  /** Monotonic integer, unique per runtime process. */
  id: number;
  /** ISO 8601 timestamp. */
  ts: string;
  /** Session the event belongs to, or null for runtime-global events. */
  sessionId: string | null;
}

export type ProcessKind = "foreground" | "background" | "cron";
export type ProcessExitReason =
  | "exited"
  | "killed"
  | "timeout"
  | "runtime_shutdown"
  | "spawn_error";
export type SessionEndReason = "idle_timeout" | "explicit" | "runtime_shutdown";
export type LogLevel = "debug" | "info" | "warn" | "error";

// ── Runtime-global ────────────────────────────────────────────────────────────

export interface RuntimeStartedEvent {
  type: "runtime_started";
  version: string;
  pid: number;
  startedAt: string;
  /** Coarse feature flags so a consumer knows what this runtime build supports. */
  capabilities: string[];
}
export interface RuntimeStoppingEvent {
  type: "runtime_stopping";
  reason: string;
}
export interface RuntimeLogEvent {
  type: "runtime_log";
  level: LogLevel;
  message: string;
  detail?: Record<string, unknown>;
}
/** A background failure that isn't tied to a single HTTP response. */
export interface ErrorEvent {
  type: "error";
  scope: string;
  message: string;
  code?: string;
  detail?: Record<string, unknown>;
}
/** Emitted to a single subscriber when its requested replay id predates the buffer. */
export interface StreamResetEvent {
  type: "stream_reset";
  reason: string;
  oldestAvailableId: number | null;
}

// ── Sessions ──────────────────────────────────────────────────────────────────

export interface SessionStartedEvent {
  type: "session_started";
  createdAt: string;
  workspacePath: string;
}
export interface SessionIdleWarningEvent {
  type: "session_idle_warning";
  idleMs: number;
  reapAt: string;
}
export interface SessionEndedEvent {
  type: "session_ended";
  reason: SessionEndReason;
}

// ── Processes ─────────────────────────────────────────────────────────────────

export interface ProcessStartedEvent {
  type: "process_started";
  processId: string;
  pid: number;
  command: string;
  cwd: string;
  kind: ProcessKind;
  startedAt: string;
}
export interface StdoutEvent {
  type: "stdout";
  processId: string;
  seq: number;
  chunk: string;
}
export interface StderrEvent {
  type: "stderr";
  processId: string;
  seq: number;
  chunk: string;
}
export interface ProcessExitedEvent {
  type: "process_exited";
  processId: string;
  pid: number;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  reason: ProcessExitReason;
}

// ── Files ─────────────────────────────────────────────────────────────────────

export interface FileCreatedEvent {
  type: "file_created";
  path: string;
  size: number;
}
export interface FileModifiedEvent {
  type: "file_modified";
  path: string;
  size: number;
}
export interface FileDeletedEvent {
  type: "file_deleted";
  path: string;
}
export interface FileRenamedEvent {
  type: "file_renamed";
  fromPath: string;
  toPath: string;
}

// ── Cron ──────────────────────────────────────────────────────────────────────

export interface CronScheduledEvent {
  type: "cron_scheduled";
  cronId: string;
  schedule: string;
  command: string;
  nextRunAt: string | null;
}
export interface CronExecutedEvent {
  type: "cron_executed";
  cronId: string;
  /** Links to the process_* events for this run. */
  processId: string;
  startedAt: string;
}
export interface CronFailedEvent {
  type: "cron_failed";
  cronId: string;
  message: string;
}
export interface CronRemovedEvent {
  type: "cron_removed";
  cronId: string;
}

// ── Browser ───────────────────────────────────────────────────────────────────

export interface BrowserLaunchedEvent {
  type: "browser_launched";
}
export interface BrowserNavigatedEvent {
  type: "browser_navigated";
  url: string;
  status: number | null;
}
export interface BrowserScreenshotEvent {
  type: "browser_screenshot";
  /** Path relative to the session root where the screenshot was written. */
  artifactPath: string;
}
export interface BrowserConsoleEvent {
  type: "browser_console";
  level: string;
  text: string;
}
export interface BrowserClosedEvent {
  type: "browser_closed";
}
export interface BrowserErrorEvent {
  type: "browser_error";
  message: string;
}

// ── Tool adapter (Phase 5) ────────────────────────────────────────────────────

export interface ToolExecutionEvent {
  type: "tool_execution";
  toolName: string;
  status: "started" | "completed" | "failed";
  durationMs?: number;
  detail?: Record<string, unknown>;
}

// ── Unions ────────────────────────────────────────────────────────────────────

/** Discriminated union of every event body (no envelope). */
export type EventBody =
  | RuntimeStartedEvent
  | RuntimeStoppingEvent
  | RuntimeLogEvent
  | ErrorEvent
  | StreamResetEvent
  | SessionStartedEvent
  | SessionIdleWarningEvent
  | SessionEndedEvent
  | ProcessStartedEvent
  | StdoutEvent
  | StderrEvent
  | ProcessExitedEvent
  | FileCreatedEvent
  | FileModifiedEvent
  | FileDeletedEvent
  | FileRenamedEvent
  | CronScheduledEvent
  | CronExecutedEvent
  | CronFailedEvent
  | CronRemovedEvent
  | BrowserLaunchedEvent
  | BrowserNavigatedEvent
  | BrowserScreenshotEvent
  | BrowserConsoleEvent
  | BrowserClosedEvent
  | BrowserErrorEvent
  | ToolExecutionEvent;

export type EventType = EventBody["type"];

/**
 * Exhaustive registry of every event type. The `Record<EventType, true>` shape
 * forces this to stay complete — TypeScript errors if an event type is added to
 * `EventBody` but not here (and rejects any key not in the union). `EVENT_TYPES`
 * / `isEventType` give the SSE route a runtime check for the `?types=` filter.
 */
const EVENT_TYPE_REGISTRY: Record<EventType, true> = {
  runtime_started: true,
  runtime_stopping: true,
  runtime_log: true,
  error: true,
  stream_reset: true,
  session_started: true,
  session_idle_warning: true,
  session_ended: true,
  process_started: true,
  stdout: true,
  stderr: true,
  process_exited: true,
  file_created: true,
  file_modified: true,
  file_deleted: true,
  file_renamed: true,
  cron_scheduled: true,
  cron_executed: true,
  cron_failed: true,
  cron_removed: true,
  browser_launched: true,
  browser_navigated: true,
  browser_screenshot: true,
  browser_console: true,
  browser_closed: true,
  browser_error: true,
  tool_execution: true,
};

export const EVENT_TYPES: ReadonlySet<EventType> = new Set(
  Object.keys(EVENT_TYPE_REGISTRY) as EventType[],
);

export function isEventType(value: string): value is EventType {
  return EVENT_TYPES.has(value as EventType);
}

/** A fully-stamped event as it appears on the wire. */
export type RuntimeEvent = EventEnvelope & EventBody;

/** What callers pass to EventBus.emit() — a body plus an optional sessionId. */
export type EmitInput = EventBody & { sessionId?: string | null };
