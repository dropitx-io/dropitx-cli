// The passphrase policy (src/passphrase-policy.ts): the product minimum of 15
// code points (decided in the round-3 review: no second factor, OWASP treats
// under 15 as weak without MFA), the 128 ceiling, reader counting (surrogate
// pairs, combining sequences), NFC equivalence, the bundled common list (which
// keeps only entries of 15 or more code points), lone surrogates.
// Ported from the web's lib/passphrase-policy.test.mjs.
import { expect, test } from "vitest";
import {
  PASSPHRASE_HINT,
  PASSPHRASE_UNCHECKED_HINT,
  assessPassphrase,
  isCommonPassphrase,
} from "../../src/passphrase-policy.js";
import { hookSubtle } from "./test-support.js";

const BASE_14 = "qz7xk92vbw3m8n"; // 14 code points, not on the common list
const BASE_13 = "qz7xk92vbw3m8"; // 13 code points
const WORD_14 = "xkq2v9zu1wpm4r"; // 14 code points
const FOUR_WORDS = "tangerine vault soda quilt";

// U16 (PR 4a-2 item 15 b): a failed blocklist load is not cached. This file's
// first test: the blocklist has not loaded yet in this process (each test file
// runs with fresh modules), so the lazy import can be made to fail exactly once
// by breaking the global atob the loader decodes with. Every decode goes
// through a counting wrapper, so the reload after the failure is counted too.
test("a failed blocklist load is not cached: the next check loads again, in-flight checks share the load", async () => {
  const realAtob = globalThis.atob;
  let atobCalls = 0;
  const countingAtob = (text: string): string => {
    atobCalls += 1;
    return realAtob(text);
  };
  globalThis.atob = () => {
    atobCalls += 1;
    throw new TypeError("the blocklist chunk failed to load");
  };
  // Two checks arriving during the one failing load share it (one decode call)
  // and both refuse (fail closed): the verdict is `unchecked` with the one
  // sentence, never an unhandled rejection.
  const results = await Promise.allSettled([assessPassphrase(FOUR_WORDS), assessPassphrase(BASE_14 + "r")]);
  expect(atobCalls, "the two checks shared the single in-flight load").toBe(1);
  for (const result of results) {
    expect(result.status, "a failed load answers, it does not reject").toBe("fulfilled");
    const verdict = (result as PromiseFulfilledResult<{ ok: boolean; reason?: string; hint: string }>).value;
    expect(verdict.ok, "a failed load still refuses the passphrase").toBe(false);
    expect(verdict.reason).toBe("unchecked");
    expect(verdict.hint, "the sentence is the unchecked hint").toBe(PASSPHRASE_UNCHECKED_HINT);
  }
  // The next check loads again and answers as on a fresh page.
  globalThis.atob = countingAtob;
  const verdict = await assessPassphrase(FOUR_WORDS);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
  expect(atobCalls, "the failed load was not cached: the second check loaded again").toBe(2);
  // A second failure cannot be forced from the test runner: the successful load
  // has set the module's digest index, which never reloads. Covered instead:
  // the share, the fail-closed refusal, and the reload after the failure.
  globalThis.atob = realAtob;
});

test("14 code points is too short and 15 code points has ok length", async () => {
  const short = await assessPassphrase(BASE_14);
  expect([...BASE_14].length).toBe(14);
  expect(short.ok).toBe(false);
  expect(short.reason).toBe("too_short");
  expect(short.hint).toBe(PASSPHRASE_HINT);
  const atMinimum = await assessPassphrase(BASE_14 + "r");
  expect([...(BASE_14 + "r")].length).toBe(15);
  expect(atMinimum.ok, JSON.stringify(atMinimum)).toBe(true);
  expect(atMinimum.reason).toBeUndefined();
  expect(atMinimum.hint).toBe(PASSPHRASE_HINT);
});

test("128 code points is accepted and 129 code points is too long", async () => {
  const atCeiling = BASE_13.repeat(9) + "qz7xk92vbw3"; // exactly 128 code points
  expect([...atCeiling].length).toBe(128);
  const ok = await assessPassphrase(atCeiling);
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
  const over = atCeiling + "q";
  expect([...over].length).toBe(129);
  const long = await assessPassphrase(over);
  expect(long.ok).toBe(false);
  expect(long.reason).toBe("too_long");
  expect(long.hint).toBe(PASSPHRASE_HINT);
});

test("a surrogate pair counts as one code point, as a reader counts", async () => {
  // 13 + 1 = 14 code points: too short at the 15 minimum. A UTF-16-unit counter would read 15.
  const withPair = BASE_13 + "🔐";
  expect(withPair.length, "15 UTF-16 units").toBe(15);
  expect([...withPair].length, "14 code points").toBe(14);
  const short = await assessPassphrase(withPair);
  expect(short.ok).toBe(false);
  expect(short.reason).toBe("too_short");
  // 13 + 2 pairs = 15 code points: length passes (and the words are not common).
  const twoPairs = BASE_13 + "🔐🔑";
  expect([...twoPairs].length).toBe(15);
  const ok = await assessPassphrase(twoPairs);
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
});

test("a combining sequence composes before counting: NFC-equivalent inputs get the same verdict", async () => {
  // word_14 + combining acute is 16 raw code points but 15 after NFC: length ok.
  const decomposed = WORD_14 + "e\u0301";
  expect([...decomposed].length, "16 code points before NFC").toBe(16);
  const composed = await assessPassphrase(WORD_14 + "é");
  const verdict = await assessPassphrase(decomposed);
  expect(composed.ok, JSON.stringify(composed)).toBe(true);
  expect(verdict, "NFC-equivalent inputs must get the same verdict").toEqual(composed);

  // One shorter: base_13 + e + combining acute is 15 raw code points, 14 after NFC: too short.
  const shortDecomposed = BASE_13 + "e\u0301";
  const shortComposed = await assessPassphrase(BASE_13 + "é");
  const shortVerdict = await assessPassphrase(shortDecomposed);
  expect(shortVerdict.ok).toBe(false);
  expect(shortVerdict.reason).toBe("too_short");
  expect(shortVerdict).toEqual(shortComposed);
});

test("the 15-code-point entries of the source are refused as common", async () => {
  // Every one is on the rebuilt list (entries of 15 or more code points of the
  // whole pinned source), and the common check runs before the length check.
  for (const input of [
    "passwordpassword",
    "qwertyuiopasdfgh",
    "aaaaaaaaaaaaaaa",
    "123456789012345",
    "1234567890123456",
  ]) {
    const verdict = await assessPassphrase(input);
    expect(verdict.ok, input).toBe(false);
    expect(verdict.reason, input).toBe("common");
    expect(verdict.hint, input).toBe(PASSPHRASE_HINT);
  }
});

test("short classics are still refused, now by the length below the 15 minimum", async () => {
  // The rebuilt list keeps only entries of 15 or more code points, so these no
  // longer sit on it; the length check refuses them instead. Refused either way.
  for (const input of ["password", "123456", "Password", "PASSWORD"]) {
    const verdict = await assessPassphrase(input);
    expect(verdict.ok, input).toBe(false);
    expect(verdict.reason, input).toBe("too_short");
  }
});

test("isCommonPassphrase matches the list through NFC and lower casing", async () => {
  expect(await isCommonPassphrase("passwordpassword")).toBe(true);
  expect(await isCommonPassphrase("PASSWORDPASSWORD"), "the candidate is lowercased before hashing").toBe(true);
  expect(await isCommonPassphrase("1234567890123456")).toBe(true);
  expect(await isCommonPassphrase("qwertyuiopasdfgh")).toBe(true);
  expect(await isCommonPassphrase("password"), "entries under 15 code points are not on the list").toBe(false);
  expect(await isCommonPassphrase("123456")).toBe(false);
  expect(await isCommonPassphrase(FOUR_WORDS)).toBe(false);
  expect(await isCommonPassphrase(BASE_14 + "r")).toBe(false);
});

test("a random four-word passphrase is accepted", async () => {
  const verdict = await assessPassphrase(FOUR_WORDS);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
  expect(verdict.reason).toBeUndefined();
});

test("a lone surrogate is refused", async () => {
  const verdict = await assessPassphrase(BASE_14 + "\uD800");
  expect(verdict.ok).toBe(false);
  expect(verdict.reason).toBe("lone_surrogate");
  // Even a long passphrase with a lone surrogate is refused.
  const long = await assessPassphrase(BASE_13.repeat(9) + "\uDFFF");
  expect(long.ok).toBe(false);
  expect(long.reason).toBe("lone_surrogate");
});

// PR 4a-3 item 6: the policy's own buffers are wiped — the passphrase's UTF-8
// bytes handed to digest, and the full digest — on success and on a throw.
test("the policy's digest buffers are wiped: the passphrase bytes and the full digest", async () => {
  const captured: { buffer: ArrayBufferLike; atCapture: Uint8Array }[] = [];
  let failNext = false;
  const restoreDigest = hookSubtle("digest", {
    before: (args) => {
      const data = args[1];
      // The policy hands digest a Uint8Array view over its own exact-size buffer
      // (TextEncoder output); record that buffer.
      const isBuffer = data instanceof ArrayBuffer || ArrayBuffer.isView(data);
      const buffer = data instanceof ArrayBuffer ? data : isBuffer ? (data as ArrayBufferView).buffer : null;
      if (buffer !== null) captured.push({ buffer, atCapture: new Uint8Array(buffer).slice() });
      if (failNext && isBuffer) {
        failNext = false;
        throw new TypeError("the digest failed");
      }
    },
  });
  try {
    const verdict = await assessPassphrase(FOUR_WORDS);
    expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
    expect(captured.length >= 1, "the digest input was captured").toBe(true);
    for (const entry of captured) {
      expect(entry.atCapture.some((byte) => byte !== 0), "the buffer held the passphrase bytes").toBe(true);
      expect(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        "the passphrase byte copy reads all zero after the call",
      ).toBe(true);
    }

    // The throw path: the bytes are wiped all the same.
    captured.length = 0;
    failNext = true;
    await expect(isCommonPassphrase("some other passphrase here")).rejects.toThrow(/the digest failed/);
    expect(captured.length >= 1, "the failed call's buffer was captured").toBe(true);
    for (const entry of captured) {
      expect(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        "the passphrase byte copy reads all zero after the digest threw",
      ).toBe(true);
    }
  } finally {
    restoreDigest();
  }
});
