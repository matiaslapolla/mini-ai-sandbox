import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InvalidSessionIdError, PathTraversalError } from "../../src/lib/errors.js";
import {
  assertRealpathContained,
  relativeToSession,
  resolveInSession,
  safeSessionPath,
  sanitizeSessionId,
  sessionRoot,
} from "../../src/lib/paths.js";

describe("sanitizeSessionId", () => {
  it("accepts valid ids", () => {
    expect(sanitizeSessionId("abc")).toBe("abc");
    expect(sanitizeSessionId("sess_1a2b-3c4d_EF")).toBe("sess_1a2b-3c4d_EF");
    expect(sanitizeSessionId("A".repeat(64))).toHaveLength(64);
  });

  it("rejects traversal and malformed ids", () => {
    const bad = ["", "..", "../x", "a/b", "a b", "a.b", "a/../b", "A".repeat(65), "x\0y", "/abs"];
    for (const value of bad) {
      expect(() => sanitizeSessionId(value), value).toThrow(InvalidSessionIdError);
    }
    expect(() => sanitizeSessionId(123)).toThrow(InvalidSessionIdError);
    expect(() => sanitizeSessionId(null)).toThrow(InvalidSessionIdError);
  });
});

describe("sessionRoot", () => {
  it("joins workspace root with a validated id", () => {
    expect(sessionRoot("/ws", "abc")).toBe(path.join("/ws", "abc"));
  });
  it("rejects an invalid session id", () => {
    expect(() => sessionRoot("/ws", "../etc")).toThrow(InvalidSessionIdError);
  });
});

describe("resolveInSession", () => {
  const root = path.resolve("/tmp/ws/sess1");

  it("resolves nested and trivial paths", () => {
    expect(resolveInSession(root, "a/b.txt")).toBe(path.join(root, "a/b.txt"));
    expect(resolveInSession(root, "")).toBe(root);
    expect(resolveInSession(root, ".")).toBe(root);
    expect(resolveInSession(root, "./x")).toBe(path.join(root, "x"));
  });

  it("rejects traversal, absolute paths, and null bytes", () => {
    const bad = ["..", "../other", "a/../../b", "/etc/passwd", "x\0y"];
    for (const value of bad) {
      expect(() => resolveInSession(root, value), value).toThrow(PathTraversalError);
    }
  });

  it("rejects sibling-prefix escapes", () => {
    // Must not allow escaping /tmp/ws/sess1 into the sibling /tmp/ws/sess1evil.
    expect(() => resolveInSession(root, "../sess1evil/x")).toThrow(PathTraversalError);
  });
});

describe("relativeToSession", () => {
  it("returns POSIX-style relative paths", () => {
    const root = path.resolve("/tmp/ws/s1");
    expect(relativeToSession(root, path.join(root, "a", "b.txt"))).toBe("a/b.txt");
    expect(relativeToSession(root, root)).toBe("");
  });
});

describe("assertRealpathContained + safeSessionPath", () => {
  let base: string;
  let root: string;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "paths-test-"));
    root = path.join(base, "sess1");
    await mkdir(path.join(root, "ok"), { recursive: true });
    await mkdir(path.join(base, "outside"), { recursive: true });
    await writeFile(path.join(base, "outside", "secret.txt"), "secret");
    // A symlink that lives *inside* the session but points *outside* it.
    await symlink(path.join(base, "outside"), path.join(root, "escape"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("allows real paths inside the session (even non-existent ones)", async () => {
    await expect(
      assertRealpathContained(root, path.join(root, "a/b/c.txt")),
    ).resolves.toBeUndefined();
  });

  it("rejects a path that escapes via a symlink", async () => {
    await expect(
      assertRealpathContained(root, path.join(root, "escape", "secret.txt")),
    ).rejects.toThrow(PathTraversalError);
  });

  it("safeSessionPath runs both the lexical and realpath checks", async () => {
    await expect(safeSessionPath(root, "ok/file.txt")).resolves.toBe(
      path.join(root, "ok/file.txt"),
    );
    await expect(safeSessionPath(root, "../x")).rejects.toThrow(PathTraversalError);
    await expect(safeSessionPath(root, "escape/secret.txt")).rejects.toThrow(
      PathTraversalError,
    );
  });
});
