// Spec section 9, item 6: wraps — wrong passphrase, wrong recovery code (one symbol
// changed, U in the code), a changed byte in a wrapped MK or DEK, a wrapped DEK
// presented with another container.
// Ported from the web's lib/crypto/wraps.test.mjs.
import { expect, test } from "vitest";
import {
  WRAP_CONTEXT_ACCOUNT,
  CryptoError,
  createAccount,
  deriveItemWrapKey,
  derivePassphraseKek,
  encryptItem,
  equalBytes,
  hexDecode,
  recoverAccount,
  unwrapItemKey,
  unwrapKey,
  unlockAccount,
  wrapContextItem,
  wrapItemKey,
  wrapKey,
} from "../../src/crypto/index.js";
import { b64urlDecode, hookSubtle, loadVectors, rejectsCode } from "./test-support.js";

const vectors = loadVectors();
const account = vectors.account;
const salt = hexDecode(account.accountSalt);
const mkWrappedPass = b64urlDecode(account.mkWrappedPass);
const mkWrappedRecovery = b64urlDecode(account.mkWrappedRecovery);

function flipOneByte(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  out[Math.floor(out.length / 2)] ^= 0x01;
  return out;
}

test("a wrong passphrase does not unlock", async () => {
  await rejectsCode(unlockAccount("wrong horse battery staple", salt, mkWrappedPass), "WRONG_PASSPHRASE");
});

test("a failure inside createAccount leaves the recovery secret wiped, not half-built", async () => {
  // The 4th draw is the IV inside wrapKey: failing there used to leave kekPass and the
  // recovery secret unwiped. The rng keeps references to everything createAccount drew.
  const drawn: Uint8Array[] = [];
  const rng = (n: number): Uint8Array => {
    if (drawn.length === 3) throw new CryptoError("DECRYPT_FAILED");
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    drawn.push(bytes);
    return bytes;
  };
  await rejectsCode(createAccount("correct horse battery staple 🔐x", rng), "DECRYPT_FAILED");
  expect(drawn.length).toBe(3);
  expect(
    drawn[1].every((byte) => byte === 0),
    "the recovery secret (second draw) must be zeroed on the error path",
  ).toBe(true);
});

test("a wrong recovery code does not recover; one changed symbol and U are handled", async () => {
  // The real code, still well-formed, but the last symbol different.
  const changed = account.recoveryCode.slice(0, -1) + (account.recoveryCode.endsWith("G") ? "7" : "G");
  expect(changed).not.toBe(account.recoveryCode);
  await rejectsCode(recoverAccount(changed, salt, mkWrappedRecovery), "WRONG_RECOVERY_CODE");
  // U is not in the alphabet: a malformed code is BAD_FORMAT, not a wrong code.
  await rejectsCode(recoverAccount("QG09-ZC9Q-G2TS-QEJK-T0CS-U36G", salt, mkWrappedRecovery), "BAD_FORMAT");
});

test("a changed byte in the wrapped master key fails the unlock", async () => {
  await rejectsCode(unlockAccount(account.passphrase, salt, flipOneByte(mkWrappedPass)), "WRONG_PASSPHRASE");
  // Direct unwrapKey sees the same bytes as a plain decryption failure.
  const kek = hexDecode(account.kekPass);
  await rejectsCode(unwrapKey(kek, flipOneByte(mkWrappedPass), WRAP_CONTEXT_ACCOUNT), "DECRYPT_FAILED");
});

test("a changed byte in the wrapped data key fails, and it opens only its own container", async () => {
  const vector = vectors.containers[0];
  const container = b64urlDecode(vector.containerB64url);
  const wrapped = b64urlDecode(vector.dataKeyWrapped);
  const itemWrapKey = hexDecode(vector.itemWrapKey);

  await rejectsCode(unwrapItemKey(container, flipOneByte(wrapped), itemWrapKey), "DECRYPT_FAILED");

  const other = vectors.containers[1];
  const otherContainer = b64urlDecode(other.containerB64url);
  await rejectsCode(unwrapItemKey(otherContainer, wrapped, itemWrapKey), "DECRYPT_FAILED");

  // Sanity: the honest pair still unwraps to the data key.
  const unwrapped = await unwrapItemKey(container, wrapped, itemWrapKey);
  expect(equalBytes(unwrapped, hexDecode(vector.dataKey))).toBe(true);
});

test("a wrapped data key from one item never opens a container it was not made for", async () => {
  const a = await encryptItem(new Uint8Array(10), { v: 1, name: "a.md", mime: "text/markdown", kind: "text" });
  const b = await encryptItem(new Uint8Array(10), { v: 1, name: "b.md", mime: "text/markdown", kind: "text" });
  const itemWrapKey = crypto.getRandomValues(new Uint8Array(32));
  const wrappedA = await wrapItemKey(a.container, a.dataKey, itemWrapKey);
  await rejectsCode(unwrapItemKey(b.container, wrappedA, itemWrapKey), "DECRYPT_FAILED");
});

// --- PR 4a-3 item 6: the ArrayBuffers Web Crypto is handed are wiped ---

type CapturePoint = "importKey" | "digest" | "encrypt";
interface CapturedBuffer {
  at: CapturePoint;
  buffer: ArrayBuffer;
  atCapture: Uint8Array;
}

/**
 * Captures every ArrayBuffer handed to importKey (a KEK in importAesKey, the
 * ikm in hkdf32), to digest (sha256), and to encrypt (the keyToWrap copy in
 * wrapKey — the master key). failAfterCaptures: after that many captures, the
 * next call of `failMethod` throws instead of running, to exercise the wipe on
 * the throw path.
 */
function captureCryptoInputBuffers(failMethod: "importKey" | "digest" | null = null, failAfterCaptures = 1) {
  const captured: CapturedBuffer[] = [];
  let failed = false;
  /** Records a buffer argument; true when it was one. */
  const record = (at: CapturePoint, data: unknown): boolean => {
    if (data instanceof ArrayBuffer) {
      captured.push({ at, buffer: data, atCapture: new Uint8Array(data).slice() });
      return true;
    }
    return false;
  };
  const arm = (at: CapturePoint) => {
    if (failMethod !== at || failed || captured.length < failAfterCaptures) return;
    failed = true;
    throw new TypeError(at === "importKey" ? "the import failed" : "the digest failed");
  };
  const restoreImport = hookSubtle("importKey", {
    before: (args) => {
      if (record("importKey", args[1])) arm("importKey");
    },
  });
  const restoreDigest = hookSubtle("digest", {
    before: (args) => {
      if (record("digest", args[1])) arm("digest");
    },
  });
  const restoreEncrypt = hookSubtle("encrypt", {
    before: (args) => {
      record("encrypt", args[2]);
    },
  });
  return {
    captured,
    restore() {
      restoreImport();
      restoreDigest();
      restoreEncrypt();
    },
  };
}

const expectZeroed = (entry: CapturedBuffer | undefined, at: CapturePoint, when: string): void => {
  expect(entry !== undefined && entry.at === at, `the ${at} buffer was captured`).toBe(true);
  expect(
    new Uint8Array((entry as CapturedBuffer).buffer).every((byte) => byte === 0),
    `${at}: the buffer reads all zero ${when}`,
  ).toBe(true);
};

test("the buffers Web Crypto is handed read all zero after the call resolves and after it throws", async () => {
  const masterKey = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passphrase = "a passphrase of four good words";

  // Every resolve: the KEK imports, the HKDF ikm imports, the digest inputs and
  // the master-key copy handed to encrypt are all zero afterwards.
  const hook = captureCryptoInputBuffers();
  try {
    const kek = await derivePassphraseKek(passphrase, salt);
    const wrap = await wrapKey(kek, masterKey, WRAP_CONTEXT_ACCOUNT);
    const itemKey = await deriveItemWrapKey(masterKey, salt);
    const context = await wrapContextItem(new Uint8Array(64).fill(9));
    expect(wrap.length).toBe(60);
    expect(itemKey.length).toBe(32);
    expect(context.length).toBe(14 + 32);
  } finally {
    hook.restore();
  }
  const ats = hook.captured.map((entry) => entry.at);
  expect(ats.filter((at) => at === "importKey").length >= 3, `the importKey buffers were captured: ${ats.join(",")}`).toBe(true);
  expect(ats.includes("digest"), "the sha256 digest buffer was captured").toBe(true);
  expect(ats.includes("encrypt"), "the master-key copy handed to encrypt was captured").toBe(true);
  for (const entry of hook.captured) {
    expect(entry.atCapture.some((byte) => byte !== 0), `${entry.at}: the buffer held real bytes at capture`).toBe(true);
    expect(
      new Uint8Array(entry.buffer).every((byte) => byte === 0),
      `${entry.at}: the buffer reads all zero after the call resolved`,
    ).toBe(true);
  }

  // The throw in hkdf32's import: the ikm buffer (a master key here) is still wiped.
  const hookIkm = captureCryptoInputBuffers("importKey", 1);
  try {
    await expect(deriveItemWrapKey(masterKey, salt)).rejects.toThrow(/the import failed/);
  } finally {
    hookIkm.restore();
  }
  expectZeroed(hookIkm.captured[0], "importKey", "after the import threw");

  // The throw in wrapKey's importAesKey: the KEK buffer is still wiped. The KEK
  // is derived before the hook is armed, so wrapKey's own import is the first
  // one the hook sees.
  const kekForWrap = await derivePassphraseKek(passphrase, salt);
  const hookWrap = captureCryptoInputBuffers("importKey", 1);
  try {
    await expect(wrapKey(kekForWrap, masterKey, WRAP_CONTEXT_ACCOUNT)).rejects.toThrow(/the import failed/);
  } finally {
    hookWrap.restore();
  }
  expectZeroed(hookWrap.captured[0], "importKey", "after the import threw");

  // The throw in sha256's digest: the container copy is still wiped.
  const hookSha = captureCryptoInputBuffers("digest", 1);
  try {
    await expect(wrapContextItem(new Uint8Array(64).fill(7))).rejects.toThrow(/the digest failed/);
  } finally {
    hookSha.restore();
  }
  expectZeroed(hookSha.captured[0], "digest", "after the digest threw");
});
