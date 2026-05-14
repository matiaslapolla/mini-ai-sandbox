import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Process spawning / sqlite / fs work happens for real in tests; give them
    // room but keep them honest.
    testTimeout: 15_000,
  },
});
