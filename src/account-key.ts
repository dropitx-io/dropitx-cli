/**
 * The account key: where the passphrase comes from, how the stored record is
 * unlocked, and how items are sealed and opened with it.
 *
 * The passphrase is never a command-line argument (shell history, process
 * lists). By source, the first one that applies: --key-stdin (one line of
 * stdin), else the DROPITX_PASSPHRASE environment variable (read once, then
 * deleted from the environment), else a hidden prompt. Key bytes live in memory
 * only. The CLI wipes an unlocked key in a finally block when it is done with it;
 * the MCP server keeps it until the process exits.
 * Errors here never carry a passphrase or key material.
 */
import {
  b64urlDecode,
  b64urlEncode,
  CryptoError,
  type CryptoErrorCode,
  PBKDF2_ITERATIONS,
  createAccount,
  decryptItem,
  deriveItemWrapKey,
  encryptItem,
  type ItemMeta,
  unwrapItemKey,
  unlockAccount,
  wipe,
  wrapItemKey,
} from "./crypto/index.js";
import { getAccountKey, NO_ACCOUNT_KEY_MESSAGE, type AccountKeyRecord, putAccountKey } from "./e2ee-client.js";
import {
  PASSPHRASE_MAX_CODE_POINTS,
  PASSPHRASE_MIN_CODE_POINTS,
  PASSPHRASE_UNCHECKED_HINT,
  type PassphraseAssessment,
  assessPassphrase,
} from "./passphrase-policy.js";
import { NoTerminalError } from "./prompt.js";
import type { CliIO } from "./program.js";
import { terminalSafe } from "./terminal.js";

/** The KDF of every record this CLI writes (DXE1 has one). */
const KDF_ID = "PBKDF2-SHA256";

/** How many times the prompt may be tried before the command fails. */
export const MAX_PROMPT_ATTEMPTS = 3;

export const NO_TERMINAL_MESSAGE =
  "Cannot prompt for the account passphrase without a terminal: pass it with --key-stdin, or set DROPITX_PASSPHRASE.";

export interface KeyFlags {
  /** The passphrase is on stdin, as one line. */
  keyStdin?: boolean;
}

/** A failure the CLI reports as `Error: <message>` and exit 1. Its message never holds key material. */
export class KeyHandlingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyHandlingError";
  }
}

/** An unlocked account key. Whoever holds it decides when to call `wipe()`. */
export interface UnlockedAccount {
  readonly masterKey: Uint8Array;
  readonly itemWrapKey: Uint8Array;
  readonly salt: Uint8Array;
  /** Zeroes every key byte of this account. */
  wipe(): void;
}

/** An item sealed under a fresh data key, with the owner's copy of that key. */
export interface SealedItem {
  readonly container: Uint8Array;
  /** 60 bytes: the data key wrapped for the owner, bound to this exact container. */
  readonly dekWrapped: Uint8Array;
  readonly dataKey: Uint8Array;
}

/** The code of a CryptoError, or null for any other error. */
function cryptoCode(error: unknown): CryptoErrorCode | null {
  return error instanceof CryptoError ? error.code : null;
}

export function cryptoMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** DROPITX_PASSPHRASE, read once: it leaves the environment as it is read, so no child process inherits it. */
export function passphraseFromEnv(): string | undefined {
  const value = process.env.DROPITX_PASSPHRASE;
  delete process.env.DROPITX_PASSPHRASE;
  return value || undefined;
}

/** Whether DROPITX_PASSPHRASE is set, read or not: `passphraseFromEnv` takes it, so this is the check to make before that. */
export function passphraseInEnv(): boolean {
  return Boolean(process.env.DROPITX_PASSPHRASE);
}

/** --key-stdin: the first line of stdin, without its trailing newline. */
export async function passphraseFromStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  const line = Buffer.concat(chunks)
    .toString("utf8")
    .split("\n", 1)[0]
    .replace(/\r$/, "");
  if (!line) throw new KeyHandlingError("--key-stdin was given but stdin holds no passphrase.");
  return line;
}

async function askPassphrase(io: CliIO, question: string): Promise<string> {
  try {
    return await io.askHidden(question);
  } catch (error) {
    if (error instanceof NoTerminalError) throw new KeyHandlingError(NO_TERMINAL_MESSAGE);
    throw error;
  }
}

/** The passphrase from --key-stdin or the environment, or undefined when neither is set. */
async function givenPassphrase(io: CliIO, flags: KeyFlags): Promise<string | undefined> {
  if (flags.keyStdin) return passphraseFromStdin(io.stdin);
  return passphraseFromEnv();
}

function passphraseRefusal(verdict: PassphraseAssessment): string {
  const hint = ` ${verdict.hint}`;
  switch (verdict.reason) {
    case "too_short":
      return `The passphrase is too short: use at least ${PASSPHRASE_MIN_CODE_POINTS} characters.${hint}`;
    case "too_long":
      return `The passphrase is too long: use at most ${PASSPHRASE_MAX_CODE_POINTS} characters.${hint}`;
    case "common":
      return `That passphrase is on the common-password list.${hint}`;
    case "lone_surrogate":
      return `The passphrase holds a character that cannot be typed.${hint}`;
    default:
      return PASSPHRASE_UNCHECKED_HINT;
  }
}

/**
 * The passphrase for a new account key. From --key-stdin or the environment it is used
 * once and must pass the policy; from the prompt it is entered twice, both times equal
 * and accepted by the policy, in at most MAX_PROMPT_ATTEMPTS rounds. `say` prints why a
 * round was refused, so the user can fix it.
 */
export async function readNewPassphrase(io: CliIO, flags: KeyFlags, say: (message: string) => void): Promise<string> {
  const given = await givenPassphrase(io, flags);
  if (given !== undefined) {
    const verdict = await assessPassphrase(given);
    if (!verdict.ok) throw new KeyHandlingError(passphraseRefusal(verdict));
    return given;
  }
  for (let round = 1; ; round++) {
    const first = await askPassphrase(io, "Account passphrase: ");
    const verdict = await assessPassphrase(first);
    if (!verdict.ok) {
      const refusal = passphraseRefusal(verdict);
      if (round === MAX_PROMPT_ATTEMPTS) throw new KeyHandlingError(refusal);
      say(`Error: ${refusal}`);
      continue;
    }
    if ((await askPassphrase(io, "Repeat for confirmation: ")) === first) return first;
    if (round === MAX_PROMPT_ATTEMPTS) throw new KeyHandlingError("The two entered passphrases did not match.");
    say("Error: The two entered values do not match.");
  }
}

/** The stored record, or the `key init` hint when the account has no key yet. */
export async function fetchAccountKey(): Promise<AccountKeyRecord> {
  const record = await getAccountKey();
  if (record === null) throw new KeyHandlingError(NO_ACCOUNT_KEY_MESSAGE);
  return record;
}

/** Unlocks the record with the passphrase. A wrong passphrase rejects with the module's WRONG_PASSPHRASE error. */
export async function unlockAccountKey(record: AccountKeyRecord, passphrase: string): Promise<UnlockedAccount> {
  if (record.kdf.id !== KDF_ID) {
    throw new KeyHandlingError(`The account key uses a key derivation (${terminalSafe(record.kdf.id)}) this CLI does not support.`);
  }
  let salt: Uint8Array;
  let mkWrappedPass: Uint8Array;
  try {
    salt = b64urlDecode(record.salt);
    mkWrappedPass = b64urlDecode(record.mk_wrapped_pass);
  } catch {
    throw new KeyHandlingError("The account key record from the server cannot be read.");
  }
  let masterKey: Uint8Array;
  try {
    masterKey = await unlockAccount(passphrase, salt, mkWrappedPass, record.kdf.iterations);
  } catch (error) {
    // WRONG_PASSPHRASE is the caller's to handle (it may ask again); a record the
    // module refuses before deriving anything is a server or version problem.
    if (cryptoCode(error) === "WRONG_PASSPHRASE") throw error;
    throw new KeyHandlingError(`The account key record from the server cannot be used: ${cryptoMessage(error)}`);
  }
  try {
    const itemWrapKey = await deriveItemWrapKey(masterKey, salt);
    const saltCopy = salt.slice();
    return {
      masterKey,
      itemWrapKey,
      salt: saltCopy,
      wipe: () => {
        wipe(masterKey);
        wipe(itemWrapKey);
      },
    };
  } catch (error) {
    wipe(masterKey);
    throw error;
  }
}

/**
 * Reads the account key and unlocks it. With the passphrase from --key-stdin or the
 * environment there is one attempt; with the prompt there are MAX_PROMPT_ATTEMPTS, each
 * wrong one reported through `onRetry`, and then the command fails.
 */
export async function loadUnlockedAccount(
  io: CliIO,
  flags: KeyFlags = {},
  onRetry: (message: string) => void = () => {},
): Promise<UnlockedAccount> {
  const record = await fetchAccountKey();
  const given = await givenPassphrase(io, flags);
  if (given !== undefined) return unlockAccountKey(record, given);
  for (let attempt = 1; ; attempt++) {
    const passphrase = await askPassphrase(io, "Account passphrase: ");
    try {
      return await unlockAccountKey(record, passphrase);
    } catch (error) {
      if (cryptoCode(error) !== "WRONG_PASSPHRASE" || attempt === MAX_PROMPT_ATTEMPTS) throw error;
      onRetry(`Error: ${cryptoMessage(error)} Try again.`);
    }
  }
}

/**
 * A new account key under the passphrase, stored for an account that has none: the
 * server must answer 201 (created). The master key never leaves this call: only the
 * recovery code and the stored record are returned.
 */
export async function createAccountKey(passphrase: string): Promise<{ record: AccountKeyRecord; recoveryCode: string }> {
  let material: Awaited<ReturnType<typeof createAccount>>;
  try {
    material = await createAccount(passphrase);
  } catch (error) {
    throw new KeyHandlingError(`The account key could not be created: ${cryptoMessage(error)}`);
  }
  const record: AccountKeyRecord = {
    v: 1,
    kdf: { id: KDF_ID, iterations: PBKDF2_ITERATIONS },
    salt: b64urlEncode(material.salt),
    mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
    mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
    updated_at: null,
  };
  const recoveryCode = material.recoveryCode;
  wipe(material.masterKey);
  const outcome = await putAccountKey(record);
  if (outcome !== "created") throw new KeyHandlingError("The account already had a key: nothing was replaced.");
  return { record, recoveryCode };
}

/**
 * An account key unlocked on first use and kept in memory until `lock()`. The
 * MCP server holds one for the life of the process.
 */
export class AccountKeySession {
  /** The unlocked account while it is in memory. */
  private current: UnlockedAccount | null = null;
  /** An unlock in flight. */
  private pending: Promise<UnlockedAccount> | null = null;
  /** Moved by every lock(), so an unlock that started before one is recognised. */
  private generation = 0;

  constructor(private readonly unlockFresh: () => Promise<UnlockedAccount>) {}

  /** The unlocked account: the first call unlocks it. A failed call is not remembered. */
  get(): Promise<UnlockedAccount> {
    if (this.current) return Promise.resolve(this.current);
    if (!this.pending) {
      const generation = this.generation;
      this.pending = this.unlockFresh().then(
        (account) => {
          this.pending = null;
          if (generation !== this.generation) {
            // Locked while the key was being derived: it never becomes usable.
            account.wipe();
            throw new KeyHandlingError("The account key was locked while it was being unlocked.");
          }
          this.current = account;
          return account;
        },
        (error: unknown) => {
          this.pending = null;
          throw error;
        },
      );
    }
    return this.pending;
  }

  /** The unlocked account, when it already is in memory; null otherwise. Never unlocks, so never asks for a passphrase. */
  peek(): UnlockedAccount | null {
    return this.current;
  }

  /** Wipes the key in memory now, if any. A key still being unlocked is wiped when it arrives. The next `get()` unlocks again. */
  lock(): void {
    this.generation += 1;
    const current = this.current;
    this.current = null;
    current?.wipe();
  }
}

/** Encrypts one item under a fresh data key and wraps that key for the account. */
export async function sealItem(plaintext: Uint8Array, meta: ItemMeta, account: UnlockedAccount): Promise<SealedItem> {
  const encrypted = await encryptItem(plaintext, meta);
  try {
    const dekWrapped = await wrapItemKey(encrypted.container, encrypted.dataKey, account.itemWrapKey);
    return { container: encrypted.container, dekWrapped, dataKey: encrypted.dataKey };
  } catch (error) {
    wipe(encrypted.dataKey);
    throw error;
  }
}

/** Opens the owner's copy of an item: its wrapped data key, then the container. The data key is wiped afterwards. */
export async function openOwnerItem(
  container: Uint8Array,
  dekWrapped: Uint8Array,
  account: UnlockedAccount,
): Promise<{ meta: ItemMeta; plaintext: Uint8Array }> {
  const dataKey = await unwrapItemKey(container, dekWrapped, account.itemWrapKey);
  try {
    return await decryptItem(container, dataKey);
  } finally {
    wipe(dataKey);
  }
}
