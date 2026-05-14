import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;

afterEach(async () => {
  await ctx?.cleanup();
  ctx = undefined;
});

describe("GET /health", () => {
  it("returns ok without auth", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; version: string };
    expect(body.status).toBe("ok");
    expect(typeof body.version).toBe("string");
  });

  it("stays open even when a runtime token is configured", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret-token" });
    const res = await ctx.app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
  });
});

describe("bearer-token auth", () => {
  it("is disabled when RUNTIME_TOKEN is unset", async () => {
    ctx = await buildTestApp();
    // No token configured: a non-exempt route is reachable (404, not 401).
    const res = await ctx.app.inject({ method: "GET", url: "/__nonexistent" });
    expect(res.statusCode).toBe(404);
  });

  it("rejects a non-exempt request with no token", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret-token" });
    const res = await ctx.app.inject({ method: "GET", url: "/__nonexistent" });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: string }).error).toBe("unauthorized");
  });

  it("accepts a request carrying the correct bearer token", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret-token" });
    const res = await ctx.app.inject({
      method: "GET",
      url: "/__nonexistent",
      headers: { authorization: "Bearer secret-token" },
    });
    // Auth passes; the route still doesn't exist, so the not-found handler runs.
    expect(res.statusCode).toBe(404);
  });

  it("rejects a wrong bearer token", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret-token" });
    const res = await ctx.app.inject({
      method: "GET",
      url: "/__nonexistent",
      headers: { authorization: "Bearer wrong" },
    });
    expect(res.statusCode).toBe(401);
  });
});
