/**
 * Domain error hierarchy. Every SandboxError carries an HTTP status and a
 * stable machine-readable `code` — the error-handler plugin maps these onto
 * the HTTP response without a giant switch statement at each route.
 */
export abstract class SandboxError extends Error {
  abstract readonly statusCode: number;
  abstract readonly code: string;
  /** Optional structured detail surfaced to the caller (must be safe to expose). */
  readonly detail?: Record<string, unknown>;

  constructor(message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.detail = detail;
  }
}

export class InvalidSessionIdError extends SandboxError {
  readonly statusCode = 400;
  readonly code = "invalid_session_id";
  constructor(raw: unknown) {
    super(`Invalid session id: must match ^[A-Za-z0-9_-]{1,64}$`, { received: String(raw) });
  }
}

export class PathTraversalError extends SandboxError {
  readonly statusCode = 400;
  readonly code = "path_traversal";
  constructor(userPath: string) {
    super(`Path escapes the session workspace`, { path: userPath });
  }
}

export class ValidationError extends SandboxError {
  readonly statusCode = 400;
  readonly code = "validation_error";
}

export class SessionNotFoundError extends SandboxError {
  readonly statusCode = 404;
  readonly code = "session_not_found";
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`, { sessionId });
  }
}

export class FileNotFoundError extends SandboxError {
  readonly statusCode = 404;
  readonly code = "file_not_found";
  constructor(path: string) {
    super(`File not found: ${path}`, { path });
  }
}

export class ProcessNotFoundError extends SandboxError {
  readonly statusCode = 404;
  readonly code = "process_not_found";
  constructor(processId: string) {
    super(`Process not found: ${processId}`, { processId });
  }
}

export class CronNotFoundError extends SandboxError {
  readonly statusCode = 404;
  readonly code = "cron_not_found";
  constructor(cronId: string) {
    super(`Cron job not found: ${cronId}`, { cronId });
  }
}

export class TimeoutError extends SandboxError {
  readonly statusCode = 504;
  readonly code = "timeout";
}

export class PayloadTooLargeError extends SandboxError {
  readonly statusCode = 413;
  readonly code = "payload_too_large";
}

export class UnauthorizedError extends SandboxError {
  readonly statusCode = 401;
  readonly code = "unauthorized";
  constructor(message = "Invalid or missing runtime token") {
    super(message);
  }
}

export class ConflictError extends SandboxError {
  readonly statusCode = 409;
  readonly code = "conflict";
}
