import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;

afterEach(async () => {
  await ctx?.cleanup();
  ctx = undefined;
});

describe("session lifecycle", () => {
  it("creates a session with a generated id", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({ method: "POST", url: "/sessions", payload: {} });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toMatch(/^sess_/);
    expect(body.status).toBe("active");
    expect(typeof body.workspacePath).toBe("string");
  });

  it("creates a session with an explicit id and metadata", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/sessions",
      payload: { id: "my-session", metadata: { tenant: "acme" } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe("my-session");
    expect(res.json().metadata).toEqual({ tenant: "acme" });
  });

  it("rejects an invalid session id", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/sessions",
      payload: { id: "../etc" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_session_id");
  });

  it("rejects a duplicate session id with 409", async () => {
    ctx = await buildTestApp();
    await ctx.app.inject({ method: "POST", url: "/sessions", payload: { id: "dup" } });
    const res = await ctx.app.inject({ method: "POST", url: "/sessions", payload: { id: "dup" } });
    expect(res.statusCode).toBe(409);
  });

  it("lists active sessions and gets one by id", async () => {
    ctx = await buildTestApp();
    await ctx.app.inject({ method: "POST", url: "/sessions", payload: { id: "s1" } });
    await ctx.app.inject({ method: "POST", url: "/sessions", payload: { id: "s2" } });

    const list = await ctx.app.inject({ method: "GET", url: "/sessions" });
    expect(list.json().sessions).toHaveLength(2);

    const one = await ctx.app.inject({ method: "GET", url: "/sessions/s1" });
    expect(one.json().id).toBe("s1");
  });

  it("returns 404 for an unknown session", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({ method: "GET", url: "/sessions/ghost" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("session_not_found");
  });

  it("ends a session and drops it from the active list", async () => {
    ctx = await buildTestApp();
    await ctx.app.inject({ method: "POST", url: "/sessions", payload: { id: "ending" } });

    const del = await ctx.app.inject({ method: "DELETE", url: "/sessions/ending" });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ id: "ending", ended: true, purged: false });

    const after = await ctx.app.inject({ method: "GET", url: "/sessions/ending" });
    expect(after.statusCode).toBe(404);
  });

  it("emits session_started on create and session_ended on delete", async () => {
    ctx = await buildTestApp();
    const types: string[] = [];
    ctx.app.events.subscribe({}, (e) => types.push(e.type));

    await ctx.app.inject({ method: "POST", url: "/sessions", payload: { id: "evt" } });
    await ctx.app.inject({ method: "DELETE", url: "/sessions/evt" });

    expect(types).toContain("session_started");
    expect(types).toContain("session_ended");
  });
});
