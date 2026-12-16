// Spec sections 2, 3 and 7 at the edges: encodings, passphrase policy, recovery mapping,
// link fragments, error hygiene.
// Ported from dropitx-io/dropitx at 7b9eaef, lib/crypto/units.test.mjs.
import { expect, test } from "vitest";
import {
  CryptoError,
  PBKDF2_ITERATIONS,
  b64urlDecode,
  b64urlEncode,
  concatBytes,
  createAccount,
  dataKeyToFragment,
  equalBytes,
  hexDecode,
  hexEncode,
  isAcceptablePassphrase,
  normalizePassphrase,
  parseKeyFragment,
  recoveryCodeFromSecret,
  recoverySecretFromCode,
  stripFragment,
  utf8Decode,
  utf8Encode,
  withKeyFragment,
  wipe,
} from "../../src/crypto/index.js";
import { loadVectors, throwsCode } from "./test-support.js";

const vectors = loadVectors();

test("base64url: no padding, strict decode", () => {
  expect(b64urlEncode(new Uint8Array(0))).toBe("");
  expect(b64urlEncode(new Uint8Array([255]))).toBe("_w");
  expect(b64urlEncode(hexDecode("00")).includes("=")).toBe(false);
  expect(equalBytes(b64urlDecode(""), new Uint8Array(0))).toBe(true);
  expect(equalBytes(b64urlDecode("_w"), new Uint8Array([255]))).toBe(true);
  expect(equalBytes(b64urlDecode("A-B_"), hexDecode("03e07f"))).toBe(true);
  for (const bad of ["AA=", "A A", "A+B", "A/B", "AA.!", "á"]) {
    throwsCode(() => b64urlDecode(bad), "BAD_FORMAT", `input ${JSON.stringify(bad)}`);
  }
  throwsCode(() => b64urlDecode("A"), "BAD_FORMAT"); // length % 4 == 1
});

test("hex: lower-case out, pairs in", () => {
  expect(hexEncode(new Uint8Array([0, 1, 254, 255]))).toBe("0001feff");
  expect(equalBytes(hexDecode("0001FEFF"), new Uint8Array([0, 1, 254, 255]))).toBe(true);
  throwsCode(() => hexDecode("abc"), "BAD_FORMAT");
  throwsCode(() => hexDecode("zz"), "BAD_FORMAT");
});

test("utf8: strict decode", () => {
  expect(utf8Decode(utf8Encode("báo 🔐"))).toBe("báo 🔐");
  expect(() => utf8Decode(new Uint8Array([0xff, 0xfe]))).toThrow(Error);
  expect(() => utf8Decode(new Uint8Array([0xc0, 0x80]))).toThrow(Error);
});

test("concat, equal, wipe", () => {
  expect(equalBytes(concatBytes(new Uint8Array([1, 2]), new Uint8Array(), new Uint8Array([3])), hexDecode("010203"))).toBe(true);
  expect(equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
  const secret = new Uint8Array([9, 8, 7]);
  wipe(secret);
  expect(equalBytes(secret, new Uint8Array(3))).toBe(true);
});

test("passphrase policy: NFC then 8..128 code points", () => {
  expect(normalizePassphrase("e\u0301clair")).toBe("éclair");
  expect(isAcceptablePassphrase("1234567")).toBe(false);
  expect(isAcceptablePassphrase("12345678")).toBe(true);
  expect(isAcceptablePassphrase("🔐".repeat(8))).toBe(true);
  expect(isAcceptablePassphrase("🔐".repeat(7))).toBe(false);
  expect(isAcceptablePassphrase("a".repeat(128))).toBe(true);
  expect(isAcceptablePassphrase("a".repeat(129))).toBe(false);
  expect(isAcceptablePassphrase("e\u0301".repeat(8))).toBe(true); // 8 code points after NFC
});

test("recovery codes: grouped alphabet output, sloppy typing, look-alike mapping, rejection", () => {
  const secret = crypto.getRandomValues(new Uint8Array(15));
  const code = recoveryCodeFromSecret(secret);
  expect(code).toMatch(/^[0-9A-HJKMNPQRSTVWXYZ]{4}(-[0-9A-HJKMNPQRSTVWXYZ]{4}){5}$/);
  expect(equalBytes(recoverySecretFromCode(code), secret)).toBe(true);
  expect(equalBytes(recoverySecretFromCode(code.toLowerCase()), secret)).toBe(true);
  expect(equalBytes(recoverySecretFromCode(code.replace(/-/g, " ")), secret)).toBe(true);

  // O -> 0 and I, L -> 1 on a code that contains those digits.
  const zeros = recoveryCodeFromSecret(new Uint8Array(15));
  const mappedZeros = zeros
    .split("")
    .map((c) => (c === "0" ? "O" : c))
    .join("");
  expect(mappedZeros.includes("O")).toBe(true);
  expect(equalBytes(recoverySecretFromCode(mappedZeros), new Uint8Array(15))).toBe(true);
  const one = new Uint8Array(15);
  one[14] = 1;
  const ones = recoveryCodeFromSecret(one);
  const mappedOnes = ones
    .split("")
    .map((c) => (c === "1" ? "L" : c))
    .join("");
  expect(mappedOnes.includes("L")).toBe(true);
  expect(equalBytes(recoverySecretFromCode(mappedOnes), one)).toBe(true);

  for (const bad of [
    "QG09", // too short
    "QG09-ZC9Q-G2TS-QEJK-T0CS-636", // 23 symbols
    "QG09-ZC9Q-G2TS-QEJK-T0CS-636GG", // 26 symbols
    "QG09-ZC9Q-G2TS-QEJK-T0CS-U36G", // U is not in the alphabet
  ]) {
    throwsCode(() => recoverySecretFromCode(bad), "BAD_FORMAT", `code ${bad}`);
  }
});

test("createAccount rejects unacceptable passphrases", async () => {
  await expect(createAccount("short")).rejects.toBeInstanceOf(CryptoError);
  await expect(createAccount("a".repeat(129))).rejects.toBeInstanceOf(CryptoError);
});

test("link fragments: append, replace, strip, parse", () => {
  const dataKey = b64urlDecode(vectors.fragment.dataKey);
  expect(dataKeyToFragment(dataKey)).toBe("key=" + vectors.fragment.dataKey);
  const url = "https://dropitx.site/s/abc";
  expect(withKeyFragment(url, dataKey)).toBe(url + "#key=" + vectors.fragment.dataKey);
  expect(withKeyFragment(url + "#old=1", dataKey)).toBe(url + "#key=" + vectors.fragment.dataKey);
  expect(stripFragment(withKeyFragment(url, dataKey))).toBe(url);
  expect(stripFragment(url)).toBe(url);
  expect(equalBytes(parseKeyFragment("#key=" + vectors.fragment.dataKey) ?? new Uint8Array(0), dataKey)).toBe(true);
  expect(equalBytes(parseKeyFragment("key=" + vectors.fragment.dataKey) ?? new Uint8Array(0), dataKey)).toBe(true);
  expect(parseKeyFragment("#other=1")).toBeNull();
  expect(parseKeyFragment("#")).toBeNull();
  expect(parseKeyFragment("#key=not!valid")).toBeNull();
  expect(parseKeyFragment("#key=" + "A".repeat(42))).toBeNull(); // decodes to 31 bytes, not 32
});

test("errors: fixed messages, no secrets, correct name", () => {
  for (const code of [
    "BAD_FORMAT",
    "UNSUPPORTED_VERSION",
    "TOO_LARGE",
    "CORRUPT",
    "DECRYPT_FAILED",
    "WRONG_PASSPHRASE",
    "WRONG_RECOVERY_CODE",
  ] as const) {
    const error = new CryptoError(code);
    expect(error.code).toBe(code);
    expect(error.name).toBe("CryptoError");
    expect(error.message.length > 0).toBe(true);
    expect(error.message.includes("secret"), code).toBe(false);
    expect(/passphrase text|key bytes/i.test(error.message), code).toBe(false);
  }
  expect(PBKDF2_ITERATIONS).toBe(vectors.constants.pbkdf2Iterations);
});
