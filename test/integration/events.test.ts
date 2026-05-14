import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;

afterEach(async () => {
  // Clear `ctx` first so a slow/failed cleanup can't leak into the next test.
  const current = ctx;
  ctx = undefined;
  await current?.cleanup();
});

/** Start the app on an ephemeral port — SSE needs a real socket, `inject` can't stream. */
async function listen(app: TestApp["app"]): Promise<string> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected a TCP address");
  return `http://127.0.0.1:${addr.port}`;
}

/** Poll until `predicate` holds — used to await server-side state the client can't see directly. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface ParsedFrame {
  id?: string;
  event?: string;
  data?: unknown;
  comment?: string;
}

function parseFrame(raw: string): ParsedFrame {
  const frame: ParsedFrame = {};
  for (const line of raw.split("\n")) {
    if (line.startsWith("id: ")) frame.id = line.slice(4);
    else if (line.startsWith("event: ")) frame.event = line.slice(7);
    else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
    else if (line.startsWith(": ")) frame.comment = line.slice(2);
  }
  return frame;
}

interface SseConn {
  status: number;
  nextFrame(timeoutMs?: number): Promise<ParsedFrame>;
  close(): void;
}

/** Open an SSE connection and expose framed events one at a time. */
async function openSse(url: string, headers: Record<string, string> = {}): Promise<SseConn> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });

  const queued: ParsedFrame[] = [];
  let waiter: { resolve: (f: ParsedFrame) => void; timer: NodeJS.Timeout } | null = null;

  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sep: number;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            const frame = parseFrame(buffer.slice(0, sep));
            buffer = buffer.slice(sep + 2);
            if (waiter) {
              clearTimeout(waiter.timer);
              waiter.resolve(frame);
              waiter = null;
            } else {
              queued.push(frame);
            }
          }
        }
      } catch {
        // Reader rejects when the connection is aborted — expected on close().
      }
    })();
  }

  return {
    status: res.status,
    nextFrame(timeoutMs = 3000): Promise<ParsedFrame> {
      const buffered = queued.shift();
      if (buffered) return Promise.resolve(buffered);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new Error("nextFrame timed out"));
        }, timeoutMs);
        waiter = { resolve, timer };
      });
    },
    close(): void {
      ac.abort();
    },
  };
}

describe("GET /events/stream", () => {
  it("streams a live event, SSE-framed", async () => {
    ctx = await buildTestApp();
    const base = await listen(ctx.app);
    const conn = await openSse(`${base}/events/stream`);
    expect(conn.status).toBe(200);
    await waitFor(() => ctx!.app.events.subscriberCount >= 1);

    const emitted = ctx.app.events.emit({ type: "runtime_log", level: "info", message: "hello" });
    const frame = await conn.nextFrame();
    expect(frame.event).toBe("runtime_log");
    expect(frame.id).toBe(String(emitted.id));
    expect(frame.data).toMatchObject({ type: "runtime_log", message: "hello", id: emitted.id });

    conn.close();
  });

  it("filters by ?sessionId= while still passing runtime-global events", async () => {
    ctx = await buildTestApp();
    const base = await listen(ctx.app);
    const conn = await openSse(`${base}/events/stream?sessionId=s1`);
    await waitFor(() => ctx!.app.events.subscriberCount >= 1);

    // s2 event is dropped server-side; the s1 event is the first one delivered.
    ctx.app.events.emit({ type: "stdout", processId: "p", seq: 0, chunk: "other", sessionId: "s2" });
    ctx.app.events.emit({ type: "stdout", processId: "p", seq: 0, chunk: "mine", sessionId: "s1" });
    const frame = await conn.nextFrame();
    expect(frame.data).toMatchObject({ sessionId: "s1", chunk: "mine" });

    conn.close();
  });

  it("filters by ?types=", async () => {
    ctx = await buildTestApp();
    const base = await listen(ctx.app);
    const conn = await openSse(`${base}/events/stream?types=stdout`);
    await waitFor(() => ctx!.app.events.subscriberCount >= 1);

    ctx.app.events.emit({ type: "runtime_log", level: "info", message: "ignored" });
    ctx.app.events.emit({ type: "stdout", processId: "p", seq: 0, chunk: "kept" });
    const frame = await conn.nextFrame();
    expect(frame.event).toBe("stdout");

    conn.close();
  });

  it("rejects an unknown ?types= value with 400", async () => {
    ctx = await buildTestApp();
    const res = await ctx.app.inject({ method: "GET", url: "/events/stream?types=stdout,bogus" });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toBe("bad_request");
  });

  it("replays buffered events after Last-Event-Id, then continues live", async () => {
    ctx = await buildTestApp();
    const base = await listen(ctx.app);
    for (let i = 1; i <= 4; i++) {
      ctx.app.events.emit({ type: "runtime_log", level: "info", message: `e${i}` });
    }

    const conn = await openSse(`${base}/events/stream`, { "Last-Event-Id": "2" });
    const replayed = [await conn.nextFrame(), await conn.nextFrame()];
    expect(replayed.map((f) => f.id)).toEqual(["3", "4"]);

    const live = ctx.app.events.emit({ type: "runtime_log", level: "info", message: "e5" });
    const liveFrame = await conn.nextFrame();
    expect(liveFrame.id).toBe(String(live.id));

    conn.close();
  });

  it("emits stream_reset when Last-Event-Id predates the ring buffer", async () => {
    ctx = await buildTestApp({ EVENT_BUFFER_SIZE: "3" });
    const base = await listen(ctx.app);
    for (let i = 1; i <= 6; i++) {
      ctx.app.events.emit({ type: "runtime_log", level: "info", message: `e${i}` });
    }

    // Buffer holds ids 4,5,6 — asking since 1 leaves an unrecoverable gap.
    const conn = await openSse(`${base}/events/stream`, { "Last-Event-Id": "1" });
    const frame = await conn.nextFrame();
    expect(frame.event).toBe("stream_reset");
    expect(frame.id).toBe("6");
    expect(frame.data).toMatchObject({ type: "stream_reset", oldestAvailableId: 4 });

    conn.close();
  });

  it("unsubscribes and clears the connection when the client disconnects", async () => {
    ctx = await buildTestApp();
    const base = await listen(ctx.app);
    const conn = await openSse(`${base}/events/stream`);
    await waitFor(() => ctx!.app.events.subscriberCount >= 1);

    conn.close();
    await waitFor(() => ctx!.app.events.subscriberCount === 0);
    expect(ctx.app.events.subscriberCount).toBe(0);
  });
});

describe("/events/stream auth", () => {
  it("rejects a request with no token when RUNTIME_TOKEN is set", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret" });
    const res = await ctx.app.inject({ method: "GET", url: "/events/stream" });
    expect(res.statusCode).toBe(401);
  });

  it("accepts the ?token= query fallback for header-less clients", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret" });
    const base = await listen(ctx.app);
    const conn = await openSse(`${base}/events/stream?token=secret`);
    expect(conn.status).toBe(200);
    conn.close();
  });
});
