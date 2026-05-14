import { realpath } from "node:fs/promises";
import path from "node:path";
import { InvalidSessionIdError, PathTraversalError } from "./errors.js";

/**
 * Path sanitization — the single enforced session boundary at the API layer.
 *
 * In the single-container model a "session" is a directory, not an OS-level
 * sandbox. These functions are the only thing standing between a user-supplied
 * path and the rest of the filesystem, so every file/upload/download/exec route
 * MUST funnel its paths through here. A bug in this file is a containment breach.
 *
 * Two layers of defense:
 *   1. resolveInSession() — synchronous lexical check (rejects `..`, absolute
 *      paths, null bytes; verifies the resolved path is lexically contained).
 *   2. assertRealpathContained() — async check that follows symlinks, so a
 *      symlink *inside* the workspace pointing *outside* it is caught.
 * Routes should call both: (1) always, (2) before the actual fs operation.
 */

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Validate a session id (also user input — `../../etc` is the same attack). */
export function sanitizeSessionId(raw: unknown): string {
  if (typeof raw !== "string" || !SESSION_ID_RE.test(raw)) {
    throw new InvalidSessionIdError(raw);
  }
  return raw;
}

/** Absolute path of a session's workspace directory. */
export function sessionRoot(workspaceRoot: string, sessionId: string): string {
  return path.join(workspaceRoot, sanitizeSessionId(sessionId));
}

/**
 * Resolve a user-supplied relative path within a session root and verify
 * lexical containment. Throws PathTraversalError on any escape attempt.
 * `userPath` of "" or "." resolves to the session root itself.
 */
export function resolveInSession(sessionRootAbs: string, userPath: string): string {
  if (typeof userPath !== "string") {
    throw new PathTraversalError(String(userPath));
  }
  if (userPath.includes("\0")) {
    throw new PathTraversalError(userPath);
  }
  if (path.isAbsolute(userPath)) {
    throw new PathTraversalError(userPath);
  }

  const resolved = path.resolve(sessionRootAbs, userPath);

  // The `+ path.sep` guard stops "/ws/sess1evil" from matching "/ws/sess1".
  if (resolved !== sessionRootAbs && !resolved.startsWith(sessionRootAbs + path.sep)) {
    throw new PathTraversalError(userPath);
  }
  return resolved;
}

/**
 * Follow symlinks and verify the *real* path is still inside the session root.
 *
 * The target may not exist yet (e.g. a file about to be written), so we walk up
 * to the deepest existing ancestor, realpath that, and check containment. If a
 * symlink anywhere in the chain points outside the workspace, the ancestor's
 * realpath reveals it.
 */
export async function assertRealpathContained(
  sessionRootAbs: string,
  resolved: string,
): Promise<void> {
  const realRoot = await realpath(sessionRootAbs);

  let probe = resolved;
  for (;;) {
    try {
      const real = await realpath(probe);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw new PathTraversalError(resolved);
      }
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        const parent = path.dirname(probe);
        if (parent === probe) {
          // Walked all the way to the filesystem root without finding an
          // existing ancestor — should be impossible if realRoot exists.
          throw new PathTraversalError(resolved);
        }
        probe = parent;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Convenience: resolve + realpath-check in one call. Returns the resolved
 * absolute path. Use this for the common case; use the two functions
 * separately only when you need the resolved path before the async check.
 */
export async function safeSessionPath(
  sessionRootAbs: string,
  userPath: string,
): Promise<string> {
  const resolved = resolveInSession(sessionRootAbs, userPath);
  await assertRealpathContained(sessionRootAbs, resolved);
  return resolved;
}

/** Path relative to the session root, always POSIX-style, for event payloads. */
export function relativeToSession(sessionRootAbs: string, absPath: string): string {
  const rel = path.relative(sessionRootAbs, absPath);
  return rel.split(path.sep).join("/");
}
