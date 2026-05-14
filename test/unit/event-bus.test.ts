import { describe, expect, it } from "vitest";
import { EventBus } from "../../src/events/event-bus.js";
import type { RuntimeEvent } from "../../src/events/schema.js";

const makeBus = (bufferSize = 5): EventBus => new EventBus({ bufferSize });

describe("EventBus.emit", () => {
  it("stamps monotonic ids and an ISO timestamp", () => {
    const bus = makeBus();
    const a = bus.emit({ type: "runtime_log", level: "info", message: "a" });
    const b = bus.emit({ type: "runtime_log", level: "info", message: "b" });
    expect(a.id).toBe(1);
    expect(b.id).toBe(2);
    expect(bus.lastId).toBe(2);
    expect(() => new Date(a.ts).toISOString()).not.toThrow();
  });

  it("defaults sessionId to null and honours an explicit sessionId", () => {
    const bus = makeBus();
    expect(bus.emit({ type: "runtime_log", level: "info", message: "x" }).sessionId).toBeNull();
    expect(
      bus.emit({ type: "runtime_log", level: "info", message: "y", sessionId: "s1" }).sessionId,
    ).toBe("s1");
  });
});

describe("EventBus ring buffer", () => {
  it("evicts the oldest events beyond bufferSize", () => {
    const bus = makeBus(3);
    for (let i = 0; i < 5; i++) {
      bus.emit({ type: "runtime_log", level: "info", message: String(i) });
    }
    expect(bus.bufferedCount).toBe(3);
    expect(bus.replay(0).events.map((e) => e.id)).toEqual([3, 4, 5]);
  });
});

describe("EventBus.subscribe", () => {
  it("delivers to a subscriber until it unsubscribes", () => {
    const bus = makeBus();
    const got: RuntimeEvent[] = [];
    const unsub = bus.subscribe({}, (e) => got.push(e));
    bus.emit({ type: "runtime_log", level: "info", message: "1" });
    unsub();
    bus.emit({ type: "runtime_log", level: "info", message: "2" });
    expect(got).toHaveLength(1);
    expect(bus.subscriberCount).toBe(0);
  });

  it("filters by event type", () => {
    const bus = makeBus();
    const got: string[] = [];
    bus.subscribe({ types: new Set(["stdout"]) }, (e) => got.push(e.type));
    bus.emit({ type: "runtime_log", level: "info", message: "x" });
    bus.emit({ type: "stdout", processId: "p1", seq: 0, chunk: "hi" });
    expect(got).toEqual(["stdout"]);
  });

  it("filters by sessionId but still passes runtime-global events through", () => {
    const bus = makeBus();
    const seen: Array<string | null> = [];
    bus.subscribe({ sessionId: "s1" }, (e) => seen.push(e.sessionId));
    bus.emit({ type: "stdout", processId: "p", seq: 0, chunk: "a", sessionId: "s1" });
    bus.emit({ type: "stdout", processId: "p", seq: 1, chunk: "b", sessionId: "s2" });
    bus.emit({ type: "runtime_log", level: "info", message: "global" });
    expect(seen).toEqual(["s1", null]);
  });

  it("isolates a throwing subscriber from the rest of the fan-out", () => {
    const bus = makeBus();
    const errors: unknown[] = [];
    bus.setErrorSink((e) => errors.push(e));
    bus.subscribe({}, () => {
      throw new Error("boom");
    });
    const got: number[] = [];
    bus.subscribe({}, (e) => got.push(e.id));

    expect(() => bus.emit({ type: "runtime_log", level: "info", message: "x" })).not.toThrow();
    expect(got).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });
});

describe("EventBus.replay", () => {
  it("returns events strictly after sinceId", () => {
    const bus = makeBus(10);
    for (let i = 0; i < 5; i++) {
      bus.emit({ type: "runtime_log", level: "info", message: String(i) });
    }
    const result = bus.replay(2);
    expect(result.reset).toBe(false);
    expect(result.events.map((e) => e.id)).toEqual([3, 4, 5]);
  });

  it("signals reset when sinceId predates the buffer", () => {
    const bus = makeBus(3);
    for (let i = 0; i < 6; i++) {
      bus.emit({ type: "runtime_log", level: "info", message: String(i) });
    }
    // Buffer holds ids 4,5,6 — asking since 1 leaves an unrecoverable gap.
    const result = bus.replay(1);
    expect(result.reset).toBe(true);
    expect(result.events).toEqual([]);
    expect(result.oldestAvailableId).toBe(4);
  });

  it("does not reset when sinceId is exactly oldest-1", () => {
    const bus = makeBus(3);
    for (let i = 0; i < 6; i++) {
      bus.emit({ type: "runtime_log", level: "info", message: String(i) });
    }
    // Oldest buffered id is 4; since=3 means the next wanted id (4) is present.
    const result = bus.replay(3);
    expect(result.reset).toBe(false);
    expect(result.events.map((e) => e.id)).toEqual([4, 5, 6]);
  });

  it("returns nothing (and no reset) for an empty buffer", () => {
    expect(makeBus().replay(0)).toEqual({
      events: [],
      reset: false,
      oldestAvailableId: null,
    });
  });

  it("applies the filter during replay", () => {
    const bus = makeBus(10);
    bus.emit({ type: "runtime_log", level: "info", message: "x" });
    bus.emit({ type: "stdout", processId: "p", seq: 0, chunk: "c" });
    const result = bus.replay(0, { types: new Set(["stdout"]) });
    expect(result.events.map((e) => e.type)).toEqual(["stdout"]);
  });
});
