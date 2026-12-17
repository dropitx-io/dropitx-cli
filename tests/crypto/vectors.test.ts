// Spec section 9, item 1: assert every value of every vector in dxe1-vectors.json.
// Ported from dropitx-io/dropitx at 7b9eaef, lib/crypto/vectors.test.mjs.
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import {
  DEFAULT_CHUNK,
  DEFAULT_MAX_PLAIN,
  MAX_CHUNK,
  MAX_META_LEN,
  MIN_CHUNK,
  PBKDF2_ITERATIONS,
  containerCommitment,
  createAccount,
  decryptItem,
  deriveItemWrapKey,
  derivePassphraseKek,
  deriveRecoveryKek,
  encryptItem,
  equalBytes,
  parseKeyFragment,
  recoverAccount,
  recoveryCodeFromSecret,
  recoverySecretFromCode,
  unlockAccount,
  unwrapItemKey,
  withKeyFragment,
  wrapItemKey,
} from "../../src/crypto/index.js";
import { assertStreamConsumed, b64urlDecode, b64urlEncode, hexDecode, hexEncode, loadVectors, rejectsCode, streamRng } from "./test-support.js";

const VECTORS_FILE = new URL("../../src/crypto/dxe1-vectors.json", import.meta.url);
const vectors = loadVectors();

test("the module constants match the vectors' recorded constants", () => {
  expect(vectors.format).toBe("DXE1");
  expect(PBKDF2_ITERATIONS).toBe(vectors.constants.pbkdf2Iterations);
  expect(DEFAULT_CHUNK).toBe(vectors.constants.defaultChunkSize);
  expect(MIN_CHUNK).toBe(vectors.constants.minChunkSize);
  expect(MAX_CHUNK).toBe(vectors.constants.maxChunkSize);
  expect(MAX_META_LEN).toBe(vectors.constants.maxMetaLength);
  expect(DEFAULT_MAX_PLAIN).toBe(52428800);
});

test("account derivation: kekPass from the passphrase and its NFD spelling", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const kekPass = await derivePassphraseKek(account.passphrase, salt, account.iterations);
  expect(hexEncode(kekPass)).toBe(account.kekPass);
  const kekPassNfd = await derivePassphraseKek(account.passphraseNfd, salt, account.iterations);
  expect(hexEncode(kekPassNfd)).toBe(account.kekPass);
});

test("account derivation: kekRecovery and itemWrapKey", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const kekRec = await deriveRecoveryKek(hexDecode(account.recoverySecret), salt);
  expect(hexEncode(kekRec)).toBe(account.kekRecovery);
  const itemWrapKey = await deriveItemWrapKey(hexDecode(account.masterKey), salt);
  expect(hexEncode(itemWrapKey)).toBe(account.itemWrapKey);
});

test("the recovery code matches the secret in both directions, in sloppy typing too", () => {
  const account = vectors.account;
  const secret = hexDecode(account.recoverySecret);
  expect(recoveryCodeFromSecret(secret)).toBe(account.recoveryCode);
  expect(equalBytes(recoverySecretFromCode(account.recoveryCode), secret)).toBe(true);
  expect(equalBytes(recoverySecretFromCode(account.recoveryCode.toLowerCase().replace(/-/g, " ")), secret)).toBe(true);
});

test("createAccount replays the recorded draw order: salt, recovery, master key, ivPass, ivRec", async () => {
  const order = vectors.createAccountOrder;
  const rng = streamRng(order.rngStreamHex);
  const material = await createAccount(order.passphrase, rng);
  expect(hexEncode(material.salt)).toBe(order.accountSalt);
  expect(material.recoveryCode).toBe(order.recoveryCode);
  expect(hexEncode(material.masterKey)).toBe(order.masterKey);
  expect(b64urlEncode(material.mkWrappedPass)).toBe(order.mkWrappedPass);
  expect(b64urlEncode(material.mkWrappedRecovery)).toBe(order.mkWrappedRecovery);
  // The material carries the code, not the raw secret: derive the secret back from the
  // code and compare it with the vector's recorded secret (the second draw, bytes 16..31
  // of the stream, after the 16-byte salt).
  const stream = hexDecode(order.rngStreamHex);
  expect(equalBytes(recoverySecretFromCode(material.recoveryCode), stream.slice(16, 31))).toBe(true);
  // The stream is exactly the five draws: no more, no less.
  assertStreamConsumed(rng, order.rngStreamHex);
});

test("unlockAccount opens the master key with the passphrase (NFD too), recoverAccount with the code", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const master = hexDecode(account.masterKey);
  const unlocked = await unlockAccount(account.passphrase, salt, b64urlDecode(account.mkWrappedPass), account.iterations);
  expect(equalBytes(unlocked, master)).toBe(true);
  const unlockedNfd = await unlockAccount(account.passphraseNfd, salt, b64urlDecode(account.mkWrappedPass), account.iterations);
  expect(equalBytes(unlockedNfd, master)).toBe(true);
  const recovered = await recoverAccount(account.recoveryCode, salt, b64urlDecode(account.mkWrappedRecovery));
  expect(equalBytes(recovered, master)).toBe(true);
  const recoveredSloppy = await recoverAccount(
    account.recoveryCode.toLowerCase().replace(/-/g, " "),
    salt,
    b64urlDecode(account.mkWrappedRecovery),
  );
  expect(equalBytes(recoveredSloppy, master)).toBe(true);
});

test("unlockAccount fails closed on a KDF downgrade: below PBKDF2_ITERATIONS is BAD_FORMAT, 600000 unlocks", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const mkWrappedPass = b64urlDecode(account.mkWrappedPass);
  expect(account.iterations).toBe(PBKDF2_ITERATIONS);
  const unlocked = await unlockAccount(account.passphrase, salt, mkWrappedPass, PBKDF2_ITERATIONS);
  expect(equalBytes(unlocked, hexDecode(account.masterKey))).toBe(true);
  for (const iterations of [599999, 1]) {
    await rejectsCode(
      unlockAccount(account.passphrase, salt, mkWrappedPass, iterations),
      "BAD_FORMAT",
      `iterations=${iterations} must be rejected before any derivation`,
    );
  }
});

test("the committed vectors file matches the pinned sha256", async () => {
  const bytes = new Uint8Array(await readFile(VECTORS_FILE));
  const digest = hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  expect(digest).toBe("7933d4a421630fc361dc6c43ff365c5e4adb404add6428d56cb09cb26a5228b6");
});

test("every container vector: encrypt with the recorded stream, decrypt back, commitment and wrap", async () => {
  for (const vector of vectors.containers) {
    const dataKey = hexDecode(vector.dataKey);
    // encryptItem draws the data key first, then one iv per chunk in order.
    const rng = streamRng(vector.dataKey + vector.ivs.join(""));
    const encrypted = await encryptItem(hexDecode(vector.contentHex), vector.meta, rng, {
      chunkSize: vector.chunkSize,
    });
    expect(b64urlEncode(encrypted.container), `container bytes: ${vector.name}`).toBe(vector.containerB64url);
    expect(equalBytes(encrypted.dataKey, dataKey), `data key: ${vector.name}`).toBe(true);

    const commitment = await containerCommitment(encrypted.container);
    expect(hexEncode(commitment), `commitment: ${vector.name}`).toBe(vector.containerSha256);

    const decrypted = await decryptItem(b64urlDecode(vector.containerB64url), dataKey);
    // decryptItem returns the content alone; the meta frame is returned as meta.
    const expectedPlain = hexDecode(vector.contentHex);
    expect(decrypted.meta, `meta: ${vector.name}`).toEqual(vector.meta);
    expect(equalBytes(decrypted.plaintext, expectedPlain), `plaintext: ${vector.name}`).toBe(true);

    const wrapped = await wrapItemKey(encrypted.container, dataKey, hexDecode(vector.itemWrapKey), streamRng(vector.wrapIv));
    expect(b64urlEncode(wrapped), `wrapped data key: ${vector.name}`).toBe(vector.dataKeyWrapped);
    const unwrapped = await unwrapItemKey(encrypted.container, b64urlDecode(vector.dataKeyWrapped), hexDecode(vector.itemWrapKey));
    expect(equalBytes(unwrapped, dataKey), `unwrapped data key: ${vector.name}`).toBe(true);
  }
});

test("encryptOrder replays the recorded draw order: data key, then one iv per chunk", async () => {
  const order = vectors.encryptOrder;
  const rng = streamRng(order.rngStreamHex);
  const encrypted = await encryptItem(hexDecode(order.contentHex), order.meta, rng, { chunkSize: order.chunkSize });
  expect(b64urlEncode(encrypted.container)).toBe(order.containerB64url);
  const commitment = await containerCommitment(encrypted.container);
  expect(hexEncode(commitment)).toBe(order.containerSha256);
  assertStreamConsumed(rng, order.rngStreamHex);
});

test("the fragment vector round-trips through withKeyFragment and parseKeyFragment", () => {
  const fragment = vectors.fragment;
  const dataKey = b64urlDecode(fragment.dataKey);
  expect(dataKey.length).toBe(32);
  const url = "https://dropitx.site/s/demo";
  expect(withKeyFragment(url, dataKey)).toBe(url + fragment.fragment);
  expect(equalBytes(parseKeyFragment(fragment.fragment) ?? new Uint8Array(0), dataKey)).toBe(true);
  expect(equalBytes(parseKeyFragment(fragment.fragment.slice(1)) ?? new Uint8Array(0), dataKey)).toBe(true);
  expect(parseKeyFragment("nope")).toBeNull();
});
