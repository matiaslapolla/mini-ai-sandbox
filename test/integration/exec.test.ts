import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/events/schema.js";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;

afterEach(async () => {
  await ctx?.cleanup();
  ctx = undefined;
});

async function newSession(app: TestApp["app"], id = "s1"): Promise<string> {
  await app.inject({ method: "POST", url: "/sessions", payload: { id } });
  return id;
}

describe("POST /exec", () => {
  it("runs a command and returns stdout + exit code", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: sid, command: "echo hello" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.stdout).toBe("hello\n");
    expect(body.exitCode).toBe(0);
    expect(body.reason).toBe("exited");
    expect(body.processId).toMatch(/^proc_/);
  });

  it("captures stderr and non-zero exit codes", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: sid, command: "echo oops >&2; exit 3" },
    });
    const body = res.json();
    expect(body.stderr).toBe("oops\n");
    expect(body.exitCode).toBe(3);
  });

  it("runs in the session workspace (cwd is pinned there)", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: sid, command: "echo made > out.txt" },
    });
    const read = await ctx.app.inject({
      method: "POST",
      url: "/files/read",
      payload: { sessionId: sid, path: "out.txt" },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().content).toBe("made\n");
  });

  it("emits process_started, stdout, and process_exited", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const events: RuntimeEvent[] = [];
    ctx.app.events.subscribe({}, (e) => events.push(e));

    await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: sid, command: "echo streamed" },
    });

    const types = events.map((e) => e.type);
    expect(types).toContain("process_started");
    expect(types).toContain("stdout");
    expect(types).toContain("process_exited");
    expect(events.find((e) => e.type === "stdout")).toMatchObject({
      chunk: "streamed\n",
      seq: 0,
    });
  });

  it("times out a long command via SIGTERM escalation", async () => {
    ctx = await buildTestApp({ PROCESS_KILL_GRACE_MS: "200" });
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: sid, command: "sleep 10", timeoutMs: 200 },
    });
    const body = res.json();
    expect(body.reason).toBe("timeout");
    expect(body.signal).toBe("SIGTERM");
  });

  it("404s for a missing session", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: "ghost", command: "echo hi" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects a cwd that escapes the session", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/exec",
      payload: { sessionId: sid, command: "echo hi", cwd: "../.." },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("path_traversal");
  });
});
