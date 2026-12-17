// Shared support for the DXE1 tests, ported from dropitx-io/dropitx at 7b9eaef, lib/crypto/test-support.mjs:
// the golden vectors and a replayable random source, plus the two assertions the
// ports share (a rejection with a CryptoError code, and a throw with one).
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import {
  b64urlDecode,
  b64urlEncode,
  CryptoError,
  type CryptoErrorCode,
  hexDecode,
  hexEncode,
  type Rng,
} from "../../src/crypto/index.js";

export { b64urlDecode, b64urlEncode, hexDecode, hexEncode };

export interface VectorMeta {
  v: 1;
  name: string;
  mime: string;
  kind: "text" | "binary";
}

export interface ContainerVector {
  name: string;
  chunkSize: number;
  dataKey: string;
  ivs: string[];
  meta: VectorMeta;
  contentHex: string;
  containerB64url: string;
  containerSha256: string;
  accountSalt: string;
  masterKey: string;
  itemWrapKey: string;
  wrapIv: string;
  dataKeyWrapped: string;
}

/** The shape of dxe1-vectors.json, as the independent Python reference wrote it. */
export interface Vectors {
  format: string;
  spec: string;
  constants: {
    magic: string;
    defaultChunkSize: number;
    minChunkSize: number;
    maxChunkSize: number;
    pbkdf2Iterations: number;
    keyLength: number;
    ivLength: number;
    tagLength: number;
    saltLength: number;
    recoverySecretLength: number;
    maxMetaLength: number;
  };
  account: {
    passphrase: string;
    passphraseNfd: string;
    iterations: number;
    accountSalt: string;
    recoverySecret: string;
    recoveryCode: string;
    masterKey: string;
    kekPass: string;
    kekRecovery: string;
    ivPass: string;
    ivRecovery: string;
    mkWrappedPass: string;
    mkWrappedRecovery: string;
    itemWrapKey: string;
  };
  createAccountOrder: {
    seed: string;
    passphrase: string;
    rngStreamHex: string;
    accountSalt: string;
    recoveryCode: string;
    masterKey: string;
    mkWrappedPass: string;
    mkWrappedRecovery: string;
  };
  encryptOrder: {
    seed: string;
    chunkSize: number;
    meta: VectorMeta;
    contentHex: string;
    rngStreamHex: string;
    containerB64url: string;
    containerSha256: string;
  };
  containers: ContainerVector[];
  fragment: { dataKey: string; fragment: string };
}

/** The golden vectors, produced by the independent Python reference. */
export function loadVectors(): Vectors {
  return JSON.parse(readFileSync(new URL("../../src/crypto/dxe1-vectors.json", import.meta.url), "utf8")) as Vectors;
}

/**
 * A random source that replays a recorded hex stream in draw order, failing when exhausted.
 * Used to pin the draw order of createAccount, encryptItem and wrapItemKey.
 */
export function streamRng(hex: string): Rng {
  const bytes = hexDecode(hex);
  let position = 0;
  return (n) => {
    if (position + n > bytes.length) throw new Error(`rng stream exhausted: asked ${n} at offset ${position}`);
    const out = bytes.slice(position, position + n);
    position += n;
    return out;
  };
}

/** Assert that the stream has been consumed to its end (no extra draws happened). */
export function assertStreamConsumed(rng: Rng, hex: string): void {
  const total = hex.length / 2;
  let exhausted = true;
  try {
    rng(1);
    exhausted = false;
  } catch {
    // the stream was exhausted
  }
  expect(exhausted, `expected the rng stream (${total} bytes) to be fully consumed`).toBe(true);
}

const caught = (error: unknown): error is CryptoError => error instanceof CryptoError;

/** `run` (a promise, or a function making one) must reject with a CryptoError of `code`, and nothing else. */
export async function rejectsCode(
  run: PromiseLike<unknown> | (() => PromiseLike<unknown>),
  code: CryptoErrorCode,
  label = "",
): Promise<void> {
  const error: unknown = await (typeof run === "function" ? run() : run).then(
    () => undefined,
    (e: unknown) => e,
  );
  const actual = error as CryptoError | undefined;
  expect(caught(error), `${label}: expected a CryptoError, got ${String(error)}`).toBe(true);
  expect(actual?.code, `${label}: expected ${code}, got ${actual?.code}`).toBe(code);
}

/** `run` must throw a CryptoError of `code`, and nothing else. */
export function throwsCode(run: () => unknown, code: CryptoErrorCode, label = ""): void {
  let error: unknown;
  try {
    run();
    error = undefined;
  } catch (e) {
    error = e;
  }
  expect(caught(error), `${label}: expected a CryptoError, got ${String(error)}`).toBe(true);
  expect((error as CryptoError).code, `${label}: expected ${code}`).toBe(code);
}

/** Wraps `subtle[method]` so `watch.before` sees every call's arguments before it runs, and `watch.after` its result once it resolves. Returns the restore function. */
export function hookSubtle(
  method: "importKey" | "digest" | "encrypt" | "decrypt",
  watch: { before?: (args: unknown[]) => void; after?: (args: unknown[], result: unknown) => void },
): () => void {
  const subtle = globalThis.crypto.subtle;
  const real = subtle[method] as (...args: unknown[]) => Promise<unknown>;
  // The real methods sit on the prototype: an own property shadows them, and
  // deleting it restores them.
  const own = Object.prototype.hasOwnProperty.call(subtle, method);
  const original = Object.getOwnPropertyDescriptor(subtle, method);
  const patched = async function (this: SubtleCrypto, ...args: unknown[]): Promise<unknown> {
    watch.before?.(args);
    const result = await real.call(this, ...args);
    watch.after?.(args, result);
    return result;
  };
  Object.defineProperty(subtle, method, { value: patched, configurable: true, writable: true });
  return () => {
    if (own && original) Object.defineProperty(subtle, method, original);
    else Reflect.deleteProperty(subtle, method);
  };
}
