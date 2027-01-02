import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Refuses every fetch that leaves this machine: tests never reach the real API.
    setupFiles: ["tests/setup.ts"],
    // A machine shared with other jobs can make a slow test take many times longer: the suite
    // compiles the package and seals notes at the size limit (NEX-148).
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
