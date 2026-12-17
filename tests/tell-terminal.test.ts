import { describe, expect, it, vi } from "vitest";

// No test may touch a real terminal: node:fs here refuses /dev/tty, so tellTerminal
// takes the path a machine without a terminal takes.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (args[0] === "/dev/tty") throw new Error("ENXIO: no such device or address, open '/dev/tty'");
      return actual.openSync(...args);
    },
  };
});

const prompt = await import("../src/prompt.js");

describe("tellTerminal", () => {
  it("writes the line to stderr when there is no terminal, ending with a newline", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      prompt.tellTerminal("Error: The account key did not unlock with this passphrase. Try again.");
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0][0])).toBe("Error: The account key did not unlock with this passphrase. Try again.\n");
    } finally {
      stderr.mockRestore();
    }
  });
});
