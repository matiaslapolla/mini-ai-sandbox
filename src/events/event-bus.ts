import { newSubscriberId } from "../lib/ids.js";
import type { EmitInput, EventType, RuntimeEvent } from "./schema.js";

/**
 * Filter applied to a subscription. An undefined field means "don't filter on
 * this". When `sessionId` is set, runtime-global events (sessionId === null)
 * still pass through — they are relevant to every consumer.
 */
export interface EventFilter {
  sessionId?: string;
  types?: ReadonlySet<EventType>;
}

export type EventListener = (event: RuntimeEvent) => void;

export interface ReplayResult {
  events: RuntimeEvent[];
  /** True when the requested `sinceId` predates the buffer — caller must re-sync. */
  reset: boolean;
  /** Lowest id still retained in the buffer, or null when the buffer is empty. */
  oldestAvailableId: number | null;
}

function matches(filter: EventFilter, event: RuntimeEvent): boolean {
  if (filter.types && !filter.types.has(event.type)) return false;
  if (filter.sessionId !== undefined) {
    // Global events (null sessionId) are delivered to session-scoped subscribers.
    if (event.sessionId !== null && event.sessionId !== filter.sessionId) return false;
  }
  return true;
}

/**
 * In-process event bus with a bounded ring buffer for SSE replay.
 *
 * Responsibilities:
 *  - Stamp every event with a monotonic `id` and an ISO timestamp.
 *  - Fan out to live subscribers (filtered).
 *  - Retain the last N events so a reconnecting consumer can replay the gap
 *    via Last-Event-Id instead of losing state.
 *
 * A misbehaving subscriber callback is isolated — it can never break `emit()`
 * for other subscribers or for the producer.
 */
export class EventBus {
  #nextId = 1;
  #ring: RuntimeEvent[] = [];
  readonly #bufferSize: number;
  readonly #subscribers = new Map<string, { filter: EventFilter; listener: EventListener }>();
  /** Optional sink for subscriber-callback errors (wired to the Fastify logger). */
  #onListenerError?: (err: unknown) => void;

  constructor(opts: { bufferSize: number }) {
    this.#bufferSize = Math.max(1, opts.bufferSize);
  }

  setErrorSink(sink: (err: unknown) => void): void {
    this.#onListenerError = sink;
  }

  /** Stamp, buffer, and fan out an event. Returns the fully-formed event. */
  emit(input: EmitInput): RuntimeEvent {
    const { sessionId = null, ...body } = input;
    const event = {
      id: this.#nextId++,
      ts: new Date().toISOString(),
      sessionId,
      ...body,
    } as RuntimeEvent;

    this.#ring.push(event);
    if (this.#ring.length > this.#bufferSize) this.#ring.shift();

    for (const sub of this.#subscribers.values()) {
      if (!matches(sub.filter, event)) continue;
      try {
        sub.listener(event);
      } catch (err) {
        this.#onListenerError?.(err);
      }
    }
    return event;
  }

  /** Register a live subscriber. Returns an unsubscribe function. */
  subscribe(filter: EventFilter, listener: EventListener): () => void {
    const id = newSubscriberId();
    this.#subscribers.set(id, { filter, listener });
    return () => {
      this.#subscribers.delete(id);
    };
  }

  /**
   * Replay buffered events with id > sinceId, applying the same filter.
   *
   * `sinceId <= 0` is the "no prior position" sentinel — it returns whatever
   * the buffer currently holds, never a reset. (A genuinely fresh consumer
   * should still snapshot via REST; this just primes it with recent context.)
   *
   * For a real reconnect (`sinceId >= 1`), `reset` is true when the next event
   * the caller needs — `sinceId + 1` — has already been evicted. The caller
   * should then emit a stream_reset and re-sync from REST snapshots.
   */
  replay(sinceId: number, filter: EventFilter = {}): ReplayResult {
    const oldest = this.#ring[0]?.id ?? null;

    if (oldest === null) {
      return { events: [], reset: false, oldestAvailableId: null };
    }
    if (sinceId >= 1 && oldest > sinceId + 1) {
      return { events: [], reset: true, oldestAvailableId: oldest };
    }

    const events = this.#ring.filter((e) => e.id > sinceId && matches(filter, e));
    return { events, reset: false, oldestAvailableId: oldest };
  }

  /** Id of the most recently emitted event (0 if none emitted yet). */
  get lastId(): number {
    return this.#nextId - 1;
  }

  /** Current number of events retained in the ring buffer. */
  get bufferedCount(): number {
    return this.#ring.length;
  }

  /** Current number of live subscribers. */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }
}
