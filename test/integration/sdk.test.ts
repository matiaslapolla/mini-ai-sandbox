import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/events/schema.js";
import { createSandboxTools, SANDBOX_TOOLS, SandboxApiError, SandboxClient } from "../../src/sdk/index.js";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;

afterEach(async () => {
  const current = ctx;
  ctx = undefined;
  await current?.cleanup();
});

/** The SDK uses real `fetch`, so it needs a listening instance, not `inject`. */
async function listen(app: TestApp["app"]): Promise<string> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected a TCP address");
  return `http://127.0.0.1:${addr.port}`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("SandboxClient", () => {
  it("reports health", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    const health = await client.health();
    expect(health.status).toBe("ok");
    expect(typeof health.version).toBe("string");
  });

  it("drives the session lifecycle", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });

    const created = await client.createSession({ id: "s1" });
    expect(created).toMatchObject({ id: "s1", status: "active" });

    expect((await client.listSessions()).sessions.map((s) => s.id)).toEqual(["s1"]);
    expect((await client.getSession("s1")).id).toBe("s1");

    const ended = await client.endSession("s1");
    expect(ended).toMatchObject({ id: "s1", ended: true, purged: false });
    expect((await client.listSessions()).sessions).toHaveLength(0);
  });

  it("round-trips files and lists the tree", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    await client.createSession({ id: "s1" });

    const written = await client.writeFile({ sessionId: "s1", path: "dir/hello.txt", content: "hi there" });
    expect(written).toMatchObject({ path: "dir/hello.txt", created: true });

    const read = await client.readFile({ sessionId: "s1", path: "dir/hello.txt" });
    expect(read.content).toBe("hi there");

    const tree = await client.tree({ sessionId: "s1" });
    expect(tree.children?.some((c) => c.name === "dir")).toBe(true);

    await client.deleteFile({ sessionId: "s1", path: "dir", recursive: true });
    expect((await client.tree({ sessionId: "s1" })).children ?? []).toHaveLength(0);
  });

  it("uploads and downloads a file", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    await client.createSession({ id: "s1" });

    await client.upload({ sessionId: "s1", filename: "blob.bin", content: "payload-123" });
    const bytes = await client.download({ sessionId: "s1", path: "blob.bin" });
    expect(new TextDecoder().decode(bytes)).toBe("payload-123");
  });

  it("runs a foreground command", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    await client.createSession({ id: "s1" });

    const result = await client.runCommand({ sessionId: "s1", command: "echo hello-sdk" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello-sdk");
  });

  it("manages background processes", async () => {
    ctx = await buildTestApp({ PROCESS_KILL_GRACE_MS: "200" });
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    await client.createSession({ id: "s1" });

    const { processId } = await client.startProcess({ sessionId: "s1", command: "sleep 30" });
    expect(processId).toMatch(/^proc_/);
    expect((await client.listProcesses({ sessionId: "s1" })).processes).toHaveLength(1);

    const killed = await client.killProcess({ processId });
    expect(killed).toMatchObject({ processId, killed: true });
  });

  it("manages cron jobs", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    await client.createSession({ id: "s1" });

    const cron = await client.createCron({ sessionId: "s1", schedule: "0 0 * * *", command: "true" });
    expect(cron.id).toMatch(/^cron_/);
    expect((await client.listCron({ sessionId: "s1" })).cronJobs).toHaveLength(1);

    expect(await client.removeCron(cron.id)).toMatchObject({ id: cron.id, removed: true });
    expect((await client.listCron()).cronJobs).toHaveLength(0);
  });

  it("throws a typed SandboxApiError on a non-2xx response", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    await expect(client.getSession("ghost")).rejects.toMatchObject({
      name: "SandboxApiError",
      status: 404,
      code: "session_not_found",
    });
    await expect(client.getSession("ghost")).rejects.toBeInstanceOf(SandboxApiError);
  });

  it("streams events through the async iterator", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });

    const events: RuntimeEvent[] = [];
    const collecting = (async () => {
      for await (const event of client.streamEvents({})) {
        events.push(event);
        if (event.type === "session_started") break; // generator's finally cancels the reader
      }
    })();

    await waitFor(() => ctx!.app.events.subscriberCount >= 1);
    await client.createSession({ id: "s1" });
    await collecting;

    expect(events.some((e) => e.type === "session_started" && e.sessionId === "s1")).toBe(true);
  });

  it("honours the bearer token", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret" });
    const baseUrl = await listen(ctx.app);

    await expect(new SandboxClient({ baseUrl }).health()).resolves.toMatchObject({ status: "ok" });
    await expect(new SandboxClient({ baseUrl }).listSessions()).rejects.toMatchObject({ status: 401 });
    await expect(
      new SandboxClient({ baseUrl, token: "secret" }).listSessions(),
    ).resolves.toMatchObject({ sessions: [] });
  });
});

describe("createSandboxTools", () => {
  it("binds the full catalog to a client", async () => {
    ctx = await buildTestApp();
    const client = new SandboxClient({ baseUrl: await listen(ctx.app) });
    const tools = createSandboxTools(client);

    expect(Object.keys(tools).sort()).toEqual(SANDBOX_TOOLS.map((t) => t.name).sort());
    for (const tool of Object.values(tools)) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
    }

    // An execute call goes over HTTP and hits the real runtime.
    const created = (await tools.sandbox_create_session.execute({ id: "viatool" })) as { id: string };
    expect(created.id).toBe("viatool");
    const listed = (await tools.sandbox_list_sessions.execute({})) as { sessions: unknown[] };
    expect(listed.sessions).toHaveLength(1);
  });
});
