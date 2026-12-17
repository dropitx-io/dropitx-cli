import {
  b64urlDecode,
  b64urlEncode,
  createAccount,
  deriveItemWrapKey,
  equalBytes,
  PBKDF2_ITERATIONS,
  recoverAccount,
  unlockAccount,
  wipe,
} from "../src/crypto/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AccountKeySession,
  KeyHandlingError,
  MAX_PROMPT_ATTEMPTS,
  NO_TERMINAL_MESSAGE,
  createAccountKey,
  loadUnlockedAccount,
  openOwnerItem,
  passphraseFromEnv,
  passphraseFromStdin,
  passphraseInEnv,
  readNewPassphrase,
  sealItem,
  type UnlockedAccount,
  unlockAccountKey,
} from "../src/account-key.js";
import { type AccountKeyRecord, getAccountKey, NO_ACCOUNT_KEY_MESSAGE } from "../src/e2ee-client.js";
import { PASSPHRASE_HINT } from "../src/passphrase-policy.js";
import { NoTerminalError } from "../src/prompt.js";
import { fakeIO, type RecordedRequest, startStub, type Stub, type StubReply, useIsolatedHome } from "./helpers.js";
import { web } from "./interop/web.js";

useIsolatedHome();

const PASSPHRASE = "tangerine vault soda quilt";

let stub: Stub;
let record: AccountKeyRecord;
let onPut: (req: RecordedRequest) => StubReply;

beforeEach(async () => {
  const material = await createAccount(PASSPHRASE);
  record = {
    v: 1,
    kdf: { id: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS },
    salt: b64urlEncode(material.salt),
    mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
    mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
    updated_at: "2026-12-17T00:00:00Z",
  };
  wipe(material.masterKey);
  onPut = () => ({ status: 201, json: record });
  stub = await startStub((req) => {
    if (req.path !== "/api/account/key") return { status: 404, json: { detail: "Not found" } };
    return req.method === "PUT" ? onPut(req) : { status: 200, json: record };
  });
  process.env.DROPITX_API_URL = stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
});
afterEach(() => stub.close());

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** A rejected Error, with the CryptoError code when it has one. */
type Failure = Error & { code?: string };
const failure = (run: PromiseLike<unknown>): Promise<Failure> =>
  Promise.resolve(run).then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as Failure,
  );

describe("the passphrase sources", () => {
  it("DROPITX_PASSPHRASE is read once and leaves the environment as it is read", () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    expect(passphraseFromEnv()).toBe(PASSPHRASE);
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
    expect(passphraseFromEnv()).toBeUndefined();
  });

  it("an empty DROPITX_PASSPHRASE counts as unset and is removed too", () => {
    process.env.DROPITX_PASSPHRASE = "";
    expect(passphraseFromEnv()).toBeUndefined();
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
  });

  it("whether DROPITX_PASSPHRASE is set can be told without reading it, so the read that follows still finds it", () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    expect(passphraseInEnv()).toBe(true);
    expect(passphraseFromEnv()).toBe(PASSPHRASE);
    expect(passphraseInEnv()).toBe(false);
    process.env.DROPITX_PASSPHRASE = "";
    expect(passphraseInEnv()).toBe(false);
    delete process.env.DROPITX_PASSPHRASE;
  });

  it("--key-stdin reads one line and drops its trailing newline", async () => {
    expect(await passphraseFromStdin((await fakeIO({ stdin: "line one\nline two\n" })).stdin)).toBe("line one");
    expect(await passphraseFromStdin((await fakeIO({ stdin: "crlf\r\n" })).stdin)).toBe("crlf");
    expect(await passphraseFromStdin((await fakeIO({ stdin: "no newline" })).stdin)).toBe("no newline");
  });

  it("--key-stdin with nothing on stdin is an error that asks for nothing else", async () => {
    const error = await failure(passphraseFromStdin((await fakeIO({ stdin: "\n  \n" })).stdin));
    expect(error).toBeInstanceOf(KeyHandlingError);
    expect(error.message).toContain("--key-stdin");
  });

  it("first source wins: --key-stdin over the environment, the environment over the prompt", async () => {
    // A wrong passphrase in the environment and the right one on stdin: --key-stdin must win,
    // and must leave the environment as it found it.
    process.env.DROPITX_PASSPHRASE = "the wrong one";
    const stdin = await fakeIO({ stdin: `${PASSPHRASE}\n`, hidden: ["never asked"] });
    const fromStdin = await loadUnlockedAccount(stdin, { keyStdin: true });
    fromStdin.wipe();
    expect(stdin.hiddenQuestions).toHaveLength(0);
    expect(process.env.DROPITX_PASSPHRASE).toBe("the wrong one");
    // Without --key-stdin the environment is used, wrong or not, and no prompt is asked.
    const fromEnv = await fakeIO({ stdin: `${PASSPHRASE}\n`, hidden: [PASSPHRASE] });
    expect((await failure(loadUnlockedAccount(fromEnv, {}))).code).toBe("WRONG_PASSPHRASE");
    expect(fromEnv.hiddenQuestions).toHaveLength(0);
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
    // With nothing in the environment, the prompt.
    const fromPrompt = await fakeIO({ hidden: [PASSPHRASE] });
    const unlocked = await loadUnlockedAccount(fromPrompt, {});
    unlocked.wipe();
    expect(fromPrompt.hiddenQuestions).toEqual(["Account passphrase: "]);
  });

  it("without a terminal the prompt fails with the passphrase wording, not the password one", async () => {
    const io = await fakeIO();
    io.askHidden = async () => {
      throw new NoTerminalError("Cannot prompt for a password without a terminal; pass it as --password <value>");
    };
    const error = await failure(loadUnlockedAccount(io, {}));
    expect(error).toBeInstanceOf(KeyHandlingError);
    expect(error.message).toBe(NO_TERMINAL_MESSAGE);
    expect(error.message).toContain("--key-stdin");
    expect(error.message).toContain("DROPITX_PASSPHRASE");
    expect(error.message).not.toContain("--password");
  });

  it("an aborted prompt (Ctrl-C) is not turned into a passphrase error", async () => {
    const io = await fakeIO();
    io.askHidden = async () => {
      throw new Error("Aborted");
    };
    expect((await failure(loadUnlockedAccount(io, {}))).message).toBe("Aborted");
  });
});

describe("unlockAccountKey", () => {
  it("gives the master key, the item wrap key and the salt, with a wipe()", async () => {
    const account = await unlockAccountKey(record, PASSPHRASE);
    try {
      const salt = b64urlDecode(record.salt);
      expect(hex(account.salt)).toBe(hex(salt));
      expect(hex(await deriveItemWrapKey(account.masterKey, salt))).toBe(hex(account.itemWrapKey));
      // The master key is the one the module's own unlock gives for the same record.
      expect(hex(await unlockAccount(PASSPHRASE, salt, b64urlDecode(record.mk_wrapped_pass)))).toBe(hex(account.masterKey));
    } finally {
      account.wipe();
    }
    expect(Array.from(account.masterKey).every((b) => b === 0), "wipe() zeroes the master key").toBe(true);
    expect(Array.from(account.itemWrapKey).every((b) => b === 0), "wipe() zeroes the item wrap key").toBe(true);
  });

  it("the decomposed (NFD) spelling of the passphrase unlocks the same key", async () => {
    const composed = "café vault soda quilt";
    const decomposed = "cafe\u0301 vault soda quilt";
    const material = await createAccount(composed);
    const accented: AccountKeyRecord = { ...record, salt: b64urlEncode(material.salt), mk_wrapped_pass: b64urlEncode(material.mkWrappedPass) };
    const a = await unlockAccountKey(accented, composed);
    const b = await unlockAccountKey(accented, decomposed);
    expect(hex(a.masterKey)).toBe(hex(material.masterKey));
    expect(hex(b.masterKey)).toBe(hex(a.masterKey));
    a.wipe();
    b.wipe();
    wipe(material.masterKey);
  });

  it("a wrong passphrase rejects with the module's WRONG_PASSPHRASE message", async () => {
    const error = await failure(unlockAccountKey(record, "not the passphrase at all"));
    expect(error.name).toBe("CryptoError");
    expect(error.code, "the module's own code").toBe("WRONG_PASSPHRASE");
    expect(error.message).toBe("The account key did not unlock with this passphrase.");
  });

  it("a record with another key derivation is refused before any derivation", async () => {
    const error = await failure(unlockAccountKey({ ...record, kdf: { id: "SCRYPT", iterations: 1 } }, PASSPHRASE));
    expect(error).toBeInstanceOf(KeyHandlingError);
    expect(error.message).toContain("SCRYPT");
  });

  it("a record that is not base64url, or is weakened, is refused with a plain message", async () => {
    const bad = await failure(unlockAccountKey({ ...record, salt: "not base64url!!" }, PASSPHRASE));
    expect(bad).toBeInstanceOf(KeyHandlingError);
    expect(bad.message).toBe("The account key record from the server cannot be read.");
    const weak = await failure(unlockAccountKey({ ...record, kdf: { id: "PBKDF2-SHA256", iterations: 599_999 } }, PASSPHRASE));
    expect(weak).toBeInstanceOf(KeyHandlingError);
    expect(weak.message).toContain("cannot be used");
    expect(weak.message).toContain("Malformed or out-of-range DXE1 data.");
  });

  it("no error message carries the passphrase or a key byte", async () => {
    const errors = await Promise.all([
      failure(unlockAccountKey(record, "hunter2 wrong passphrase")),
      failure(unlockAccountKey({ ...record, kdf: { id: "SCRYPT", iterations: 1 } }, "hunter2 wrong passphrase")),
      failure(unlockAccountKey({ ...record, mk_wrapped_pass: "bad*" }, "hunter2 wrong passphrase")),
    ]);
    const keys = [record.salt, record.mk_wrapped_pass, record.mk_wrapped_recovery];
    for (const error of errors) {
      expect(error.message).not.toContain("hunter2");
      for (const key of keys) expect(error.message).not.toContain(key);
    }
  });
});

describe("loadUnlockedAccount", () => {
  it("answers the key init hint when the account has no key yet, without asking", async () => {
    await stub.close();
    stub = await startStub(() => ({ status: 404, json: { detail: { code: "account_key_missing" } } }));
    process.env.DROPITX_API_URL = stub.url;
    const io = await fakeIO({ hidden: ["never asked"] });
    const error = await failure(loadUnlockedAccount(io, {}));
    expect(error).toBeInstanceOf(KeyHandlingError);
    expect(error.message).toBe(NO_ACCOUNT_KEY_MESSAGE);
    expect(io.hiddenQuestions).toHaveLength(0);
  });

  it("with DROPITX_PASSPHRASE there is one attempt and no prompt", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO({ hidden: ["never asked"] });
    const account = await loadUnlockedAccount(io, {});
    expect(hex(account.salt)).toBe(hex(b64urlDecode(record.salt)));
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
    expect(io.hiddenQuestions).toHaveLength(0);
    account.wipe();

    process.env.DROPITX_PASSPHRASE = "wrong passphrase";
    const error = await failure(loadUnlockedAccount(io, {}));
    expect(error.code).toBe("WRONG_PASSPHRASE");
    expect(io.hiddenQuestions).toHaveLength(0);
  });

  it("at the prompt a wrong passphrase is reported and asked again", async () => {
    const said: string[] = [];
    const io = await fakeIO({ hidden: ["wrong one", PASSPHRASE] });
    const account = await loadUnlockedAccount(io, {}, (m) => said.push(m));
    expect(hex(account.itemWrapKey)).toHaveLength(64);
    expect(said).toEqual(["Error: The account key did not unlock with this passphrase. Try again."]);
    expect(io.hiddenQuestions).toEqual(["Account passphrase: ", "Account passphrase: "]);
    account.wipe();
  });

  it(`${MAX_PROMPT_ATTEMPTS} wrong passphrases at the prompt fail with Error, and no fourth is asked`, async () => {
    const said: string[] = [];
    const io = await fakeIO({ hidden: ["a first", "a second", "a third", "never asked"] });
    const error = await failure(loadUnlockedAccount(io, {}, (m) => said.push(m)));
    expect(error.message).toBe("The account key did not unlock with this passphrase.");
    expect(said).toHaveLength(MAX_PROMPT_ATTEMPTS - 1);
    expect(io.hiddenQuestions).toHaveLength(MAX_PROMPT_ATTEMPTS);
  });

  it("reads the passphrase from --key-stdin", async () => {
    const io = await fakeIO({ stdin: `${PASSPHRASE}\n`, hidden: ["never asked"] });
    const account = await loadUnlockedAccount(io, { keyStdin: true });
    expect(account.masterKey).toHaveLength(32);
    expect(io.hiddenQuestions).toHaveLength(0);
    account.wipe();
  });
});

describe("readNewPassphrase", () => {
  it("refuses a weak passphrase from the environment with the reason and the hint", async () => {
    process.env.DROPITX_PASSPHRASE = "passwordpassword";
    const common = await failure(readNewPassphrase(await fakeIO(), {}, () => {}));
    expect(common).toBeInstanceOf(KeyHandlingError);
    expect(common.message).toBe(`That passphrase is on the common-password list. ${PASSPHRASE_HINT}`);

    process.env.DROPITX_PASSPHRASE = "too short sure"; // 14 code points
    const short = await failure(readNewPassphrase(await fakeIO(), {}, () => {}));
    expect(short.message).toBe(`The passphrase is too short: use at least 15 characters. ${PASSPHRASE_HINT}`);
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
  });

  it("accepts a good passphrase from the environment and from --key-stdin", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    expect(await readNewPassphrase(await fakeIO(), {}, () => {})).toBe(PASSPHRASE);
    const io = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await readNewPassphrase(io, { keyStdin: true }, () => {})).toBe(PASSPHRASE);
  });

  it("at the prompt the reason is said, then the passphrase is asked again", async () => {
    const said: string[] = [];
    const io = await fakeIO({ hidden: ["short one", PASSPHRASE, PASSPHRASE] });
    expect(await readNewPassphrase(io, {}, (m) => said.push(m))).toBe(PASSPHRASE);
    expect(said).toEqual([`Error: The passphrase is too short: use at least 15 characters. ${PASSPHRASE_HINT}`]);
    expect(io.hiddenQuestions).toEqual(["Account passphrase: ", "Account passphrase: ", "Repeat for confirmation: "]);
  });

  it("two different entries are refused and asked again; it fails after the last round", async () => {
    const said: string[] = [];
    const io = await fakeIO({ hidden: [PASSPHRASE, "different", PASSPHRASE, PASSPHRASE] });
    expect(await readNewPassphrase(io, {}, (m) => said.push(m))).toBe(PASSPHRASE);
    expect(said).toEqual(["Error: The two entered values do not match."]);

    const saidAll: string[] = [];
    const ioAll = await fakeIO({ hidden: [PASSPHRASE, "x", PASSPHRASE, "y", PASSPHRASE, "z", PASSPHRASE, PASSPHRASE] });
    const error = await failure(readNewPassphrase(ioAll, {}, (m) => saidAll.push(m)));
    expect(error.message).toBe("The two entered passphrases did not match.");
    expect(ioAll.hiddenQuestions).toHaveLength(2 * MAX_PROMPT_ATTEMPTS);
  });

  it("refuses a weak passphrase every round, then fails with the last reason", async () => {
    const said: string[] = [];
    const io = await fakeIO({ hidden: ["passwordpassword", "qwertyuiopasdfgh", "aaaaaaaaaaaaaaa"] });
    const error = await failure(readNewPassphrase(io, {}, (m) => said.push(m)));
    expect(error).toBeInstanceOf(KeyHandlingError);
    expect(error.message).toContain("common-password list");
    expect(said).toHaveLength(MAX_PROMPT_ATTEMPTS - 1);
    expect(io.hiddenQuestions).toHaveLength(MAX_PROMPT_ATTEMPTS);
  });
});

describe("createAccountKey", () => {
  it("stores a valid record whose wraps open with the passphrase and the recovery code", async () => {
    const { record: stored, recoveryCode } = await createAccountKey(PASSPHRASE);
    expect(stored.updated_at).toBeNull();
    expect(recoveryCode).toMatch(/^[0-9A-HJKMNPQRSTVWXYZ]{4}(-[0-9A-HJKMNPQRSTVWXYZ]{4}){5}$/);

    const put = stub.requests.find((r) => r.method === "PUT");
    expect(put).toBeDefined();
    const body = JSON.parse(put!.body.toString("utf8")) as AccountKeyRecord;
    expect(Object.keys(body).sort()).toEqual(["kdf", "mk_wrapped_pass", "mk_wrapped_recovery", "salt", "v"]);
    expect(body.v).toBe(1);
    expect(body.kdf).toEqual({ id: "PBKDF2-SHA256", iterations: 600_000 });
    expect(b64urlDecode(body.salt)).toHaveLength(16);
    expect(b64urlDecode(body.mk_wrapped_pass)).toHaveLength(60);
    expect(b64urlDecode(body.mk_wrapped_recovery)).toHaveLength(60);
    expect(stored).toEqual({ ...body, updated_at: null });
    // The server never got the passphrase.
    expect(put!.body.toString("utf8")).not.toContain(PASSPHRASE);

    const account = await unlockAccountKey(stored, PASSPHRASE);
    const salt = b64urlDecode(stored.salt);
    expect(
      equalBytes(await recoverAccount(recoveryCode, salt, b64urlDecode(stored.mk_wrapped_recovery)), account.masterKey),
      "the recovery code recovers the master key the passphrase unlocks",
    ).toBe(true);
    account.wipe();
  });

  it("is an error when the server did not create (a key already existed): nothing is replaced", async () => {
    onPut = () => ({ status: 200, json: record });
    const error = await failure(createAccountKey(PASSPHRASE));
    expect(error).toBeInstanceOf(KeyHandlingError);
    expect(error.message).toContain("nothing was replaced");
  });

  it("a 409 from the server is reported as nothing replaced", async () => {
    onPut = () => ({ status: 409, json: { detail: { code: "account_key_conflict" } } });
    const error = await failure(createAccountKey(PASSPHRASE));
    expect(error.message).toContain("nothing was replaced");
    expect(error.message).toContain("account key");
  });
});

describe("sealItem / openOwnerItem", () => {
  it("seals an item the web module opens, and opens the owner's copy back", async () => {
    const account = await unlockAccountKey(record, PASSPHRASE);
    try {
      const plaintext = new TextEncoder().encode("sealed in the CLI\n");
      const sealed = await sealItem(plaintext, { v: 1, name: "note.md", mime: "text/markdown", kind: "text" } as const, account);
      expect(sealed.dekWrapped).toHaveLength(60);
      const openedByWeb = await web.decryptItem(sealed.container, sealed.dataKey);
      expect(openedByWeb.plaintext).toEqual(plaintext);
      const opened = await openOwnerItem(sealed.container, sealed.dekWrapped, account);
      expect(opened.plaintext).toEqual(plaintext);
      expect(opened.meta.name).toBe("note.md");
      wipe(sealed.dataKey);
    } finally {
      account.wipe();
    }
  });

  it("the owner's wrap opens only its own container, and a wiped account opens nothing", async () => {
    const account = await unlockAccountKey(record, PASSPHRASE);
    const meta = { v: 1, name: "a.md", mime: "text/markdown", kind: "text" } as const;
    const first = await sealItem(new TextEncoder().encode("first"), meta, account);
    const second = await sealItem(new TextEncoder().encode("second"), meta, account);
    await expect(openOwnerItem(second.container, first.dekWrapped, account)).rejects.toMatchObject({ code: "DECRYPT_FAILED" });
    wipe(first.dataKey);
    wipe(second.dataKey);
    account.wipe();
    await expect(openOwnerItem(first.container, first.dekWrapped, account)).rejects.toMatchObject({ code: "DECRYPT_FAILED" });
  });
});

describe("AccountKeySession", () => {
  it("unlocks on the first get() only, and lock() wipes the key so the next get() unlocks again", async () => {
    let unlocks = 0;
    const session = new AccountKeySession(async () => {
      unlocks += 1;
      const stored = await getAccountKey();
      if (stored === null) throw new Error("no record");
      return unlockAccountKey(stored, PASSPHRASE);
    });
    const first = await session.get();
    expect(await session.get()).toBe(first);
    expect(unlocks).toBe(1);
    const masterKey = first.masterKey;
    session.lock();
    expect(Array.from(masterKey).every((b) => b === 0), "lock() wipes the key in memory").toBe(true);
    const second = await session.get();
    expect(unlocks).toBe(2);
    expect(Array.from(second.masterKey).some((b) => b !== 0)).toBe(true);
    session.lock();
    expect(Array.from(second.masterKey).every((b) => b === 0)).toBe(true);
  });

  it("a lock during an unlock wipes that key when it arrives, and the waiting caller gets an error", async () => {
    let calls = 0;
    let release: (account: UnlockedAccount) => void = () => {};
    const session = new AccountKeySession(async () => {
      calls += 1;
      if (calls === 1) return new Promise<UnlockedAccount>((resolve) => (release = resolve));
      return unlockAccountKey(record, PASSPHRASE);
    });
    const waiting = session.get();
    session.lock();
    const late = await unlockAccountKey(record, PASSPHRASE);
    release(late);
    await expect(waiting).rejects.toThrow(/locked/);
    expect(Array.from(late.masterKey).every((b) => b === 0), "the key that arrived after the lock is wiped").toBe(true);
    // The session is locked, not broken: the next get() unlocks again.
    const again = await session.get();
    expect(calls).toBe(2);
    expect(Array.from(again.masterKey).some((b) => b !== 0)).toBe(true);
    session.lock();
  });

  it("does not remember a failed unlock", async () => {
    let fail = true;
    const session = new AccountKeySession(async () => {
      if (fail) throw new KeyHandlingError("not now");
      return unlockAccountKey(record, PASSPHRASE);
    });
    await expect(session.get()).rejects.toThrow("not now");
    fail = false;
    const account = await session.get();
    expect(account.masterKey).toHaveLength(32);
    session.lock();
  });
});
