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

/** Resolve once an event matching `predicate` is emitted (or reject on timeout). */
function waitForEvent(
  app: TestApp["app"],
  predicate: (e: RuntimeEvent) => boolean,
  timeoutMs = 5000,
): Promise<RuntimeEvent> {
  return new Promise((resolve, reject) => {
    let unsub = (): void => {};
    const timer = setTimeout(() => {
      unsub();
      reject(new Error("waitForEvent timed out"));
    }, timeoutMs);
    unsub = app.events.subscribe({}, (e) => {
      if (predicate(e)) {
        clearTimeout(timer);
        unsub();
        resolve(e);
      }
    });
  });
}

describe("background processes", () => {
  it("starts a background process and lists it as running", async () => {
    ctx = await buildTestApp({ PROCESS_KILL_GRACE_MS: "200" });
    const sid = await newSession(ctx.app);

    const start = await ctx.app.inject({
      method: "POST",
      url: "/process/start",
      payload: { sessionId: sid, command: "sleep 30" },
    });
    expect(start.statusCode).toBe(201);
    const { processId, pid } = start.json();
    expect(processId).toMatch(/^proc_/);
    expect(typeof pid).toBe("number");

    const list = await ctx.app.inject({ method: "GET", url: `/process/list?sessionId=${sid}` });
    const procs = list.json().processes;
    expect(procs).toHaveLength(1);
    expect(procs[0]).toMatchObject({ id: processId, status: "running", kind: "background" });

    const one = await ctx.app.inject({ method: "GET", url: `/process/${processId}` });
    expect(one.json().status).toBe("running");
  });

  it("kills a background process and emits process_exited (reason: killed)", async () => {
    ctx = await buildTestApp({ PROCESS_KILL_GRACE_MS: "200" });
    const sid = await newSession(ctx.app);
    const start = await ctx.app.inject({
      method: "POST",
      url: "/process/start",
      payload: { sessionId: sid, command: "sleep 30" },
    });
    const { processId } = start.json();

    const exited = waitForEvent(
      ctx.app,
      (e) => e.type === "process_exited" && e.processId === processId,
    );
    const kill = await ctx.app.inject({
      method: "POST",
      url: "/process/kill",
      payload: { processId },
    });
    expect(kill.json()).toMatchObject({ processId, killed: true });

    const evt = await exited;
    expect(evt).toMatchObject({ type: "process_exited", reason: "killed" });
  });

  it("kill is idempotent for an already-finished process", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const start = await ctx.app.inject({
      method: "POST",
      url: "/process/start",
      payload: { sessionId: sid, command: "true" },
    });
    const { processId } = start.json();
    await waitForEvent(ctx.app, (e) => e.type === "process_exited" && e.processId === processId);

    const kill = await ctx.app.inject({
      method: "POST",
      url: "/process/kill",
      payload: { processId },
    });
    expect(kill.statusCode).toBe(200);
    expect(kill.json()).toMatchObject({ processId, killed: false });
  });

  it("404s when killing an unknown process", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/process/kill",
      payload: { processId: "proc_does-not-exist" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("includeFinished surfaces exited processes from the sqlite mirror", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const start = await ctx.app.inject({
      method: "POST",
      url: "/process/start",
      payload: { sessionId: sid, command: "true" },
    });
    const { processId } = start.json();
    await waitForEvent(ctx.app, (e) => e.type === "process_exited" && e.processId === processId);

    const without = await ctx.app.inject({ method: "GET", url: "/process/list" });
    expect(without.json().processes).toHaveLength(0);

    const withFinished = await ctx.app.inject({
      method: "GET",
      url: "/process/list?includeFinished=true",
    });
    const ids = withFinished.json().processes.map((p: { id: string }) => p.id);
    expect(ids).toContain(processId);
  });

  it("terminates running processes on runtime shutdown", async () => {
    ctx = await buildTestApp({ PROCESS_KILL_GRACE_MS: "200" });
    const sid = await newSession(ctx.app);
    const start = await ctx.app.inject({
      method: "POST",
      url: "/process/start",
      payload: { sessionId: sid, command: "sleep 30" },
    });
    const { processId } = start.json();

    const exited = waitForEvent(
      ctx.app,
      (e) => e.type === "process_exited" && e.processId === processId,
    );
    await ctx.app.close(); // onClose → ProcessManager.shutdownAll()
    const evt = await exited;
    expect(evt).toMatchObject({ type: "process_exited", reason: "runtime_shutdown" });
  });
});
