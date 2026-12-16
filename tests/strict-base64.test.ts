// The container a page arrives in is standard base64, decoded strictly (decodeStrictBase64
// in src/page-reader.ts). A lax decode would hand decryptItem bytes it was never meant to
// see, so every rule is pinned here. Through the CLI the answer is always the same
// sentence, and no decrypt is attempted.
//
// Module mocking counts the decrypts: it is the only way to see that none happened, and
// the wrapper does nothing but count and call the real function.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64urlDecode } from "../src/crypto/index.js";
import { decodeStrictBase64 } from "../src/page-reader.js";
import { run } from "../src/program.js";
import { keyOfUrl, PASSPHRASE, startFakeApi, type FakeApi } from "./fake-api.js";
import { fakeIO, type FakeIO, useIsolatedHome } from "./helpers.js";

const decrypts = vi.hoisted(() => ({ calls: 0 }));

vi.mock("../src/crypto/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/crypto/index.js")>();
  return {
    ...actual,
    decryptItem: async (...args: Parameters<typeof actual.decryptItem>) => {
      decrypts.calls += 1;
      return actual.decryptItem(...args);
    },
  };
});

const env = useIsolatedHome();
let api: FakeApi;

beforeEach(async () => {
  decrypts.calls = 0;
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_FRONTEND_URL = "https://dropitx.site";
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
});
afterEach(async () => {
  await api.close();
});

describe("decodeStrictBase64", () => {
  it("decodes standard base64, padding included, to the bytes it was made from", () => {
    for (let length = 0; length <= 70; length++) {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = (i * 37 + 11) & 0xff;
      const text = Buffer.from(bytes).toString("base64");
      expect([...(decodeStrictBase64(text) ?? [])], `length ${length}`).toEqual([...bytes]);
      // Padding is part of the format: without it the value is no longer a multiple of four.
      if (text.endsWith("=")) expect(decodeStrictBase64(text.replace(/=+$/, "")), `length ${length}, padding removed`).toBeNull();
    }
  });

  it("answers null for a length that is not a multiple of four, and for nothing at all", () => {
    expect(decodeStrictBase64("RFhFMQ")).toBeNull(); // 6 characters: 4 bytes would decode, and 4 bits would be dropped silently
    expect(decodeStrictBase64("RFhFMQA")).toBeNull();
    expect(decodeStrictBase64("A")).toBeNull();
    expect(decodeStrictBase64("")).toBeNull();
  });

  it("answers null for padding anywhere but the end, and for more than two", () => {
    expect(decodeStrictBase64("QUJD=QUJD")).toBeNull();
    expect(decodeStrictBase64("QUJ=DUJD")).toBeNull();
    expect(decodeStrictBase64("=QUJDQUJD")).toBeNull();
    expect(decodeStrictBase64("QUJD====")).toBeNull();
    expect(decodeStrictBase64("QUJDRA==")).toEqual(new Uint8Array([65, 66, 67, 68])); // two at the end is the most a valid value has
  });

  it("answers null for a character outside the standard alphabet", () => {
    for (const odd of ["QUJD-UJD", "QUJD_UJD", "QUJD QUJD", "QUJD\nQUJD", "QUJDéUJD", "QUJD。UJD"]) {
      expect(decodeStrictBase64(odd), JSON.stringify(odd)).toBeNull();
    }
  });
});

describe("get, when the server's content is not strict standard base64", () => {
  const REFUSED = "Error: The server sent a page that is not a valid encrypted page.";

  /** Uploads a file encrypted and returns its keyed link. */
  async function publish(): Promise<string> {
    const path = join(env.home(), "note.md");
    writeFileSync(path, "# a page\n");
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["upload", path, "--encrypt", "--slug", "strict-one"], io), io.stderr()).toBe(0);
    expect(decrypts.calls).toBe(0);
    return io
      .stdout()
      .split("\n")
      .find((line) => line.startsWith("URL: "))!
      .slice(5);
  }

  /** Makes the content route answer `content` in place of the page's container. */
  function answerContent(content: string, slug = "strict-one"): void {
    const item = api.state.items.get(slug)!;
    api.setOverride((req) =>
      req.path === `/api/shares/${slug}/content`
        ? {
            status: 200,
            json: {
              slug,
              filename: `${slug}.dxe`,
              title: null,
              content,
              encoding: "base64",
              encrypted: true,
              enc_version: 1,
              dek_wrapped_owner: item.dekWrapped,
              burn_after_reading: false,
              burned: false,
              is_private: false,
              password_protected: false,
              language: null,
            },
          }
        : undefined,
    );
  }

  /** The real container's base64; each test below changes it in one way. */
  function containerBase64(): string {
    return api.state.items.get("strict-one")!.container.toString("base64");
  }

  it("reads the page when the content is the honest base64 (the decrypt counter works)", async () => {
    const link = await publish();
    expect(containerBase64().length % 4).toBe(0);
    const io = await fakeIO();
    expect(await run(["get", link], io)).toBe(0);
    expect(io.stdout()).toBe("# a page\n");
    expect(decrypts.calls).toBe(1);
  });

  it("refuses a length that is not a multiple of four, without a decrypt", async () => {
    const link = await publish();
    answerContent(containerBase64().slice(0, -1));
    const io = await fakeIO();
    expect(await run(["get", link], io)).toBe(1);
    expect(io.stderr().trim()).toBe(REFUSED);
    expect(io.stdout()).toBe("");
    expect(decrypts.calls).toBe(0);
  });

  it("refuses empty content, without a decrypt", async () => {
    const link = await publish();
    answerContent("");
    const io = await fakeIO();
    expect(await run(["get", link], io)).toBe(1);
    expect(io.stderr().trim()).toBe(REFUSED);
    expect(decrypts.calls).toBe(0);
  });

  it("refuses an '=' in the middle, without a decrypt", async () => {
    const link = await publish();
    const b64 = containerBase64();
    answerContent(`${b64.slice(0, 8)}=${b64.slice(8)}`);
    const io = await fakeIO();
    expect(await run(["get", link], io)).toBe(1);
    expect(io.stderr().trim()).toBe(REFUSED);
    expect(decrypts.calls).toBe(0);
  });

  it("refuses more than two '=' at the end, without a decrypt", async () => {
    const link = await publish();
    answerContent("QUJD====");
    const io = await fakeIO();
    expect(await run(["get", link], io)).toBe(1);
    expect(io.stderr().trim()).toBe(REFUSED);
    expect(decrypts.calls).toBe(0);
  });

  it("refuses a character outside the alphabet (base64url and whitespace are not standard base64), without a decrypt", async () => {
    const link = await publish();
    for (const odd of ["-", "_", " ", "\n", "é"]) {
      decrypts.calls = 0;
      const b64 = containerBase64();
      answerContent(`${b64.slice(0, 6)}${odd}${b64.slice(7)}`);
      const io = await fakeIO();
      expect(await run(["get", link], io), JSON.stringify(odd)).toBe(1);
      expect(io.stderr().trim(), JSON.stringify(odd)).toBe(REFUSED);
      expect(decrypts.calls, JSON.stringify(odd)).toBe(0);
    }
  });

  it("the key of the link is still a base64url value and is not read as standard base64", async () => {
    const link = await publish();
    // The key of the link is base64url, which the decoder of a container (standard base64) must not read.
    expect(keyOfUrl(link)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b64urlDecode(keyOfUrl(link))).toHaveLength(32);
  });
});
