import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { RuntimeEvent } from "../../src/events/schema.js";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;

afterEach(async () => {
  const current = ctx;
  ctx = undefined;
  await current?.cleanup();
});

async function newSession(app: TestApp["app"], id = "s1"): Promise<string> {
  await app.inject({ method: "POST", url: "/sessions", payload: { id } });
  return id;
}

/** Resolve once an event matching `predicate` is emitted (or reject on timeout). */
function waitForEvent(
  app: TestApp["app"],
  predicate: (e: RuntimeEvent) => boolean,
  timeoutMs = 8000,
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

describe("cron jobs", () => {
  it("creates a schedule and emits cron_scheduled", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);

    const scheduled = waitForEvent(ctx.app, (e) => e.type === "cron_scheduled");
    const res = await ctx.app.inject({
      method: "POST",
      url: "/cron/create",
      payload: { sessionId: sid, schedule: "0 0 * * *", command: "echo daily" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toMatch(/^cron_/);
    expect(body).toMatchObject({ sessionId: sid, status: "active", command: "echo daily" });
    expect(typeof body.nextRunAt).toBe("string");
    expect((await scheduled as { cronId: string }).cronId).toBe(body.id);

    const list = await ctx.app.inject({ method: "GET", url: `/cron/list?sessionId=${sid}` });
    expect(list.json().cronJobs).toHaveLength(1);
  });

  it("rejects an invalid cron expression with 400", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/cron/create",
      payload: { sessionId: sid, schedule: "not a cron", command: "true" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("404s when scheduling against an unknown session", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/cron/create",
      payload: { sessionId: "ghost", schedule: "* * * * *", command: "true" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("runs a scheduled command, linking cron_executed to a kind:cron process", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const events: RuntimeEvent[] = [];
    ctx.app.events.subscribe({}, (e) => events.push(e));

    const res = await ctx.app.inject({
      method: "POST",
      url: "/cron/create",
      payload: { sessionId: sid, schedule: "* * * * * *", command: "true" },
    });
    const cronId = res.json().id as string;

    const executed = await waitForEvent(
      ctx.app,
      (e) => e.type === "cron_executed" && e.cronId === cronId,
    );
    if (executed.type !== "cron_executed") throw new Error("unreachable");

    // The tick must spawn a kind:"cron" process whose process_started carries
    // the same processId — that's how a consumer links the run to its output.
    const started = events.find(
      (e) => e.type === "process_started" && e.processId === executed.processId,
    );
    expect(started).toMatchObject({ kind: "cron", sessionId: sid });

    // Stop the every-second job so it doesn't keep firing through teardown.
    await ctx.app.inject({ method: "POST", url: "/cron/remove", payload: { cronId } });
  });

  it("removes a job idempotently and emits cron_removed", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/cron/create",
      payload: { sessionId: sid, schedule: "0 0 * * *", command: "true" },
    });
    const cronId = res.json().id as string;

    const removed = waitForEvent(ctx.app, (e) => e.type === "cron_removed" && e.cronId === cronId);
    const first = await ctx.app.inject({
      method: "POST",
      url: "/cron/remove",
      payload: { cronId },
    });
    expect(first.json()).toMatchObject({ id: cronId, removed: true });
    await removed;

    const second = await ctx.app.inject({
      method: "POST",
      url: "/cron/remove",
      payload: { cronId },
    });
    expect(second.json()).toMatchObject({ id: cronId, removed: false });

    const list = await ctx.app.inject({ method: "GET", url: "/cron/list" });
    expect(list.json().cronJobs).toHaveLength(0);
  });

  it("404s on get/remove of an unknown cron id", async () => {
    ctx = await buildTestApp();
    const get = await ctx.app.inject({ method: "GET", url: "/cron/cron_nope" });
    expect(get.statusCode).toBe(404);
    const removal = await ctx.app.inject({
      method: "POST",
      url: "/cron/remove",
      payload: { cronId: "cron_nope" },
    });
    expect(removal.statusCode).toBe(404);
  });

  it("reloads persisted schedules after a restart", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "sandbox-cron-"));
    const env = {
      NODE_ENV: "test",
      WORKSPACE_ROOT: workspaceRoot,
      DB_PATH: path.join(workspaceRoot, "runtime.db"),
      LOG_LEVEL: "silent",
    };

    // First runtime: create a session + cron, then shut down.
    const app1 = await buildApp(loadConfig(env));
    await app1.inject({ method: "POST", url: "/sessions", payload: { id: "s1" } });
    const created = await app1.inject({
      method: "POST",
      url: "/cron/create",
      payload: { sessionId: "s1", schedule: "0 0 * * *", command: "echo persisted" },
    });
    const cronId = created.json().id as string;
    expect(app1.cron.scheduledCount).toBe(1);
    await app1.close();

    // Second runtime against the same sqlite file: the schedule must re-arm.
    const app2 = await buildApp(loadConfig(env));
    try {
      expect(app2.cron.scheduledCount).toBe(1);
      const reloaded = app2.cron.get(cronId);
      expect(reloaded).toMatchObject({ id: cronId, status: "active", command: "echo persisted" });
      expect(reloaded.nextRunAt).not.toBeNull();
    } finally {
      await app2.close();
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
