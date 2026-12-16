// Spec section 9, items 2 and 7: round trips at boundary sizes, and determinism.
// Ported from the web's lib/crypto/roundtrip.test.mjs.
import { expect, test } from "vitest";
import {
  CryptoError,
  DEFAULT_CHUNK,
  DEFAULT_MAX_PLAIN,
  MIN_CHUNK,
  encryptItem,
  decryptItem,
  equalBytes,
  utf8Encode,
} from "../../src/crypto/index.js";
import { hookSubtle, rejectsCode, streamRng } from "./test-support.js";

const META = { v: 1, name: "round.bin", mime: "application/octet-stream", kind: "binary" } as const;
// plain_len = 4 (the u32be meta length) + meta + content: the reader's own sum.
const META_LEN = utf8Encode(JSON.stringify(META)).length;

function content(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7 + Math.floor(i / 251)) % 251;
  return out;
}

test("round trip at 0, 1, 2, 1023, 1024, 1025 and 5000 bytes with chunk size 1024", async () => {
  for (const size of [0, 1, 2, 1023, 1024, 1025, 5000]) {
    const plaintext = content(size);
    const encrypted = await encryptItem(plaintext, META, undefined, { chunkSize: MIN_CHUNK });
    const view = new DataView(encrypted.container.buffer);
    expect(view.getUint32(4, false), `header chunk size at ${size}`).toBe(MIN_CHUNK);
    const plainLen = Number(view.getBigUint64(8, false));
    expect(plainLen >= size + 4, `header plain length covers the meta frame at ${size}`).toBe(true);
    const decrypted = await decryptItem(encrypted.container, encrypted.dataKey);
    expect(decrypted.meta, `meta at ${size}`).toEqual(META);
    expect(equalBytes(decrypted.plaintext, plaintext), `plaintext at ${size}`).toBe(true);
  }
});

test("round trip at 1048577 bytes with the default chunk size (two chunks)", async () => {
  const plaintext = content(1048577);
  const encrypted = await encryptItem(plaintext, META);
  const view = new DataView(encrypted.container.buffer);
  expect(view.getUint32(4, false)).toBe(DEFAULT_CHUNK);
  const plainLen = Number(view.getBigUint64(8, false));
  expect(plainLen > DEFAULT_CHUNK, "the plaintext spans two chunks").toBe(true);
  const decrypted = await decryptItem(encrypted.container, encrypted.dataKey);
  expect(decrypted.meta).toEqual(META);
  expect(equalBytes(decrypted.plaintext, plaintext)).toBe(true);
});

test("the same random stream gives the same container twice", async () => {
  // Stream = data key (32) + one iv (12) per chunk; 2 chunks for this body size.
  const streamHex = "11".repeat(32) + "a1".repeat(12) + "b2".repeat(12);
  const plaintext = content(1500);
  const first = await encryptItem(plaintext, META, streamRng(streamHex), { chunkSize: MIN_CHUNK });
  const second = await encryptItem(plaintext, META, streamRng(streamHex), { chunkSize: MIN_CHUNK });
  expect(equalBytes(first.container, second.container)).toBe(true);
  expect(equalBytes(first.dataKey, second.dataKey)).toBe(true);
});

test("writer cap equals reader cap: plain_len exactly at an explicit maxPlainSize round-trips", async () => {
  const cap = 4096;
  const size = cap - 4 - META_LEN; // plain_len == cap: the reader accepts exactly this
  const encrypted = await encryptItem(content(size), META, undefined, { chunkSize: MIN_CHUNK, maxPlainSize: cap });
  const decrypted = await decryptItem(encrypted.container, encrypted.dataKey, { maxPlainSize: cap });
  expect(equalBytes(decrypted.plaintext, content(size))).toBe(true);
});

test("writer cap equals reader cap: meta frame pushing plain_len one over an explicit cap is TOO_LARGE on encrypt", async () => {
  const cap = 4096;
  const size = cap - 4 - META_LEN + 1; // content alone fits the old check, plain_len does not
  await rejectsCode(
    encryptItem(content(size), META, undefined, { chunkSize: MIN_CHUNK, maxPlainSize: cap }),
    "TOO_LARGE",
  );
});

test(
  "writer cap equals reader cap: plain_len exactly at DEFAULT_MAX_PLAIN round-trips",
  { timeout: 120_000 },
  async () => {
    const size = DEFAULT_MAX_PLAIN - 4 - META_LEN; // plain_len == the default cap
    const encrypted = await encryptItem(content(size), META); // default chunk size: 50 chunks
    const view = new DataView(encrypted.container.buffer);
    expect(Number(view.getBigUint64(8, false))).toBe(DEFAULT_MAX_PLAIN);
    const decrypted = await decryptItem(encrypted.container, encrypted.dataKey);
    expect(equalBytes(decrypted.plaintext, content(size))).toBe(true);
  },
);

test(
  "writer cap equals reader cap: meta frame pushing plain_len one over DEFAULT_MAX_PLAIN is TOO_LARGE on encrypt",
  { timeout: 120_000 },
  async () => {
    const size = DEFAULT_MAX_PLAIN - 4 - META_LEN + 1;
    await rejectsCode(encryptItem(content(size), META), "TOO_LARGE");
  },
);

// U17 (PR 4a-2 item 16): decryptItem leaves one copy of the plaintext, the one
// it returns. The chunk answers of subtle.decrypt and the concatenated buffer
// are zeroed once the returned array is built — and on every throw. The
// concatenated buffer is observed through the DataView the meta parsing builds
// on it (the only DataView whose backing buffer is not the container).
test("decryptItem zeroes the chunk answers and the concatenated buffer, keeping only the returned plaintext", async () => {
  const answers: { buffer: ArrayBuffer; atCapture: Uint8Array }[] = [];
  const restoreDecrypt = hookSubtle("decrypt", {
    after: (_args, result) => {
      const out = result as ArrayBuffer;
      answers.push({ buffer: out, atCapture: new Uint8Array(out).slice() });
    },
  });
  const RealDataView = globalThis.DataView;
  const dataViewBuffers: ArrayBuffer[] = [];
  const RecordingDataView = function (...args: [ArrayBufferLike, number?, number?]): DataView {
    if (args[0] instanceof ArrayBuffer) dataViewBuffers.push(args[0]);
    return new RealDataView(...args);
  } as unknown as typeof DataView;
  globalThis.DataView = RecordingDataView;
  try {
    // A two-chunk item, 1500 bytes of content at the 1024-byte chunk size.
    const plaintext = content(1500);
    const encrypted = await encryptItem(plaintext, META, undefined, { chunkSize: MIN_CHUNK });
    dataViewBuffers.length = 0;
    const opened = await decryptItem(encrypted.container, encrypted.dataKey);
    expect(answers.length, "two chunk decrypts").toBe(2);
    expect(opened.plaintext.length > 0, "the returned plaintext is the copy that leaves").toBe(true);
    for (let i = 0; i < opened.plaintext.length; i++) {
      expect(opened.plaintext[i], `the returned array holds the plaintext at ${i}`).toBe(plaintext[i]);
    }
    for (const answer of answers) {
      expect(answer.atCapture.some((byte) => byte !== 0), "each chunk answer held plaintext").toBe(true);
      expect(new Uint8Array(answer.buffer).every((byte) => byte === 0), "each chunk answer reads all zero after the return").toBe(true);
    }
    // The concatenated buffer (the meta DataView's backing store): not the
    // container, and not one of the per-chunk u32be buffers (4 bytes each).
    const concatBuffers = dataViewBuffers.filter(
      (buffer) => buffer !== encrypted.container.buffer && buffer.byteLength !== 4,
    );
    expect(concatBuffers.length, "one DataView sits on the concatenated buffer").toBe(1);
    expect(
      new Uint8Array(concatBuffers[0]).every((byte) => byte === 0),
      "the concatenated buffer reads all zero after the return",
    ).toBe(true);

    // A throw on the second chunk: the first chunk's buffer is wiped too, and
    // nothing is returned.
    answers.length = 0;
    dataViewBuffers.length = 0;
    const broken = encrypted.container.slice();
    broken[broken.length - 3] ^= 0x40; // corrupt the last chunk's tag
    const error: unknown = await decryptItem(broken, encrypted.dataKey).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error, "the broken second chunk fails the decrypt").toBeInstanceOf(CryptoError);
    expect((error as CryptoError).code).toBe("DECRYPT_FAILED");
    expect(answers.length, "only the first chunk decrypted").toBe(1);
    expect(answers[0].atCapture.some((byte) => byte !== 0), "the first chunk's answer held plaintext").toBe(true);
    expect(new Uint8Array(answers[0].buffer).every((byte) => byte === 0), "the first chunk's buffer reads all zero after the throw").toBe(true);
  } finally {
    restoreDecrypt();
    globalThis.DataView = RealDataView;
  }
});
