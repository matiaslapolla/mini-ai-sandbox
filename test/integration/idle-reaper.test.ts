import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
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

describe("idle reaper", () => {
  it("warns before reaping, then ends the session with reason idle_timeout", async () => {
    // warning threshold = max(0, idleMs - warningMs) = 0 → warns on the first
    // sweep. A huge interval disables the auto-sweep; the test drives it.
    ctx = await buildTestApp({
      SESSION_IDLE_MS: "400",
      SESSION_IDLE_WARNING_MS: "400",
      SESSION_REAPER_INTERVAL_MS: "1000000",
    });
    const sid = await newSession(ctx.app);
    const seen: RuntimeEvent[] = [];
    ctx.app.events.subscribe({ sessionId: sid }, (e) => seen.push(e));

    // Barely idle: a warning, but not yet a reap.
    await ctx.app.idleReaper.sweep();
    expect(seen.map((e) => e.type)).toContain("session_idle_warning");
    expect(seen.map((e) => e.type)).not.toContain("session_ended");

    // Past the idle deadline: the next sweep reaps it.
    await sleep(450);
    await ctx.app.idleReaper.sweep();
    expect(seen.find((e) => e.type === "session_ended")).toMatchObject({
      reason: "idle_timeout",
    });
  });

  it("kills a session's running processes when it is reaped", async () => {
    ctx = await buildTestApp({
      SESSION_IDLE_MS: "200",
      SESSION_REAPER_INTERVAL_MS: "1000000",
      PROCESS_KILL_GRACE_MS: "200",
    });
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
    const ended = waitForEvent(
      ctx.app,
      (e) => e.type === "session_ended" && e.sessionId === sid,
    );

    await sleep(250);
    await ctx.app.idleReaper.sweep();

    expect(await ended).toMatchObject({ reason: "idle_timeout" });
    expect(await exited).toMatchObject({ type: "process_exited", reason: "killed" });
  });

  it("the interval-driven reaper reaps without a manual sweep", async () => {
    ctx = await buildTestApp({
      SESSION_IDLE_MS: "100",
      SESSION_REAPER_INTERVAL_MS: "40",
    });
    const sid = await newSession(ctx.app);
    const ended = await waitForEvent(
      ctx.app,
      (e) => e.type === "session_ended" && e.sessionId === sid,
      3000,
    );
    expect(ended).toMatchObject({ reason: "idle_timeout" });
  });
});
