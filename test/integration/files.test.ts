import { Readable } from "node:stream";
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

describe("file write / read / delete", () => {
  it("writes a new file (201) and reads it back", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);

    const write = await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "dir/hello.txt", content: "hola" },
    });
    expect(write.statusCode).toBe(201);
    expect(write.json()).toMatchObject({ path: "dir/hello.txt", size: 4, created: true });

    const read = await ctx.app.inject({
      method: "POST",
      url: "/files/read",
      payload: { sessionId: sid, path: "dir/hello.txt" },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().content).toBe("hola");
  });

  it("overwriting an existing file returns 200 with created:false", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "f.txt", content: "1" },
    });
    const res = await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "f.txt", content: "22" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ created: false, size: 2 });
  });

  it("round-trips base64 content", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const b64 = Buffer.from([0, 1, 2, 255]).toString("base64");
    await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "bin", content: b64, encoding: "base64" },
    });
    const read = await ctx.app.inject({
      method: "POST",
      url: "/files/read",
      payload: { sessionId: sid, path: "bin", encoding: "base64" },
    });
    expect(read.json().content).toBe(b64);
  });

  it("reading a missing file is 404", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/files/read",
      payload: { sessionId: sid, path: "nope.txt" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("deletes a file and emits file_created then file_deleted", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const types: string[] = [];
    ctx.app.events.subscribe({}, (e) => types.push(e.type));

    await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "x.txt", content: "x" },
    });
    const del = await ctx.app.inject({
      method: "POST",
      url: "/files/delete",
      payload: { sessionId: sid, path: "x.txt" },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ path: "x.txt", type: "file" });
    expect(types).toEqual(expect.arrayContaining(["file_created", "file_deleted"]));
  });

  it("refuses to delete the session root", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/files/delete",
      payload: { sessionId: sid, path: "" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("path traversal & session guards", () => {
  it("rejects ../ escapes on write", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "../escape.txt", content: "no" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("path_traversal");
  });

  it("rejects absolute paths on read", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/files/read",
      payload: { sessionId: sid, path: "/etc/passwd" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("file ops against a missing session are 404", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: "ghost", path: "a", content: "b" },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("tree", () => {
  it("returns the workspace tree with directories before files", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "a/b.txt", content: "bb" },
    });
    await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "root.txt", content: "r" },
    });

    const res = await ctx.app.inject({ method: "GET", url: `/files/tree?sessionId=${sid}` });
    expect(res.statusCode).toBe(200);
    const tree = res.json();
    expect(tree.type).toBe("dir");
    expect(tree.children.map((c: { name: string }) => c.name)).toEqual(["a", "root.txt"]);
  });
});

describe("upload & download", () => {
  it("acceptUpload streams a file in and emits file_created", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const session = ctx.app.sessions.get(sid);

    const events: RuntimeEvent[] = [];
    ctx.app.events.subscribe({}, (e) => events.push(e));

    const result = await ctx.app.workspace.acceptUpload(
      session,
      "uploads",
      "data.bin",
      Readable.from([Buffer.from("payload")]),
    );
    expect(result).toMatchObject({ path: "uploads/data.bin", size: 7, created: true });
    expect(events.some((e) => e.type === "file_created")).toBe(true);
  });

  it("acceptUpload reduces a malicious filename to its basename", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const session = ctx.app.sessions.get(sid);

    const result = await ctx.app.workspace.acceptUpload(
      session,
      "",
      "../../../etc/passwd",
      Readable.from([Buffer.from("x")]),
    );
    expect(result.path).toBe("passwd");
  });

  it("downloads a file as an attachment", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    await ctx.app.inject({
      method: "POST",
      url: "/files/write",
      payload: { sessionId: sid, path: "docs/note.txt", content: "downloadable" },
    });

    const res = await ctx.app.inject({
      method: "GET",
      url: `/download/docs/note.txt?sessionId=${sid}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toContain('attachment; filename="note.txt"');
    expect(res.body).toBe("downloadable");
  });

  it("download of a missing file is 404", async () => {
    ctx = await buildTestApp();
    const sid = await newSession(ctx.app);
    const res = await ctx.app.inject({
      method: "GET",
      url: `/download/missing.txt?sessionId=${sid}`,
    });
    expect(res.statusCode).toBe(404);
  });
});
