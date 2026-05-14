import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

export interface TestApp {
  app: FastifyInstance;
  /** Absolute path of the throwaway workspace directory for this test. */
  workspaceRoot: string;
  /** Closes the app and removes the temp workspace. Call in afterEach. */
  cleanup: () => Promise<void>;
}

/**
 * Build a fully-wired app against a throwaway temp workspace and an in-memory
 * sqlite database. `env` overrides are merged on top of the test defaults — so
 * e.g. `buildTestApp({ RUNTIME_TOKEN: "x" })` exercises the auth path.
 */
export async function buildTestApp(env: Record<string, string> = {}): Promise<TestApp> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "sandbox-test-"));
  const config = loadConfig({
    NODE_ENV: "test",
    WORKSPACE_ROOT: workspaceRoot,
    DB_PATH: ":memory:",
    LOG_LEVEL: "silent",
    ...env,
  });
  const app = await buildApp(config);
  return {
    app,
    workspaceRoot,
    cleanup: async () => {
      // Tolerate an already-closed app: some tests close it themselves to
      // exercise the shutdown path.
      try {
        await app.close();
      } catch {
        // already closed
      }
      await rm(workspaceRoot, { recursive: true, force: true });
    },
  };
}
