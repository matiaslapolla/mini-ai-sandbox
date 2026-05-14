import type { RuntimeEvent } from "./schema.js";

/**
 * SSE wire framing + a per-subscriber backpressure buffer.
 *
 * The framing functions are pure. `SseSubscriber` wraps the response socket and
 * guarantees one thing: a slow consumer can never apply backpressure upstream.
 * `EventBus.emit()` fans out synchronously, so its listener callback must always
 * return promptly — `SseSubscriber` does that by writing to a fast in-process
 * queue, never awaiting the socket. If the consumer falls hopelessly behind, the
 * queue is dropped and `onOverflow` fires so the route can end the response;
 * the consumer then reconnects and replays via `Last-Event-Id`.
 */

/** Default bound on the per-subscriber outbound queue (events + comments). */
export const SSE_QUEUE_CAP = 500;

/**
 * Frame one runtime event. `JSON.stringify` emits a single line (no embedded
 * raw newlines — string contents are escaped), so the `data:` field is always
 * well-formed. The numeric `id` lets the consumer resume via `Last-Event-Id`.
 */
export function formatSseEvent(event: RuntimeEvent): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Frame an SSE comment line — used for keep-alive pings. */
export function formatComment(text: string): string {
  return `: ${text}\n\n`;
}

/** The slice of `http.ServerResponse` the subscriber needs — kept minimal so tests can fake it. */
export interface SseSink {
  write(chunk: string): boolean;
  once(event: "drain", listener: () => void): unknown;
}

export interface SseSubscriberOptions {
  /** Max queued payloads before the consumer is declared hopelessly behind. */
  queueCap?: number;
  /** Invoked once when the queue overflows — the route should end the response. */
  onOverflow: () => void;
}

/**
 * Buffers SSE payloads for one consumer and drains them to the socket,
 * respecting `write()` backpressure via the `drain` event.
 */
export class SseSubscriber {
  readonly #sink: SseSink;
  readonly #queueCap: number;
  readonly #onOverflow: () => void;
  readonly #queue: string[] = [];
  /** True while waiting on a `drain` event — every write must queue until then. */
  #draining = false;
  /** True once overflowed or closed — all further writes are no-ops. */
  #closed = false;

  constructor(sink: SseSink, opts: SseSubscriberOptions) {
    this.#sink = sink;
    this.#queueCap = Math.max(1, opts.queueCap ?? SSE_QUEUE_CAP);
    this.#onOverflow = opts.onOverflow;
  }

  /** Frame and enqueue a runtime event. Returns false if the subscriber is closed/overflowed. */
  sendEvent(event: RuntimeEvent): boolean {
    return this.#enqueue(formatSseEvent(event));
  }

  /** Frame and enqueue a keep-alive comment. */
  sendComment(text: string): boolean {
    return this.#enqueue(formatComment(text));
  }

  /** Stop accepting writes and drop any queued payloads. Idempotent. */
  close(): void {
    this.#closed = true;
    this.#queue.length = 0;
  }

  /** Current queue depth — exposed for tests and diagnostics. */
  get queueDepth(): number {
    return this.#queue.length;
  }

  #enqueue(payload: string): boolean {
    if (this.#closed) return false;

    // Already backed up: queue and watch the cap.
    if (this.#draining) {
      this.#queue.push(payload);
      if (this.#queue.length > this.#queueCap) this.#overflow();
      return !this.#closed;
    }

    // Socket is free — write through. A false return means Node's buffer is
    // full: the payload was still accepted, but everything after it must queue
    // until `drain`.
    if (!this.#sink.write(payload)) {
      this.#draining = true;
      this.#sink.once("drain", () => this.#flush());
    }
    return true;
  }

  #flush(): void {
    if (this.#closed) return;
    this.#draining = false;
    while (this.#queue.length > 0) {
      const payload = this.#queue.shift() as string;
      if (!this.#sink.write(payload)) {
        this.#draining = true;
        this.#sink.once("drain", () => this.#flush());
        return;
      }
    }
  }

  #overflow(): void {
    this.close();
    this.#onOverflow();
  }
}
