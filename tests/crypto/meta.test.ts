// Spec section 9, item 5: meta validation — invalid JSON, wrong v, missing keys,
// bad mime, over-long name, bad kind. Containers are sealed by hand here because
// encryptItem always wraps the plaintext in its own valid meta frame; a hostile
// meta frame has to reach the reader as the plaintext itself.
// Ported from dropitx-io/dropitx at 7b9eaef, lib/crypto/meta.test.mjs.
import { expect, test } from "vitest";
import { concatBytes, decryptItem, utf8Encode, validateItemMeta } from "../../src/crypto/index.js";
import { rejectsCode, throwsCode } from "./test-support.js";

const CHUNK = 1024;

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

/** Seal raw plaintext bytes into an honest DXE1 container with a local AES-GCM key. */
async function sealRaw(plaintext: Uint8Array): Promise<{ container: Uint8Array; dataKey: Uint8Array }> {
  const dek = crypto.getRandomValues(new Uint8Array(32));
  const header = concatBytes(
    utf8Encode("DXE1"),
    u32be(CHUNK),
    (() => {
      const len = new Uint8Array(8);
      new DataView(len.buffer).setBigUint64(0, BigInt(plaintext.length), false);
      return len;
    })(),
  );
  const key = await crypto.subtle.importKey("raw", dek, "AES-GCM", false, ["encrypt", "decrypt"]);
  const parts = [header];
  const count = Math.max(1, Math.ceil(plaintext.length / CHUNK));
  for (let i = 0; i < count; i++) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const chunk = plaintext.slice(i * CHUNK, (i + 1) * CHUNK);
    const isLast = i === count - 1 ? 1 : 0;
    // A fresh copy so the view is backed by a plain ArrayBuffer, as Web Crypto requires.
    const aad = new Uint8Array(concatBytes(header, u32be(i), new Uint8Array([isLast])));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, chunk);
    parts.push(concatBytes(u32be(12 + chunk.length + 16), iv, new Uint8Array(ciphertext)));
  }
  return { container: concatBytes(...parts), dataKey: dek };
}

/** A valid meta frame around innocent content. */
function metaFrame(metaJson: string): Uint8Array {
  const metaBytes = utf8Encode(metaJson);
  return concatBytes(u32be(metaBytes.length), metaBytes, utf8Encode("hello"));
}

async function expectBadFormat(name: string, metaJson: string) {
  const { container, dataKey } = await sealRaw(metaFrame(metaJson));
  await rejectsCode(decryptItem(container, dataKey), "BAD_FORMAT", name);
}

test("invalid JSON in the meta frame is a bad format", async () => {
  await expectBadFormat("not json", "this is not json{{{");
});

test("a v that is not 1 is a bad format", async () => {
  await expectBadFormat("v 2", JSON.stringify({ v: 2, name: "a.txt", mime: "text/plain", kind: "text" }));
  await expectBadFormat("v string", JSON.stringify({ v: "1", name: "a.txt", mime: "text/plain", kind: "text" }));
});

test("a missing key is a bad format", async () => {
  await expectBadFormat("no kind", JSON.stringify({ v: 1, name: "a.txt", mime: "text/plain" }));
  await expectBadFormat("no name", JSON.stringify({ v: 1, mime: "text/plain", kind: "text" }));
});

test("an upper-case or pattern-failing mime is a bad format", async () => {
  await expectBadFormat("upper mime", JSON.stringify({ v: 1, name: "a.txt", mime: "TEXT/PLAIN", kind: "text" }));
  await expectBadFormat("no slash", JSON.stringify({ v: 1, name: "a.txt", mime: "textplain", kind: "text" }));
  await expectBadFormat("empty subtype", JSON.stringify({ v: 1, name: "a.txt", mime: "text/", kind: "text" }));
  await expectBadFormat("leading slash", JSON.stringify({ v: 1, name: "a.txt", mime: "/plain", kind: "text" }));
  await expectBadFormat("parameters", JSON.stringify({ v: 1, name: "a.txt", mime: "text/plain; charset", kind: "text" }));
});

test("a name over 1024 code points is a bad format", async () => {
  await expectBadFormat("1025 ascii", JSON.stringify({ v: 1, name: "a".repeat(1025), mime: "text/plain", kind: "text" }));
  await expectBadFormat("1025 code points", JSON.stringify({ v: 1, name: "🔐".repeat(1025), mime: "text/plain", kind: "text" }));
});

test("a kind that is not text or binary is a bad format", async () => {
  await expectBadFormat("kind post", JSON.stringify({ v: 1, name: "a.txt", mime: "text/plain", kind: "post" }));
});

test("an honest container with a hand-built valid meta frame decrypts", async () => {
  const { container, dataKey } = await sealRaw(metaFrame(JSON.stringify({ v: 1, name: "ok.md", mime: "text/markdown", kind: "text" })));
  const decrypted = await decryptItem(container, dataKey);
  expect(decrypted.meta.name).toBe("ok.md");
  expect(new TextDecoder().decode(decrypted.plaintext)).toBe("hello");
});

test("an over-long or overflowing meta frame is a bad format", async () => {
  const overMax = concatBytes(u32be(20000), utf8Encode(JSON.stringify({ v: 1, name: "a", mime: "a/b", kind: "text" })), utf8Encode("x"));
  const sealed = await sealRaw(overMax);
  await rejectsCode(decryptItem(sealed.container, sealed.dataKey), "BAD_FORMAT");
  const overflowing = concatBytes(u32be(65535), utf8Encode("x"));
  const sealedShort = await sealRaw(overflowing);
  await rejectsCode(decryptItem(sealedShort.container, sealedShort.dataKey), "BAD_FORMAT");
});

test("validateItemMeta accepts the valid shape, drops unknown keys and rejects the rest", () => {
  const valid = { v: 1, name: "báo cáo —期末 レポート.md", mime: "text/markdown", kind: "text", extra: "ignored" };
  const parsed = validateItemMeta(valid);
  expect(parsed).toEqual({ v: 1, name: valid.name, mime: "text/markdown", kind: "text" });
  expect(validateItemMeta({ v: 1, name: "🔐".repeat(1024), mime: "text/plain", kind: "binary" }).kind).toBe("binary");
  expect(validateItemMeta({ v: 1, name: "", mime: "a/b", kind: "text" }).name).toBe("");
  for (const bad of [
    null,
    "meta",
    42,
    [],
    { v: 1, name: 7, mime: "text/plain", kind: "text" },
    { v: 1, name: "a", mime: "a/b", kind: "other" },
    { v: 1, name: "".padStart(1025, "a"), mime: "a/b", kind: "text" },
  ]) {
    throwsCode(() => validateItemMeta(bad), "BAD_FORMAT", JSON.stringify(bad)?.slice(0, 40));
  }
});
