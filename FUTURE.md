# Future work

Deliberately deferred. The runtime is intentionally a small, single-container,
single-tenant system (see [`SECURITY.md`](./SECURITY.md)); everything here
would expand that scope and is out of the current build's remit. Recorded so
the trade-offs are explicit, not forgotten.

## Isolation

- **Container-per-session.** The big one. Today a session is a directory and
  isolation is advisory once a shell runs. Real per-session isolation needs a
  container or micro-VM per session — sysbox, gVisor, or Firecracker — which in
  turn needs either the Docker socket or a sandboxed runtime. This is the path
  to multi-tenant safety.
- **Outbound network controls.** Egress filtering / allowlisting for spawned
  processes. Today a shell reaches whatever the container reaches.

## Durability & limits

- **Persisted SSE ring buffer.** The `EventBus` ring buffer is in-memory — a
  restart drops it (consumers re-sync via `runtime_started` + REST snapshots,
  which is correct but coarse). Persisting it (sqlite or a file) would let a
  consumer replay across a runtime restart.
- **Per-process output cap.** A noisy process streams unbounded output through
  the `EventBus`. SSE backpressure protects consumers, but the producer side is
  uncapped — a per-process byte cap with a `truncated` marker would bound it.
- **Hard disk quotas.** The idle reaper bounds *stale* growth; it does not stop
  one active session filling the disk. Per-session quotas (loopback fs, project
  quotas, or a periodic `du` sweep with enforcement) would.
- **Real migration runner.** The sqlite schema is applied with idempotent
  `CREATE TABLE IF NOT EXISTS`. A versioned migration runner is needed before
  the schema changes in a non-additive way.

## Surface

- **Publish the SDK as a package.** `src/sdk/` is shipped as source. Publishing
  it (`@mini-ai-sandbox/sdk`) needs `.d.ts` emission (`declaration: true`,
  scoped to the SDK), an `exports` map, and a build that bundles the re-exported
  runtime types. Until then, consume it via a `file:`/workspace dependency or
  the MCP endpoint.
- **Upload/download as MCP tools.** The `/mcp` surface covers exec, files,
  processes, cron, and sessions. Binary upload/download don't map cleanly to a
  JSON tool call — they stay REST-only for now. Base64 via `sandbox_write_file`
  / `sandbox_read_file` covers small files.
- **`fs.watch`-driven file events.** File events are emitted *synchronously* by
  `WorkspaceManager` on its own writes — reliable, but blind to files a shell
  creates directly. An `fs.watch` layer would catch those, at the cost of
  flakiness over Docker bind mounts (confirm/abandon during the Phase 6 deploy).
- **Multi-provider / richer auth.** One shared bearer token, no RBAC, no
  per-session auth, no rate limiting. A real multi-consumer deployment would
  want scoped tokens and per-session access control.
- **`tool_execution` events.** The event type is reserved in the contract but
  not yet emitted — the MCP/SDK tool layers could emit `tool_execution`
  (`started`/`completed`/`failed`) for observability.
- **Browser automation.** `/browser/*` (Playwright) is Phase 4 — the
  `browser_*` event contract is already defined; the endpoints and the
  Chromium-in-container Docker work are pending.
