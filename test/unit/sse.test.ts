import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/events/schema.js";
import { formatComment, formatSseEvent, type SseSink, SseSubscriber } from "../../src/events/sse.js";

const sampleEvent = (over: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    id: 7,
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: null,
    type: "runtime_log",
    level: "info",
    message: "hi",
    ...over,
  }) as RuntimeEvent;

/** A controllable stand-in for `http.ServerResponse` — `write()` returns `accept`. */
class FakeSink implements SseSink {
  written: string[] = [];
  accept = true;
  #drainListeners: Array<() => void> = [];

  write(chunk: string): boolean {
    this.written.push(chunk);
    return this.accept;
  }

  once(_event: "drain", listener: () => void): unknown {
    this.#drainListeners.push(listener);
    return this;
  }

  /** Fire every pending `drain` listener, as Node would once the socket buffer empties. */
  drain(): void {
    const listeners = this.#drainListeners;
    this.#drainListeners = [];
    for (const listener of listeners) listener();
  }
}

describe("SSE framing", () => {
  it("frames an event as id/event/data lines", () => {
    const event = sampleEvent();
    expect(formatSseEvent(event)).toBe(
      `id: 7\nevent: runtime_log\ndata: ${JSON.stringify(event)}\n\n`,
    );
  });

  it("keeps data on a single line even when the payload contains newlines", () => {
    const frame = formatSseEvent(sampleEvent({ type: "stdout", processId: "p", seq: 0, chunk: "a\nb" } as Partial<RuntimeEvent>));
    const lines = frame.split("\n");
    // id, event, data, then the blank-line terminator (two trailing newlines).
    expect(lines.slice(0, 3).map((l) => l.split(": ")[0])).toEqual(["id", "event", "data"]);
    expect(lines.slice(3)).toEqual(["", ""]);
  });

  it("frames a comment", () => {
    expect(formatComment("keep-alive")).toBe(": keep-alive\n\n");
  });
});

describe("SseSubscriber backpressure", () => {
  it("writes straight through while the socket accepts", () => {
    const sink = new FakeSink();
    const sub = new SseSubscriber(sink, { onOverflow: () => {} });
    sub.sendEvent(sampleEvent({ id: 1 }));
    sub.sendEvent(sampleEvent({ id: 2 }));
    expect(sink.written).toHaveLength(2);
    expect(sub.queueDepth).toBe(0);
  });

  it("queues once the socket is full and flushes in order on drain", () => {
    const sink = new FakeSink();
    const sub = new SseSubscriber(sink, { onOverflow: () => {} });

    sink.accept = false;
    sub.sendEvent(sampleEvent({ id: 1 })); // written through, but socket now full
    sub.sendEvent(sampleEvent({ id: 2 })); // queued
    sub.sendEvent(sampleEvent({ id: 3 })); // queued
    expect(sink.written).toHaveLength(1);
    expect(sub.queueDepth).toBe(2);

    sink.accept = true;
    sink.drain();
    expect(sink.written).toHaveLength(3);
    expect(sub.queueDepth).toBe(0);
  });

  it("re-arms drain when the socket stalls again mid-flush", () => {
    const sink = new FakeSink();
    const sub = new SseSubscriber(sink, { onOverflow: () => {} });

    sink.accept = false;
    sub.sendEvent(sampleEvent({ id: 1 }));
    sub.sendEvent(sampleEvent({ id: 2 }));
    sub.sendEvent(sampleEvent({ id: 3 }));

    // Socket is still full when drain fires: one more write goes out, the rest re-queues.
    sink.drain();
    expect(sink.written).toHaveLength(2);
    expect(sub.queueDepth).toBe(1);

    sink.accept = true;
    sink.drain();
    expect(sink.written).toHaveLength(3);
    expect(sub.queueDepth).toBe(0);
  });

  it("fires onOverflow and stops writing once the queue cap is exceeded", () => {
    const sink = new FakeSink();
    let overflowed = 0;
    const sub = new SseSubscriber(sink, { queueCap: 2, onOverflow: () => overflowed++ });

    sink.accept = false;
    sub.sendEvent(sampleEvent({ id: 1 })); // written, socket full
    sub.sendEvent(sampleEvent({ id: 2 })); // queued (1)
    sub.sendEvent(sampleEvent({ id: 3 })); // queued (2)
    expect(overflowed).toBe(0);

    sub.sendEvent(sampleEvent({ id: 4 })); // queued (3) > cap → overflow
    expect(overflowed).toBe(1);
    expect(sub.queueDepth).toBe(0);

    // Closed: further sends are inert and don't re-trigger overflow.
    expect(sub.sendEvent(sampleEvent({ id: 5 }))).toBe(false);
    expect(overflowed).toBe(1);
  });

  it("close() drops the queue and ignores further sends", () => {
    const sink = new FakeSink();
    const sub = new SseSubscriber(sink, { onOverflow: () => {} });
    sink.accept = false;
    sub.sendEvent(sampleEvent({ id: 1 }));
    sub.sendEvent(sampleEvent({ id: 2 }));
    expect(sub.queueDepth).toBe(1);

    sub.close();
    expect(sub.queueDepth).toBe(0);
    expect(sub.sendEvent(sampleEvent({ id: 3 }))).toBe(false);
    sink.drain(); // must not resurrect anything
    expect(sink.written).toHaveLength(1);
  });
});
