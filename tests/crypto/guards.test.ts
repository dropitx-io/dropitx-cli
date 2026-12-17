// Spec section 9, item 4: guards fire before any large allocation.
// Ported from dropitx-io/dropitx at 7b9eaef, lib/crypto/guards.test.mjs.
import { expect, test } from "vitest";
import { concatBytes, decryptItem, encryptItem, equalBytes } from "../../src/crypto/index.js";
import { rejectsCode } from "./test-support.js";

const META = { v: 1, name: "guard.bin", mime: "application/octet-stream", kind: "binary" } as const;

function header(chunkSize: number, plainLen: number): Uint8Array {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("DXE1"), 0);
  view.setUint32(4, chunkSize, false);
  view.setBigUint64(8, BigInt(plainLen), false);
  return out;
}

function junk(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

test("a header claiming 2^40 plain bytes with a 200-byte container is too large", async () => {
  const forged = concatBytes(header(1024, 2 ** 40), junk(200 - 16));
  expect(forged.length).toBe(200);
  await rejectsCode(decryptItem(forged, junk(32)), "TOO_LARGE");
});

test("an out-of-range chunk size is rejected: 1023 and 1048577", async () => {
  for (const chunkSize of [1023, 1048577]) {
    const forged = concatBytes(header(chunkSize, 100), junk(184));
    await rejectsCode(decryptItem(forged, junk(32)), "BAD_FORMAT", `chunk size ${chunkSize}`);
  }
});

test("a plain length above the caller's limit is too large", async () => {
  const forged = concatBytes(header(1024, 5000), junk(200 - 16));
  await rejectsCode(decryptItem(forged, junk(32), { maxPlainSize: 4096 }), "TOO_LARGE");
  // The same container passes the limit check and fails later, on the length: no allocation.
  await rejectsCode(decryptItem(forged, junk(32), { maxPlainSize: 2 ** 40 }), "CORRUPT");
});

test("an honest container still decrypts when the caller allows a smaller limit than the default", async () => {
  const plaintext = new Uint8Array(3000);
  const encrypted = await encryptItem(plaintext, META, undefined, { chunkSize: 1024 });
  const decrypted = await decryptItem(encrypted.container, encrypted.dataKey, { maxPlainSize: 4096 });
  expect(equalBytes(decrypted.plaintext, plaintext)).toBe(true);
});
