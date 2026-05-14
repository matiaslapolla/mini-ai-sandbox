export type SessionStatus = "active" | "ended";

/**
 * A session is a path-isolated workspace directory plus its lifecycle metadata.
 * The in-memory cache holds only `active` sessions; `ended` ones live on in
 * sqlite for history/reconstruction.
 */
export interface SessionRecord {
  id: string;
  status: SessionStatus;
  /** Absolute, realpath-verified workspace directory inside the container. */
  workspacePath: string;
  createdAt: string;
  lastActiveAt: string;
  metadata: Record<string, unknown> | null;
}
