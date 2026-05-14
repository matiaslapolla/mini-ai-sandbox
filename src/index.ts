import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

/**
 * Runtime entrypoint. Loads config, builds the app, listens, announces
 * `runtime_started`, and wires graceful shutdown on SIGINT/SIGTERM.
 */

const config = loadConfig();
const app = await buildApp(config);

try {
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error({ err }, "failed to start runtime");
  process.exit(1);
}

// Signals to consumers that every event id before this one belongs to a dead
// runtime — they should re-sync from REST snapshots.
app.events.emit({
  type: "runtime_started",
  version: config.version,
  pid: process.pid,
  startedAt: new Date().toISOString(),
  capabilities: ["events", "sessions", "files", "exec", "process", "sse", "cron", "mcp"],
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "shutting down");
  app.events.emit({ type: "runtime_stopping", reason: signal });
  try {
    await app.close();
  } catch (err) {
    app.log.error({ err }, "error during shutdown");
  }
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
