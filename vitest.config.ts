import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Refuses every fetch that leaves this machine: tests never reach the real API.
    setupFiles: ["tests/setup.ts"],
  },
});
