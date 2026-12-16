import { describe, expect, it } from "vitest";
import { run } from "../src/program.js";
import { fakeIO, startStub, useIsolatedHome } from "./helpers.js";

useIsolatedHome();

describe("the network guard (tests/setup.ts)", () => {
  it("refuses a fetch that leaves this machine, by every way of giving the address", async () => {
    for (const target of ["https://api.dropitx.site/api/account/key", "https://example.com/", new URL("http://10.0.0.1/")]) {
      await expect(fetch(target), String(target)).rejects.toThrow("Tests are network-free and never reach the real API");
    }
    await expect(fetch(new Request("https://api.dropitx.site/"))).rejects.toThrow("network-free");
  });

  it("lets a loopback request through, so the stub and the closed port keep working", async () => {
    const stub = await startStub(() => ({ status: 200, json: { ok: true } }));
    try {
      expect(await (await fetch(`${stub.url}/x`)).json()).toEqual({ ok: true });
    } finally {
      await stub.close();
    }
  });

  it("catches the case it exists for: a CLI call with no API address configured", async () => {
    delete process.env.DROPITX_API_URL;
    process.env.DROPITX_API_KEY = "shk_test";
    const io = await fakeIO();
    expect(await run(["key", "status"], io)).toBe(1);
    expect(io.stderr()).toContain("Tests are network-free and never reach the real API: refused a request to https://api.dropitx.site");
  });
});
