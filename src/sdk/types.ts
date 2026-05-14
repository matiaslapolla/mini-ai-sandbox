/**
 * Wire types for the mini-ai-sandbox SDK.
 *
 * These mirror exactly what the runtime's REST endpoints return — the SDK
 * re-exports the runtime's own type definitions so the contract has a single
 * source of truth. The event contract (`RuntimeEvent` & friends) is re-exported
 * separately by the SDK barrel, straight from `events/schema.ts`.
 */
import type { CronRecord } from "../cron/types.js";
import type { ProcessRecord } from "../process/types.js";
import type { SessionRecord } from "../session/types.js";

export type {
  DeleteResult,
  FileEncoding,
  ReadFileResult,
  TreeNode,
  WriteFileResult,
} from "../workspace/types.js";
export type {
  ForegroundResult,
  ProcessRecord,
  ProcessStatus,
  StartResult,
} from "../process/types.js";
export type { CronRecord, CronStatus } from "../cron/types.js";
export type { SessionRecord, SessionStatus } from "../session/types.js";

// ── Endpoint envelopes (the runtime returns these inline) ─────────────────────

export interface HealthResult {
  status: string;
  version: string;
  uptimeSeconds: number;
}
export interface SessionListResult {
  sessions: SessionRecord[];
}
export interface SessionEndResult {
  id: string;
  ended: boolean;
  purged: boolean;
}
export interface ProcessListResult {
  processes: ProcessRecord[];
}
export interface KillResult {
  processId: string;
  killed: boolean;
}
export interface CronListResult {
  cronJobs: CronRecord[];
}
export interface CronRemoveResult {
  id: string;
  removed: boolean;
}

/** Per-process resource limits (best-effort `ulimit` prelude — see SECURITY.md). */
export interface ResourceLimits {
  cpuSeconds?: number;
  fileSizeKb?: number;
  virtualMemoryKb?: number;
}
