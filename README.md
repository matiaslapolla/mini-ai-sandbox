# mini-ai-sandbox

A lightweight AI sandbox runtime — a Dockerized Linux execution workspace that
exposes HTTP + SSE APIs so an external Mastra/AI agent can execute shell
commands, manage files, run long-running processes, schedule cron jobs, drive a
browser, and stream execution events.

It is a **single self-hosted runtime**, not a distributed system. No Kubernetes,
no orchestration layer — one container, many path-isolated session workspaces.

## Status

Built in phases. **Phases 0–3, 5, and 6 complete** — the HTTP + SSE API, cron,
session lifecycle, the client SDK, the MCP endpoint, and the Docker/deploy
packaging are working and verified (111 tests). **Phase 4 (browser automation)
is deferred to run last.** See
[`docs/IMPLEMENTATION-PLAN.md`](docs/IMPLEMENTATION-PLAN.md) for the roadmap,
[`docs/DEPLOY.md`](docs/DEPLOY.md) for the cachy deploy runbook,
[`docs/RUN-ON-LINUX.md`](docs/RUN-ON-LINUX.md) to self-host on any Linux box,
and [`docs/MASTRA-WORKSPACE.md`](docs/MASTRA-WORKSPACE.md) to wire it into a
Mastra agent's `Workspace`.

| Phase | Scope | State |
|------|-------|-------|
| 0  | Scaffold, event contract, EventBus, paths, sqlite, plugins, `/health` | ✅ |
| 1  | Sessions, Workspace & File API (`/sessions`, `/files/*`, `/upload`, `/download`) | ✅ |
| 2a | Exec & Process Manager (`/exec`, `/process/*`) | ✅ |
| 2b | SSE event stream (`/events/stream`) | ✅ |
| 3  | Cron & runtime lifecycle (`/cron/*`, idle reaper) | ✅ |
| 5  | Integration layer — client SDK + MCP `/mcp` endpoint | ✅ |
| 6  | Docker finalization & deploy to cachy | ✅ |
| 4  | Browser automation — Playwright (`/browser/*`) | ⬜ deferred — runs last |

## Quickstart (local dev)

```bash
npm install
cp .env.example .env          # set WORKSPACE_ROOT to a writable local path
npm run dev                   # boots on :8080
curl localhost:8080/health
```

```bash
npm run typecheck             # tsc --noEmit
npm test                      # vitest
npm run build                 # tsc → dist/
```

## Architecture

- **Runtime**: Node.js + TypeScript (ESM), Fastify v5.
- **Sessions**: each session is a path-sandboxed directory under
  `WORKSPACE_ROOT`. Managers (`WorkspaceManager`, `ProcessManager`, …) are
  Fastify plugins decorated onto the app, with `onClose` lifecycle hooks.
- **Events**: every observable fact is a typed event (`src/events/schema.ts`).
  The `EventBus` stamps monotonic ids and keeps a ring buffer so a reconnecting
  consumer can replay the gap via `Last-Event-Id`.
- **Persistence**: `node:sqlite` (zero dependency) as a write-through audit
  mirror — live process control stays in memory.
- **Storage**: `node:sqlite` for state; the filesystem for workspaces.

## Security model — read this

This is a **single-container** runtime. A "session" is a directory, which gives
you filesystem *namespacing*, not OS-level *isolation*:

- Path sanitization (`src/lib/paths.ts`) is the enforced boundary at the **API**
  layer — it stops `/files/*`, `/upload`, `/download` from escaping a session.
- But `/exec` hands a real shell to the agent. Once a shell runs, intra-
  `WORKSPACE_ROOT` boundaries are **advisory** — the only hard boundary is the
  container itself (the agent cannot reach the host).
- This is acceptable for a **single-tenant** homeserver with your own agent
  behind Tailscale. It is **not multi-tenant safe**. True per-session isolation
  would need container-per-session (and therefore the Docker socket or a
  sandboxed runtime like sysbox) — deliberately out of scope per the spec.

Mitigations that *are* in place: non-root runtime user, read-only rootfs,
dropped capabilities, `no-new-privileges`, container-level CPU/memory/pids
limits, an allowlisted child-process environment (no secret leakage to spawned
commands), and a bearer-token guard on the API.

Set `RUNTIME_TOKEN` for any non-local deployment.
