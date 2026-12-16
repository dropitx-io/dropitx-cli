// Spec section 8, additions: rewrapAccountPassphrase and newRecoveryWrap — the
// refusals, the wipes (the recovery secret is observable through the rng), the
// draw order, and the round trips back through unlockAccount/recoverAccount.
// Ported from dropitx-io/dropitx at 7b9eaef, lib/crypto/rewrap.test.mjs.
import { expect, test } from "vitest";
import {
  CryptoError,
  createAccount,
  equalBytes,
  newRecoveryWrap,
  recoverAccount,
  recoveryCodeFromSecret,
  rewrapAccountPassphrase,
  unlockAccount,
} from "../../src/crypto/index.js";
import { rejectsCode } from "./test-support.js";

const PASSPHRASE = "correct horse battery staple 🔐x";
const NEW_PASSPHRASE = "quartz elm drift moose vault";
const SHORT_PASSPHRASE = "short one"; // 9 code points: acceptable to the module floor (8)

interface Drawn {
  n: number;
  bytes: Uint8Array;
  copy: Uint8Array;
}

/** A random source that records what it draws: the live array (wipes show) and a copy (content shows). */
function recordingRng(): { rng: (n: number) => Uint8Array; drawn: Drawn[] } {
  const drawn: Drawn[] = [];
  const rng = (n: number): Uint8Array => {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    drawn.push({ n, bytes, copy: bytes.slice() });
    return bytes;
  };
  return { rng, drawn };
}

/** A random source that records draws and fails at the given draw index. */
function failingRng(failAt: number): { rng: (n: number) => Uint8Array; drawn: Drawn[] } {
  const drawn: Drawn[] = [];
  const rng = (n: number): Uint8Array => {
    if (drawn.length === failAt) throw new CryptoError("DECRYPT_FAILED");
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    drawn.push({ n, bytes, copy: bytes.slice() });
    return bytes;
  };
  return { rng, drawn };
}

test("rewrapAccountPassphrase makes a wrap the new passphrase opens and the old one does not", async () => {
  const material = await createAccount(PASSPHRASE);
  const rewrapped = await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt);
  expect(rewrapped.length, "a wrap is 12-byte iv + 32-byte key + 16-byte tag").toBe(60);
  const opened = await unlockAccount(NEW_PASSPHRASE, material.salt, rewrapped);
  expect(equalBytes(opened, material.masterKey), "the new passphrase opens the rewrapped master key").toBe(true);
  await rejectsCode(
    unlockAccount(PASSPHRASE, material.salt, rewrapped),
    "WRONG_PASSPHRASE",
    "the old passphrase must no longer open the rewrapped record",
  );
});

test("rewrapAccountPassphrase accepts at the module floor (8 code points) and refuses below it", async () => {
  const material = await createAccount(PASSPHRASE);
  const atFloor = await rewrapAccountPassphrase(material.masterKey, SHORT_PASSPHRASE, material.salt);
  const opened = await unlockAccount(SHORT_PASSPHRASE, material.salt, atFloor);
  expect(equalBytes(opened, material.masterKey)).toBe(true);
  await rejectsCode(
    rewrapAccountPassphrase(material.masterKey, "seven x", material.salt), // 7 code points
    "BAD_FORMAT",
  );
});

test("rewrapAccountPassphrase refuses a master key that is not 32 bytes and a salt that is not 16 bytes", async () => {
  const material = await createAccount(PASSPHRASE);
  await rejectsCode(rewrapAccountPassphrase(material.masterKey.slice(0, 31), NEW_PASSPHRASE, material.salt), "BAD_FORMAT");
  await rejectsCode(rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt.slice(0, 15)), "BAD_FORMAT");
});

test("newRecoveryWrap draws the 15-byte secret before the 12-byte iv, and its code opens the wrap", async () => {
  const material = await createAccount(PASSPHRASE);
  const { rng, drawn } = recordingRng();
  const wrapped = await newRecoveryWrap(material.masterKey, material.salt, rng);
  expect(
    drawn.map((entry) => entry.n),
    "draw order: the recovery secret (15), then the wrap iv (12)",
  ).toEqual([15, 12]);
  expect(wrapped.recoveryCode, "the code is six groups of four").toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/);
  expect(wrapped.mkWrappedRecovery.length).toBe(60);
  const opened = await recoverAccount(wrapped.recoveryCode, material.salt, wrapped.mkWrappedRecovery);
  expect(equalBytes(opened, material.masterKey)).toBe(true);
  expect(
    wrapped.recoveryCode,
    "the code derives from exactly the secret the rng drew",
  ).toBe(recoveryCodeFromSecret(drawn[0].copy));
});

test("newRecoveryWrap's recovery secret is wiped on success", async () => {
  const material = await createAccount(PASSPHRASE);
  const { rng, drawn } = recordingRng();
  await newRecoveryWrap(material.masterKey, material.salt, rng);
  expect(drawn[0].bytes.every((byte) => byte === 0), "the secret bytes must be zeroed after the call").toBe(true);
});

test("newRecoveryWrap's recovery secret is wiped when the wrap fails", async () => {
  const material = await createAccount(PASSPHRASE);
  const { rng, drawn } = failingRng(1); // the second draw is the wrap iv
  await rejectsCode(newRecoveryWrap(material.masterKey, material.salt, rng), "DECRYPT_FAILED");
  expect(drawn.length).toBe(1);
  expect(drawn[0].bytes.every((byte) => byte === 0), "the secret must be zeroed on the error path").toBe(true);
});

test("newRecoveryWrap refuses a master key that is not 32 bytes and a salt that is not 16 bytes", async () => {
  const material = await createAccount(PASSPHRASE);
  await rejectsCode(newRecoveryWrap(material.masterKey.slice(0, 31), material.salt), "BAD_FORMAT");
  await rejectsCode(newRecoveryWrap(material.masterKey, material.salt.slice(0, 15)), "BAD_FORMAT");
});

test("rewrapAccountPassphrase refuses an out-of-range iterations count before any derivation", async () => {
  const material = await createAccount(PASSPHRASE);
  for (const iterations of [599999, 10000001, NaN, 1.5]) {
    await rejectsCode(
      rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt, undefined, iterations),
      "BAD_FORMAT",
      `iterations ${iterations} is refused with BAD_FORMAT`,
    );
  }
});

test("rewrapAccountPassphrase at the default and at 1,200,000 both produce a wrap unlockAccount opens at the same count", async () => {
  const material = await createAccount(PASSPHRASE);
  const atDefault = await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt);
  const openedAtDefault = await unlockAccount(NEW_PASSPHRASE, material.salt, atDefault);
  expect(equalBytes(openedAtDefault, material.masterKey), "the default count wrap opens at PBKDF2_ITERATIONS").toBe(true);
  const at1200 = await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt, undefined, 1200000);
  const openedAt1200 = await unlockAccount(NEW_PASSPHRASE, material.salt, at1200, 1200000);
  expect(equalBytes(openedAt1200, material.masterKey), "the 1,200,000 wrap opens at 1,200,000").toBe(true);
  await rejectsCode(
    unlockAccount(NEW_PASSPHRASE, material.salt, at1200),
    "WRONG_PASSPHRASE",
    "a 600,000 derivation does not open a wrap made at 1,200,000",
  );
});

test("a passphrase rewrap and a new recovery wrap both leave the old wraps working", async () => {
  // The two additions wrap the same master key under new material; the wraps a
  // caller did not replace stay valid — a change of passphrase never orphans the
  // recovery code of the record it came from.
  const material = await createAccount(PASSPHRASE);
  await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt);
  const openedWithOldRecovery = await recoverAccount(material.recoveryCode, material.salt, material.mkWrappedRecovery);
  expect(equalBytes(openedWithOldRecovery, material.masterKey)).toBe(true);
  const { rng } = recordingRng();
  const fresh = await newRecoveryWrap(material.masterKey, material.salt, rng);
  const openedWithOldPassphrase = await unlockAccount(PASSPHRASE, material.salt, material.mkWrappedPass);
  expect(equalBytes(openedWithOldPassphrase, material.masterKey)).toBe(true);
  expect(fresh.recoveryCode).not.toBe(material.recoveryCode);
});
