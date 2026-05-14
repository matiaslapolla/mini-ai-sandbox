import { timingSafeEqual } from "node:crypto";
import fp from "fastify-plugin";

/**
 * Bearer-token auth. The runtime API will be reachable over Tailscale, so a
 * shared secret is the floor. Behaviour:
 *
 *  - RUNTIME_TOKEN unset  → auth disabled (a loud warning is logged at boot in
 *    index.ts). Intended for local dev only.
 *  - RUNTIME_TOKEN set    → every route requires `Authorization: Bearer <token>`,
 *    except:
 *      • GET /health        — unauthenticated (monitoring); leaks nothing.
 *      • GET /events/stream — also accepts `?token=` because EventSource
 *        clients cannot set headers. Server-side consumers should still prefer
 *        the header.
 *
 * Comparison is constant-time to avoid leaking the token via timing.
 */

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function extractToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const prefix = "Bearer ";
  return headerValue.startsWith(prefix) ? headerValue.slice(prefix.length) : null;
}

export const authPlugin = fp(
  (app, _opts, done) => {
    const token = app.config.runtimeToken;

    if (!token) {
      app.log.warn(
        "RUNTIME_TOKEN is not set — the runtime API is UNAUTHENTICATED. Set it for any non-local deployment.",
      );
      done();
      return;
    }

    app.addHook("onRequest", async (request, reply) => {
      // `routeOptions.url` is undefined for unmatched routes — those still
      // require auth (probing for routes shouldn't be free).
      const routeUrl = request.routeOptions?.url;

      // /health is always open.
      if (request.method === "GET" && routeUrl === "/health") return;

      let presented = extractToken(request.headers.authorization);

      // /events/stream: allow ?token= fallback for header-less EventSource clients.
      if (presented === null && routeUrl === "/events/stream") {
        const q = request.query as Record<string, unknown> | undefined;
        const qt = q?.token;
        if (typeof qt === "string") presented = qt;
      }

      if (presented === null || !safeEqual(presented, token)) {
        reply.code(401).send({
          error: "unauthorized",
          message: "Invalid or missing runtime token.",
        });
      }
    });

    app.log.info("bearer-token auth enabled");
    done();
  },
  { name: "auth" },
);
