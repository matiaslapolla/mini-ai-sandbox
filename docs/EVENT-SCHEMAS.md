# Event schemas

Every observable runtime fact is one event from the discriminated union in
[`src/events/schema.ts`](../src/events/schema.ts) — that file is the contract,
this doc is a worked example of each variant. The SDK re-exports the contract
verbatim (`import type { RuntimeEvent } from "@mini-ai-sandbox/sdk"`).

## Envelope

Every event carries the same envelope, stamped by the `EventBus`:

| field | type | meaning |
|---|---|---|
| `id` | `number` | Monotonic integer, unique **per runtime process**. Resets to 1 on restart — see `runtime_started`. |
| `ts` | `string` | ISO 8601 timestamp. |
| `sessionId` | `string \| null` | The session the event belongs to, or `null` for runtime-global events. |

Consumers order events by `id` and detect gaps with it. On reconnect, send the
last `id` you saw as `Last-Event-Id`; the runtime replays the gap, or sends a
`stream_reset` if the gap is unrecoverable.

`type` is the discriminant. Below, each example shows the **full wire object**
(envelope + body).

## Runtime-global events (`sessionId: null`)

```jsonc
// runtime_started — every id before this belongs to a dead runtime; re-sync from REST.
{ "id": 1, "ts": "2026-05-14T12:00:00.000Z", "sessionId": null,
  "type": "runtime_started", "version": "0.1.0", "pid": 4123,
  "startedAt": "2026-05-14T12:00:00.000Z",
  "capabilities": ["events", "sessions", "files", "exec", "process", "sse", "cron", "mcp"] }

// runtime_stopping — the runtime is shutting down (reason is the signal or cause).
{ "id": 982, "ts": "2026-05-14T18:30:00.000Z", "sessionId": null,
  "type": "runtime_stopping", "reason": "SIGTERM" }

// runtime_log — a runtime-level log line worth surfacing to a consumer.
{ "id": 14, "ts": "2026-05-14T12:00:01.200Z", "sessionId": null,
  "type": "runtime_log", "level": "warn", "message": "RUNTIME_TOKEN is not set",
  "detail": { "advice": "set it for any non-local deployment" } }

// error — a background failure not tied to a single HTTP response.
{ "id": 233, "ts": "2026-05-14T13:11:09.880Z", "sessionId": "sess_a1b2",
  "type": "error", "scope": "process", "message": "Failed to signal process: ESRCH",
  "code": "process_signal_failed", "detail": { "processId": "proc_9f8e" } }

// stream_reset — sent to a single SSE subscriber whose Last-Event-Id predates the buffer.
{ "id": 870, "ts": "2026-05-14T17:00:00.000Z", "sessionId": null,
  "type": "stream_reset", "reason": "Last-Event-Id predates the event buffer; re-sync from REST snapshots",
  "oldestAvailableId": 371 }
```

`level` ∈ `debug | info | warn | error`.

## Session events

```jsonc
// session_started
{ "id": 20, "ts": "2026-05-14T12:05:00.000Z", "sessionId": "sess_a1b2",
  "type": "session_started", "createdAt": "2026-05-14T12:05:00.000Z",
  "workspacePath": "/workspace/sess_a1b2" }

// session_idle_warning — emitted by the idle reaper before it reaps a session.
{ "id": 540, "ts": "2026-05-14T12:30:00.000Z", "sessionId": "sess_a1b2",
  "type": "session_idle_warning", "idleMs": 1500000, "reapAt": "2026-05-14T12:35:00.000Z" }

// session_ended — reason ∈ idle_timeout | explicit | runtime_shutdown
{ "id": 612, "ts": "2026-05-14T12:35:00.000Z", "sessionId": "sess_a1b2",
  "type": "session_ended", "reason": "idle_timeout" }
```

## Process events

Process events key on `processId` (runtime-assigned, stable) — never on `pid`,
which the OS reuses. `stdout`/`stderr` carry a per-process `seq` so a consumer
can detect intra-process gaps without scanning the global `id` space.

```jsonc
// process_started — kind ∈ foreground | background | cron
{ "id": 31, "ts": "2026-05-14T12:06:00.000Z", "sessionId": "sess_a1b2",
  "type": "process_started", "processId": "proc_9f8e", "pid": 4200,
  "command": "npm run build", "cwd": "/workspace/sess_a1b2", "kind": "background",
  "startedAt": "2026-05-14T12:06:00.000Z" }

// stdout / stderr — chunk is a UTF-8 string; seq is the shared stdout+stderr ordinal.
{ "id": 32, "ts": "2026-05-14T12:06:00.300Z", "sessionId": "sess_a1b2",
  "type": "stdout", "processId": "proc_9f8e", "seq": 0, "chunk": "> building...\n" }
{ "id": 33, "ts": "2026-05-14T12:06:01.100Z", "sessionId": "sess_a1b2",
  "type": "stderr", "processId": "proc_9f8e", "seq": 1, "chunk": "warning: deprecated API\n" }

// process_exited — reason ∈ exited | killed | timeout | runtime_shutdown | spawn_error
{ "id": 88, "ts": "2026-05-14T12:06:42.000Z", "sessionId": "sess_a1b2",
  "type": "process_exited", "processId": "proc_9f8e", "pid": 4200,
  "exitCode": 0, "signal": null, "durationMs": 42000, "reason": "exited" }
```

## File events

File paths are always **relative to the session root**, POSIX-style.

```jsonc
{ "id": 40, "ts": "2026-05-14T12:07:00.000Z", "sessionId": "sess_a1b2",
  "type": "file_created", "path": "src/index.ts", "size": 1280 }
{ "id": 41, "ts": "2026-05-14T12:07:05.000Z", "sessionId": "sess_a1b2",
  "type": "file_modified", "path": "src/index.ts", "size": 1340 }
{ "id": 42, "ts": "2026-05-14T12:08:00.000Z", "sessionId": "sess_a1b2",
  "type": "file_deleted", "path": "src/old.ts" }
{ "id": 43, "ts": "2026-05-14T12:08:10.000Z", "sessionId": "sess_a1b2",
  "type": "file_renamed", "fromPath": "src/a.ts", "toPath": "src/b.ts" }
```

## Cron events

`cron_executed` carries the spawned `processId`, so its `process_*` events
(`process_started`, `stdout`, `process_exited`, …) are linkable to the run.

```jsonc
{ "id": 50, "ts": "2026-05-14T12:09:00.000Z", "sessionId": "sess_a1b2",
  "type": "cron_scheduled", "cronId": "cron_7c6d", "schedule": "0 9 * * *",
  "command": "./backup.sh", "nextRunAt": "2026-05-15T09:00:00.000Z" }
{ "id": 51, "ts": "2026-05-15T09:00:00.000Z", "sessionId": "sess_a1b2",
  "type": "cron_executed", "cronId": "cron_7c6d", "processId": "proc_e4f5",
  "startedAt": "2026-05-15T09:00:00.000Z" }
{ "id": 52, "ts": "2026-05-15T09:00:00.000Z", "sessionId": "sess_a1b2",
  "type": "cron_failed", "cronId": "cron_7c6d", "message": "session is no longer active" }
{ "id": 53, "ts": "2026-05-15T10:00:00.000Z", "sessionId": "sess_a1b2",
  "type": "cron_removed", "cronId": "cron_7c6d" }
```

## Browser events (Phase 4 — not yet emitted)

The contract is defined; the `/browser/*` endpoints land in Phase 4.

```jsonc
{ "id": 60, "ts": "...", "sessionId": "sess_a1b2", "type": "browser_launched" }
{ "id": 61, "ts": "...", "sessionId": "sess_a1b2", "type": "browser_navigated",
  "url": "https://example.com", "status": 200 }
{ "id": 62, "ts": "...", "sessionId": "sess_a1b2", "type": "browser_screenshot",
  "artifactPath": "screenshots/example.png" }
{ "id": 63, "ts": "...", "sessionId": "sess_a1b2", "type": "browser_console",
  "level": "error", "text": "Uncaught TypeError" }
{ "id": 64, "ts": "...", "sessionId": "sess_a1b2", "type": "browser_closed" }
{ "id": 65, "ts": "...", "sessionId": "sess_a1b2", "type": "browser_error",
  "message": "navigation timeout" }
```

## Tool execution events (Phase 5+ — reserved)

```jsonc
{ "id": 70, "ts": "...", "sessionId": "sess_a1b2", "type": "tool_execution",
  "toolName": "sandbox_exec", "status": "completed", "durationMs": 120,
  "detail": { "exitCode": 0 } }
```

`status` ∈ `started | completed | failed`.
