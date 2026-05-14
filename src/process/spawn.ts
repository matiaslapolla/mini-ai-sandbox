import { type ChildProcess, spawn } from "node:child_process";
import { buildChildEnv } from "../lib/env.js";

export interface ResourceLimits {
  /** ulimit -t: max CPU seconds. Safe and effective. */
  cpuSeconds?: number;
  /** ulimit -f: max file size in KB. */
  fileSizeKb?: number;
  /**
   * ulimit -v: max virtual memory in KB. Blunt — JITs and Node reserve large
   * virtual address space and may be killed spuriously. Opt-in; container-level
   * `--memory` is the real boundary.
   */
  virtualMemoryKb?: number;
}

export interface SpawnOptions {
  /** Shell command string, run via `bash -c`. */
  command: string;
  /** Absolute working directory — the caller must keep this session-contained. */
  cwd: string;
  /** Extra env vars merged on top of the allowlist (see lib/env.ts). */
  env?: Record<string, string>;
  limits?: ResourceLimits;
}

/**
 * Translate ResourceLimits into a `ulimit` shell prelude. ulimit failures are
 * swallowed (`2>/dev/null`) — not every limit is settable on every host.
 */
function ulimitPrelude(limits?: ResourceLimits): string {
  if (!limits) return "";
  const parts: string[] = [];
  if (limits.cpuSeconds !== undefined) parts.push(`ulimit -t ${limits.cpuSeconds}`);
  if (limits.fileSizeKb !== undefined) parts.push(`ulimit -f ${limits.fileSizeKb}`);
  if (limits.virtualMemoryKb !== undefined) parts.push(`ulimit -v ${limits.virtualMemoryKb}`);
  if (parts.length === 0) return "";
  return `${parts.map((p) => `${p} 2>/dev/null`).join("; ")}; `;
}

/**
 * Spawn a shell command. Always `bash -c` (predictable — no profile sourcing),
 * cwd pinned by the caller to a session-contained directory, environment
 * reduced to the allowlist so no runtime secrets leak to children. stdin is
 * closed; stdout/stderr are piped for the caller to wire into events.
 *
 * Always `detached: true` — the child leads its own process group, so the
 * ProcessManager can signal the *whole tree* with one `process.kill(-pid)`.
 * That keeps a timed-out `bash -c "a; b"` from orphaning `b`. The caller
 * `unref()`s background processes; foreground ones are still awaited.
 */
export function spawnCommand(opts: SpawnOptions): ChildProcess {
  const script = `${ulimitPrelude(opts.limits)}${opts.command}`;
  return spawn("bash", ["-c", script], {
    cwd: opts.cwd,
    env: buildChildEnv(opts.env),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
