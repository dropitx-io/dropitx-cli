import { describe, expect, it } from "vitest";
import { startStub } from "./helpers.js";

describe("the stub server (tests/helpers.ts)", () => {
  // The stub and the CLI under test share one event loop, and a slow disk can stop it for seconds
  // (the full trash tests write up to 1 GiB). Node closes a connection that is idle for a few
  // seconds, and on Node 20 a timed request (the CLI sends each of its requests with one, as here)
  // sent after such a stop goes out on that connection and is reset (NEX-148). Newer releases of
  // Node drop the idle connection first, so this can go red on Node 20 only.
  const timed = () => ({ signal: AbortSignal.timeout(10_000) });

  it("answers the request that follows a stopped event loop", async () => {
    const stub = await startStub(() => ({ status: 200, json: { ok: true } }));
    try {
      expect(await (await fetch(`${stub.url}/first`, timed())).json()).toEqual({ ok: true });
      // The loop turns once more, so the first connection is back in the pool; then it stops for 7 s.
      await new Promise((resolve) => setTimeout(resolve, 50));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7_000);
      const second = await fetch(`${stub.url}/second`, timed());
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ ok: true });
    } finally {
      await stub.close();
    }
  }, 30_000);
});
