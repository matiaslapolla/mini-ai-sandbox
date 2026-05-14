# Security model

Read this before deploying. The runtime makes a deliberate, documented
trade-off: it is a **single-container, single-tenant** execution environment,
not a multi-tenant sandbox. Understanding where the boundaries actually are is
the difference between using it safely and using it wrong.

## The one hard boundary: the container

The runtime hands an agent a real shell (`/exec`, `/process/*`) and a real
filesystem. The **only** enforced isolation boundary is the **container
itself** — the agent cannot reach the host, other containers, or the Docker
daemon. Everything inside the container is reachable once a shell runs.

This is the spec's own constraint set — no Docker socket, no privileged
container, no per-session VM. It is the right model for *your own agent on your
own homeserver behind Tailscale*. It is **not** safe for running untrusted or
multi-tenant workloads.

## Session isolation is advisory once a shell runs

A "session" is a directory under `WORKSPACE_ROOT`. That gives you filesystem
*namespacing*, not OS-level *isolation*:

- **At the API layer it is enforced.** `src/lib/paths.ts`
  (`sanitizeSessionId`, `resolveInSession`, `assertRealpathContained`) stops
  `/files/*`, `/upload`, `/download`, and `cwd` arguments from escaping a
  session directory — including via symlinks and `..` traversal.
- **Once `bash` runs, it is advisory.** `/exec` and `/process/start` pin the
  *starting* directory to the session, but the spawned shell can `cd` anywhere
  in the container, read another session's files, or read `WORKSPACE_ROOT`
  wholesale. `cwd` is a starting point, not a jail.

True per-session isolation would require container-per-session (and therefore
the Docker socket or a sandboxed runtime like sysbox) — deliberately out of
scope. Tracked in [`FUTURE.md`](./FUTURE.md).

## Per-process resource limits are best-effort

`ResourceLimits` (`cpuSeconds`, `fileSizeKb`, `virtualMemoryKb`) translate to a
`ulimit` prelude on the spawned shell. They are **best-effort**:

- `ulimit -v` (virtual memory) is blunt — JITs and Node reserve large virtual
  address space and can be killed spuriously. It is opt-in for that reason.
- `ulimit` failures are swallowed (`2>/dev/null`) — not every limit is settable
  on every host.

The **real** resource boundary is container-level: `mem_limit`, `cpus`, and
`pids_limit` in `docker-compose.yml`. Set those.

## Authentication

`RUNTIME_TOKEN` is a shared bearer secret — the floor, not defence in depth.

- **Unset** → the API is **unauthenticated**, and the runtime logs a loud
  warning at boot. Local dev only.
- **Set** → every route requires `Authorization: Bearer <token>`, compared in
  constant time. Exceptions:
  - `GET /health` — always open (monitoring); leaks nothing.
  - `GET /events/stream` — also accepts `?token=` because header-less
    `EventSource` clients exist. Server-side consumers should still use the
    header. `/mcp` uses the header like every other route.

There is **no per-session auth, no RBAC, no rate limiting**. Anyone with the
token can do anything to any session. Treat the token like a root password and
keep the runtime off the public internet — bind it to the Tailscale interface
or front it with `tailscale serve`.

## What spawned processes can and cannot see

Child processes (`/exec`, `/process/*`, cron ticks) get an **allowlisted
environment** built by `src/lib/env.ts` — `RUNTIME_TOKEN` and other runtime
secrets are **not** passed through. A command the agent runs cannot read the
runtime's own token from its environment. Callers can add their own env vars
per call; those are merged on top of the allowlist.

## What is NOT covered

- **Outbound network.** A spawned shell has whatever network access the
  container has. There is no egress filtering — the agent can `curl` anywhere
  the container can reach. If that matters, restrict it at the container /
  network layer.
- **Disk growth.** `WORKSPACE_ROOT` grows unbounded until the idle reaper
  (Phase 3) ends stale sessions; hard per-session disk quotas are not
  implemented (see `FUTURE.md`). Monitor disk.
- **Output volume.** A noisy process streams unbounded output through the
  `EventBus`; SSE backpressure protects *consumers*, but there is no
  per-process output cap yet.
- **Multi-tenancy.** Restated because it matters: do not put two parties who
  don't trust each other on one runtime.

## Mitigations that are in place

Non-root runtime user (`sandbox`), read-only root filesystem, `cap_drop: ALL`,
`no-new-privileges`, `tmpfs /tmp`, container-level CPU/memory/pids limits, the
allowlisted child environment, constant-time bearer-token comparison, and
path-sanitisation on every file-addressing endpoint.

For a single-tenant homeserver with your own agent, that is a reasonable
posture. Anything beyond that, re-read the top of this file.
