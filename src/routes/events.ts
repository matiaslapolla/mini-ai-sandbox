import type { FastifyInstance } from "fastify";
import type { EventFilter } from "../events/event-bus.js";
import { type EventType, isEventType, type RuntimeEvent } from "../events/schema.js";
import { SseSubscriber } from "../events/sse.js";

/** Keep-alive comment interval — keeps proxies and the consumer from timing out an idle stream. */
const KEEPALIVE_MS = 15_000;

interface StreamQuery {
  sessionId?: string;
  types?: string;
  lastEventId?: string;
  /** Consumed by auth.ts for header-less EventSource clients; ignored here. */
  token?: string;
}

/**
 * Resolve the replay position. The `Last-Event-Id` header is the standard
 * EventSource reconnect mechanism; `?lastEventId=` is a fallback for clients
 * that can't replay headers. Anything non-positive means "no prior position".
 */
function resolveSinceId(header: string | string[] | undefined, queryParam: string | undefined): number {
  const raw = (typeof header === "string" ? header : undefined) ?? queryParam;
  if (raw === undefined) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * `GET /events/stream` — the live event feed. One endpoint, server-side
 * filtered by `?sessionId=` and/or `?types=` (comma-separated). On connect it
 * replays the buffered gap since `Last-Event-Id`; if that id has already been
 * evicted it sends a single `stream_reset` so the consumer re-syncs from REST
 * snapshots. Backpressure is absorbed per-subscriber (see `SseSubscriber`) — a
 * slow consumer is dropped, never allowed to stall the EventBus.
 */
export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  // Hijacked SSE responses are detached from Fastify's lifecycle, so a
  // never-ending stream would hang `app.close()`. Track every open connection
  // and tear them all down on shutdown.
  const openConnections = new Set<() => void>();
  app.addHook("onClose", async () => {
    for (const closeConnection of openConnections) closeConnection();
  });

  app.get(
    "/events/stream",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            types: { type: "string" },
            lastEventId: { type: "string" },
            token: { type: "string" },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const query = request.query as StreamQuery;

      // Build the server-side filter. Validate `?types=` up front so a bad
      // value is a clear 400 rather than a stream that silently delivers
      // nothing. (Done before writeHead/hijack — a normal response is fine.)
      const filter: EventFilter = {};
      if (query.sessionId) filter.sessionId = query.sessionId;
      if (query.types) {
        const requested = query.types
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
        const invalid = requested.filter((t) => !isEventType(t));
        if (invalid.length > 0) {
          reply.code(400).send({
            error: "bad_request",
            message: `Unknown event type(s): ${invalid.join(", ")}`,
          });
          return;
        }
        if (requested.length > 0) filter.types = new Set(requested as EventType[]);
      }

      const sinceId = resolveSinceId(request.headers["last-event-id"], query.lastEventId);

      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      // Node buffers headers until the first body write — but an SSE consumer
      // needs the 200 immediately, before any event is emitted. Force them out.
      reply.raw.flushHeaders();
      reply.hijack();

      // Cleanup is shared by three triggers: client disconnect, queue
      // overflow, and runtime shutdown. It must be idempotent.
      let unsubscribe: (() => void) | undefined;
      let keepAlive: NodeJS.Timeout | undefined;
      let subscriber: SseSubscriber | undefined;
      let cleanedUp = false;
      const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (keepAlive) clearInterval(keepAlive);
        unsubscribe?.();
        subscriber?.close();
        openConnections.delete(cleanup);
        // End the SSE response *and* force the socket shut. Without the
        // destroy, a keep-alive socket lingers — the client's HTTP agent can
        // reuse it, and `app.close()` would wait on it indefinitely.
        if (!reply.raw.writableEnded) reply.raw.end();
        reply.raw.destroy();
      };
      openConnections.add(cleanup);
      request.raw.on("close", cleanup);

      subscriber = new SseSubscriber(reply.raw, { onOverflow: cleanup });

      // Replay the gap. On an unrecoverable gap, emit a synthetic stream_reset
      // (id = the latest real id, so a re-synced consumer can reconnect from
      // here without gapping again) and skip straight to the live feed.
      const replay = app.events.replay(sinceId, filter);
      if (replay.reset) {
        const resetEvent: RuntimeEvent = {
          id: app.events.lastId,
          ts: new Date().toISOString(),
          sessionId: null,
          type: "stream_reset",
          reason: "Last-Event-Id predates the event buffer; re-sync from REST snapshots",
          oldestAvailableId: replay.oldestAvailableId,
        };
        subscriber.sendEvent(resetEvent);
      } else {
        for (const event of replay.events) subscriber.sendEvent(event);
      }

      // Attach the live feed. Synchronous with replay() above — the EventBus
      // can't emit between the two calls, so no event is dropped or doubled.
      unsubscribe = app.events.subscribe(filter, (event) => {
        subscriber.sendEvent(event);
      });

      keepAlive = setInterval(() => subscriber.sendComment("keep-alive"), KEEPALIVE_MS);
      // Don't let the heartbeat keep the process alive during shutdown.
      keepAlive.unref();
    },
  );
}
