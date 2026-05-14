import type { ProcessExitReason, ProcessKind } from "../events/schema.js";

export type ProcessStatus = "running" | "exited" | "orphaned";

/**
 * The full record for a process — live or historical. The in-memory registry
 * holds these for running processes; sqlite mirrors all of them for history
 * and post-restart reconstruction.
 *
 * `reason` is null while running, a ProcessExitReason once exited, or the
 * literal "orphaned" for processes that were still running when a previous
 * runtime process died (their PIDs are meaningless now).
 */
export interface ProcessRecord {
  id: string;
  sessionId: string;
  pid: number | null;
  command: string;
  kind: ProcessKind;
  status: ProcessStatus;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  reason: ProcessExitReason | "orphaned" | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
}

/** Synchronous result of a foreground /exec call. */
export interface ForegroundResult {
  processId: string;
  exitCode: number | null;
  signal: string | null;
  reason: ProcessExitReason;
  durationMs: number;
  /** Accumulated stdout, capped at config.execMaxOutputBytes. */
  stdout: string;
  /** Accumulated stderr, capped at config.execMaxOutputBytes. */
  stderr: string;
  /** True when stdout or stderr hit the cap — the SSE stream still has it all. */
  truncated: boolean;
}

/** Result of starting a background process. */
export interface StartResult {
  processId: string;
  pid: number | null;
}
