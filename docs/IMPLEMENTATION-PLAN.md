# mini-ai-sandbox — Implementation Plan

The build is phased. Phases 0–3, 5, and 6 are **done and verified** (typecheck +
111 tests + live boot smoke tests). **Phase 4 (browser automation) is deferred
to run last** — it is the only phase still open. This document is the roadmap
for that remaining phase — detailed enough to resume cold.

The source spec is `OS_plan.md` (in the persiscal-agents repo). The
architecture was pressure-tested by a planning pass; its conclusions are baked
into the phases below.

## Status

| Phase | Scope | State |
|------|-------|-------|
| 0  | Scaffold, event contract, EventBus, paths, sqlite, plugins, `/health` | ✅ done |
| 1  | Sessions, Workspace & File API (`/sessions`, `/files/*`, `/upload`, `/download`) | ✅ done |
| 2a | Exec & Process Manager (`/exec`, `/process/*`) | ✅ done |
| 2b | SSE event stream (`/events/stream`) | ✅ done |
| 3  | Cron & runtime lifecycle (`/cron/*`, idle reaper) | ✅ done |
| 5  | Integration layer — client SDK + MCP `/mcp` endpoint | ✅ done |
| 6  | Docker finalization & deploy to cachy | ✅ done |
| 4  | Browser automation — Playwright (`/browser/*`) | ⬜ deferred — runs last |

## Architecture (recap)

- **Single container, path-isolated sessions.** A session is a directory under
  `WORKSPACE_ROOT`; `src/lib/paths.ts` is the only enforced boundary at the API
  layer. Isolation between sessions is advisory once a shell runs (see
  `README.md` security section). This is the spec's own constraint set
  (no Docker socket, no privileged container) — not a shortcut.
- **Fastify v5 plugins**, decorated onto the app, registered in dependency
  order. `onClose` hooks run in reverse, so the event bus closes last.
- **EventBus** (`src/events/event-bus.ts`) — monotonic ids, ring buffer,
  filtered subscribe, `Last-Event-Id` replay with `stream_reset` on gap.
- **`node:sqlite`** — zero-dependency write-through mirror. Live control state
  (process registry, sessions) is in memory; sqlite is history + restart
  reconstruction.
- **Event contract** — `src/events/schema.ts`. Treat changes as breaking.

## What exists today (Phases 0–3, 5)

> The tree below is the Phase 0–2a snapshot. Since then: `events/sse.ts`,
> `routes/events.ts` (2b); `cron/`, `plugins/cron-manager.ts`, `routes/cron.ts`,
> `session/idle-reaper.ts`, `plugins/idle-reaper.ts` (3); `sdk/`, `mcp/`,
> `routes/mcp.ts` (5). See the status table above and `git log`.

```
src/
  index.ts            entrypoint: listen, runtime_started, SIGINT/SIGTERM shutdown
  app.ts              buildApp() — plugin wiring order
  config.ts           env-driven Config
  events/
    schema.ts         THE event contract (discriminated union)
    event-bus.ts      EventBus — ids, ring buffer, subscribe, replay
  lib/
    paths.ts          sanitizeSessionId, resolveInSession, assertRealpathContained, safeSessionPath
    errors.ts         SandboxError hierarchy (statusCode + code)
    env.ts            buildChildEnv — allowlisted env for spawned processes
    ids.ts            prefixed id generators
    logger.ts         Fastify/pino logger options
  plugins/
    sqlite.ts         node:sqlite open + WAL + schema
    event-bus.ts      decorates app.events
    error-handler.ts  SandboxError → HTTP, 500s → error event
    auth.ts           timing-safe bearer token (RUNTIME_TOKEN)
    session-manager.ts / workspace-manager.ts / process-manager.ts
  session/            SessionManager — lifecycle, sqlite mirror, session_* events
  workspace/          WorkspaceManager + tree walker — file CRUD, file_* events
  process/            ProcessManager + spawn wrapper — fg/bg, registry, kill, shutdown
  routes/
    health, sessions, files, upload, download, exec, process
```

Endpoints live: `/health`, `/sessions` (POST/GET/GET:id/DELETE:id),
`/files/{read,write,delete}`, `/files/tree`, `/upload`, `/download/*`,
`/exec`, `/process/{start,kill,list}`, `/process/:id`, `/events/stream`,
`/cron/{create,list,remove}`, `/cron/:id`, `/mcp`.

Decorators on the Fastify instance: `config`, `events`, `db`, `sessions`,
`workspace`, `processes`, `cron`, `idleReaper`. Add new managers to
`src/types/fastify.d.ts`.

---

## Phase 2b — SSE event stream

**Goal:** `GET /events/stream` lets a consumer (the Mastra orchestrator) watch
the runtime live and reconstruct state on reconnect.

**New files:**
- `src/events/sse.ts` — SSE framing (`id:`/`event:`/`data:` lines) + a
  subscriber wrapper with a bounded outbound queue.
- `src/routes/events.ts` — the `/events/stream` route.

**Design (settled in the architecture review):**
- **One endpoint, server-side filtered.** Optional `?sessionId=` and `?types=`
  (comma-separated) query params. Runtime-global events (`sessionId: null`)
  always pass through to session-filtered consumers — already handled by
  `EventBus`'s filter logic.
- **Fastify mechanics:** `reply.raw.writeHead(200, {...})` with
  `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`,
  `Connection: keep-alive`, `X-Accel-Buffering: no`. Then `reply.hijack()` —
  mandatory, and do **not** `return` anything after it. Write events directly
  to `reply.raw`.
- **Replay:** read the `Last-Event-Id` header (and accept `?lastEventId=` as a
  fallback). Call `EventBus.replay(sinceId, filter)`. If `reset` is true, write
  a `stream_reset` event first so the consumer re-syncs from REST snapshots
  (`GET /sessions`, `/process/list`, …). Then attach the live subscription.
- **Keep-alive:** write `: keep-alive\n\n` every 15s.
- **Backpressure:** `reply.raw.write()` returns `false` when the socket buffer
  is full. Maintain a bounded per-subscriber queue (~500 events); on a full
  socket, buffer and resume on the `drain` event. If the queue overflows the
  cap, the consumer is hopelessly behind — end the response and let it
  reconnect (→ replay path). A slow SSE client must **never** apply
  backpressure to `ProcessManager`.
- **Cleanup:** on `req.raw.on("close")` clear the keep-alive interval and
  unsubscribe.
- **Auth:** `auth.ts` already accepts `?token=` for `/events/stream` (header-
  less `EventSource` clients).

**Wiring:** register `eventsRoutes` in `src/routes/index.ts`. Add `"sse"` to
the `capabilities` array in `src/index.ts`.

**Verify:** unit-test `sse.ts` framing + backpressure queue against a fake
writable. Integration: connect via `inject` (or a raw socket), emit events on
`app.events`, assert they arrive framed; reconnect with `Last-Event-Id` and
assert replay; force buffer overflow and assert `stream_reset`.

---

## Phase 3 — Cron & runtime lifecycle

**Goal:** scheduled commands (`/cron/*`) and idle-session reaping.

**New dependency:** `croner` (dependency-light cron parser/scheduler, no
transitive deps). Hand-rolling cron-expression parsing is error-prone — flag
this dep as accepted.

**New files:**
- `src/cron/cron-manager.ts` — CRUD over `cron_jobs` (sqlite table already
  exists), `croner` schedulers, reload-on-boot, fires `ProcessManager` on tick.
- `src/cron/types.ts`
- `src/plugins/cron-manager.ts` — plugin (`onClose` stops all schedulers).
- `src/routes/cron.ts` — `POST /cron/create`, `GET /cron/list`,
  `POST /cron/remove` (or `DELETE /cron/:id`).
- Idle reaper: a `setInterval` in `SessionManager` (or a small
  `src/session/idle-reaper.ts`) that ends sessions past `SESSION_IDLE_MS`,
  emitting `session_idle_warning` then `session_ended` (reason `idle_timeout`).
  When a session is reaped, kill its still-running processes via
  `ProcessManager` (cross-manager call — wire SessionManager → ProcessManager,
  or have the reaper live where it can see both).

**Design:**
- Cron definitions **persist in sqlite** and are **reloaded on boot** — a
  restart must not drop schedules.
- A cron tick runs the command through `ProcessManager` as `kind: "cron"` (the
  enum already supports it). Emit `cron_executed` with the spawned `processId`
  so its `process_*` events are linkable. Emit `cron_scheduled` /
  `cron_failed` / `cron_removed` per the contract.
- The idle reaper is the answer to the unbounded-disk concern partially —
  reaped sessions can be purged. Decide: reap = end only, or end + purge.
  Recommended: end only by default, purge configurable.

**Wiring:** register plugin (after `process-manager`, depends on it) and routes.
Add `"cron"` to capabilities.

**Verify:** create a cron with a `* * * * * *` (every-second) schedule, assert
`cron_executed` + a linked `process_started` fire; remove it; restart the app
(new `buildApp` against the same sqlite file) and assert the schedule reloads.
Idle reaper: build an app with a tiny `SESSION_IDLE_MS`, create a session,
assert `session_ended` fires.

---

## Phase 4 — Browser automation (Playwright)

**Goal:** `/browser/*` — navigate, screenshot, interact, scrape, console logs.

**New dependency:** `playwright` (+ the Chromium browser binary).

**New files:**
- `src/browser/browser-manager.ts` — lazy-launch **one** browser; a **context
  per session** (lighter than browser-per-session). Methods: navigate,
  screenshot, click/type/interact, scrape (extract text/HTML), console log
  capture.
- `src/browser/types.ts`
- `src/plugins/browser-manager.ts` — plugin (`onClose` closes the browser).
- `src/routes/browser.ts` — `POST /browser/{navigate,screenshot,interact,scrape}`,
  `GET /browser/console`.

**Design:**
- Screenshots and other artifacts are written **into the session workspace**
  (via `WorkspaceManager`) so they're downloadable through `/download/*`. Emit
  `browser_screenshot` with the artifact's session-relative path.
- Emit the split browser events: `browser_launched`, `browser_navigated`,
  `browser_screenshot`, `browser_console`, `browser_closed`, `browser_error`.
- Concurrency: Chromium is memory-heavy. Cap concurrent browser ops (a small
  semaphore) — 3 concurrent pages can exhaust RAM.

**⚠️ Docker risk — do the Playwright Dockerfile spike IN THIS PHASE, not at
deploy.** This is the riskiest container piece:
- Base image choice: `mcr.microsoft.com/playwright` (heavy, ~1.5GB, but
  batteries-included) vs `node:24-bookworm-slim` + manual
  `npx playwright install --with-deps chromium`.
- Chromium needs a larger `/dev/shm` — `docker-compose.yml` already sets
  `shm_size: "1gb"`.
- End the phase with "browser automation works in a container locally" — don't
  discover the system-deps problem on cachy.

**Wiring:** register plugin + routes. Add `"browser"` to capabilities.

**Verify:** navigate to a `data:` URL or a local fixture, screenshot it, assert
the artifact lands in the workspace and `browser_screenshot` fires; scrape
text; capture a `console.log`.

---

## Phase 5 — Integration layer (SDK + adapters)

**Goal:** make the runtime trivially consumable by a Mastra agent.

**New files (all pure TS, testable locally — no Docker):**
- `src/sdk/client.ts` — a typed HTTP + SSE client. **Re-exports
  `src/events/schema.ts`** so consumers share the event contract.
- `src/sdk/index.ts` — barrel.
- Tool adapter layer — functions/objects that wrap the SDK as agent tools
  (HTTP tool adapter), plus an MCP-friendly surface so a Mastra agent can treat
  the runtime as a remote execution environment. Shape this against how
  persiscal-agents builds tools (`lib/integrations/*`, MCP via Streamable HTTP).
- `docs/EVENT-SCHEMAS.md` — example event payloads (generated from the
  contract).
- Example Next.js/Mastra integration strategy (a short doc + snippet).

**Docs to write:**
- `SECURITY.md` — the single-container isolation caveat (advisory between
  sessions once a shell runs), best-effort per-process limits (`ulimit -v` is
  blunt; container `--memory` is the real boundary), the auth story, the
  allowlisted child env, what's NOT covered (outbound network).
- `FUTURE.md` — container-per-session (sysbox), persisted SSE ring buffer,
  semantic/disk quotas, real migration runner, multi-provider, fs.watch.

**Verify:** unit-test the SDK against the in-process app (`app.inject` or a
listening instance on an ephemeral port). No deploy needed.

---

## Phase 6 — Docker finalization & deploy to cachy

> **Status: ✅ done.** The multi-stage `Dockerfile`, `docker-compose.yml`,
> `.dockerignore`, `.env.example`, and `scripts/smoke.sh` are in the repo. See
> [`DEPLOY.md`](DEPLOY.md) for the cachy runbook and
> [`RUN-ON-LINUX.md`](RUN-ON-LINUX.md) for self-hosting on any Linux box. The
> Playwright/Chromium system deps noted below stay staged for Phase 4 — the
> image does not install them yet.

**Goal:** running on cachy, smoke-tested end to end.

**Dockerfile (extend the existing multi-stage):**
- Runtime stage adds the sandbox toolchain: `bash`, `python3`, `git`,
  `ripgrep`, `curl`, `jq`, `sqlite3`, `cron`, plus the Playwright/Chromium
  system deps (carried over from the Phase 4 spike).
- Keep it non-root (`sandbox` user), keep the build stage lean.
- The container pins its own Node — host Node on cachy (v25) is irrelevant;
  everything (incl. `npm ci`) runs in-container.

**docker-compose.yml** — already drafted with `mem_limit`/`cpus`/`pids_limit`,
`read_only` rootfs, `cap_drop: ALL`, `no-new-privileges`, `tmpfs /tmp`,
`shm_size: 1gb`, `/workspace` volume, optional `.env`. Review limits against
cachy (12 cores / 31Gi).

**Deploy to cachy** (`ssh cachy`, Docker 29.4 + Compose 5.1, user in docker
group):
1. `rsync` the repo (or `git push` + clone) — exclude `node_modules`, `dist`,
   `.dev-workspace` (`.dockerignore` already covers them).
2. `docker compose build` then `docker compose up -d`.
3. Smoke-test **every** endpoint against the running container.
4. Specifically verify the two flagged risks:
   - `fs.watch` over the Docker bind-mounted `/workspace` (the
     synchronous-emit path in `WorkspaceManager` is the reliable one; fs.watch
     is a bonus — confirm or document).
   - Playwright/Chromium actually launches inside the container.
5. Decide exposure: loopback + `tailscale serve`, or bind to the tailscale
   interface. Set `RUNTIME_TOKEN`.

**Verify:** the full endpoint sweep on cachy passes; `docker compose logs` is
clean; a `docker compose restart` correctly reports orphaned processes and
reloads cron schedules.

---

## Cross-cutting risks (carry forward)

| Risk | Mitigation / note |
|---|---|
| Session isolation is advisory once a shell runs | Documented in `README.md`; acceptable for single-tenant. True isolation = container-per-session (sysbox) — out of scope. |
| Per-process memory limits are best-effort | `ulimit -v` is blunt; container `--memory` + `--pids-limit` is the real boundary. |
| `fs.watch` flaky over Docker bind mounts | `WorkspaceManager` already emits `file_*` events synchronously; fs.watch is a bonus. Confirm behaviour in Phase 6. |
| Node 22 local vs 24 container | The container is the only runtime that matters; it pins Node 24 (stable `node:sqlite`). |
| Unbounded `/workspace` growth | Idle reaper (Phase 3) + monitoring. Hard per-session quotas deferred to `FUTURE.md`. |
| EventBus ring buffer churn under a noisy process | Per-process output cap deferred to `FUTURE.md`; SSE backpressure (2b) protects consumers. |

## Dependencies still to add

| Phase | Package | Why |
|---|---|---|
| 3 | `croner` | Cron expression parsing + scheduling, no transitive deps |
| 4 | `playwright` | Browser automation + Chromium |

Everything else (`fastify`, `@fastify/multipart`, `fastify-plugin`,
`pino-pretty`) is already installed. `node:sqlite` is built in — no package.
