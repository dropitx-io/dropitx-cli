import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unlockAccountKey } from "../src/account-key.js";
import { DEFAULT_MAX_PLAIN, b64urlDecode, b64urlEncode, recoverAccount, unwrapItemKey, wipe } from "../src/crypto/index.js";
import { run } from "../src/program.js";
import { NoTerminalError } from "../src/prompt.js";
import { keyOfUrl, PASSPHRASE, spellings, startFakeApi, type FakeApi } from "./fake-api.js";
import { fakeIO, type FakeIO, useIsolatedHome } from "./helpers.js";
import { web } from "./interop/web.js";

const env = useIsolatedHome();
let api: FakeApi;

const encoder = new TextEncoder();
const KEY = /^[A-Za-z0-9_-]{43}$/;
const RECOVERY = /^[0-9A-HJKMNPQRSTVWXYZ]{4}(-[0-9A-HJKMNPQRSTVWXYZ]{4}){5}$/;
const WEAK = "passwordpassword";

beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_FRONTEND_URL = "https://dropitx.site";
});
afterEach(async () => {
  await api.close();
});

const file = (name: string, content: string | Buffer = "hello from a file\n"): string => {
  const path = join(env.home(), name);
  writeFileSync(path, content);
  return path;
};
const stdoutLines = (io: FakeIO) => io.stdout().split("\n");
const urlLine = (io: FakeIO) => stdoutLines(io).find((l) => l.startsWith("URL: "))?.slice(5) ?? "";
const pageLine = (io: FakeIO) => stdoutLines(io).find((l) => l.startsWith("Page without key: "))?.slice("Page without key: ".length) ?? "";
/** An IO with no terminal at all: any hidden prompt fails the way readHidden does without one. */
const noTerminal = async (opts: { stdin?: string } = {}): Promise<FakeIO> => {
  const io = await fakeIO(opts);
  io.askHidden = async () => {
    throw new NoTerminalError("Cannot prompt for a password without a terminal; pass it as --password <value>");
  };
  return io;
};
/** An IO on an interactive terminal whose next line of input is `answer`. */
const terminal = async (answer: string, hidden: string[] = []): Promise<FakeIO> => {
  const io = await fakeIO({ stdin: `${answer}\n`, hidden });
  io.stdinIsTTY = true;
  return io;
};
const errorLines = (io: FakeIO) => io.stderr().split("\n").filter((l) => l.startsWith("Error: "));

/** Everything that must never reach an output: the passphrase and every spelling of the key bytes. */
function secrets(): string[] {
  const out = [PASSPHRASE];
  const account = api.state.account;
  if (account) {
    out.push(...spellings(account.masterKey), ...spellings(account.itemWrapKey));
    out.push(account.record.mk_wrapped_pass, account.record.mk_wrapped_recovery);
  }
  for (const item of api.state.items.values()) out.push(item.dekWrapped);
  return out.filter((s) => s.length >= 8);
}

/** No output or error holds a secret; a data key may appear on the `URL:` line only. */
function expectNoSecrets(io: FakeIO, ...dataKeys: Uint8Array[]): void {
  const everything = io.stdout() + io.stderr();
  for (const secret of secrets()) expect(everything, `output holds a secret (${secret.slice(0, 4)}…)`).not.toContain(secret);
  for (const key of dataKeys) {
    for (const spelling of spellings(key)) {
      const lines = everything.split("\n").filter((l) => l.includes(spelling));
      expect(lines, "a data key appears on a line that is not the URL line").toSatisfy((found: string[]) => found.every((l) => l.startsWith("URL: ")));
    }
  }
}

/** Uploads one file encrypted and returns its keyed link. */
async function uploadEncrypted(path: string, slug = "page-one", extra: string[] = []): Promise<{ io: FakeIO; url: string }> {
  const io = await fakeIO({ hidden: [PASSPHRASE] });
  const code = await run(["upload", path, "--encrypt", "--slug", slug, ...extra], io);
  expect(code, io.stderr()).toBe(0);
  expectNoSecrets(io, b64urlDecode(keyOfUrl(urlLine(io))));
  return { io, url: urlLine(io) };
}

describe("key init", () => {
  it("asks for the passphrase twice, stores a valid record and prints the recovery code once", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await fakeIO({ hidden: [PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], io)).toBe(0);

    expect(io.hiddenQuestions).toEqual(["Account passphrase: ", "Repeat for confirmation: "]);
    expect(api.state.seen).toEqual(["GET /api/account/key", "PUT /api/account/key"]);
    // The record the stub received: the five fields of a DXE1 account key, nothing else.
    const body = api.state.lastPut!;
    expect(Object.keys(body).sort()).toEqual(["kdf", "mk_wrapped_pass", "mk_wrapped_recovery", "salt", "v"]);
    expect(body.v).toBe(1);
    expect(body.kdf).toEqual({ id: "PBKDF2-SHA256", iterations: 600000 });
    expect(b64urlDecode(String(body.salt))).toHaveLength(16);
    expect(b64urlDecode(String(body.mk_wrapped_pass))).toHaveLength(60);
    expect(b64urlDecode(String(body.mk_wrapped_recovery))).toHaveLength(60);
    expect(JSON.stringify(body)).not.toContain(PASSPHRASE);
    // The recovery code is printed once, and it recovers the master key the passphrase unlocks.
    const recovery = (io.stdout().match(/Recovery code: ([0-9A-Z-]+)/) ?? [])[1] ?? "";
    expect(recovery).toMatch(RECOVERY);
    expect(io.stdout().split(recovery)).toHaveLength(2);
    expect(io.stdout()).toContain("shown only this once");
    const record = {
      v: 1 as const,
      kdf: body.kdf as { id: string; iterations: number },
      salt: String(body.salt),
      mk_wrapped_pass: String(body.mk_wrapped_pass),
      mk_wrapped_recovery: String(body.mk_wrapped_recovery),
      updated_at: null,
    };
    const account = await unlockAccountKey(record, PASSPHRASE);
    const recovered = await recoverAccount(recovery, b64urlDecode(record.salt), b64urlDecode(record.mk_wrapped_recovery));
    expect(b64urlEncode(recovered)).toBe(b64urlEncode(account.masterKey));
    account.wipe();
    wipe(recovered);
    expect(api.state.account?.record).toEqual({ ...record, updated_at: "2026-12-17T00:00:00Z" });
  });

  it("takes the passphrase from DROPITX_PASSPHRASE without a prompt, and the variable is gone after the read", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["key", "init"], io)).toBe(0);
    expect(io.hiddenQuestions).toHaveLength(0);
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
    expect(api.state.puts).toBe(1);
    expectNoSecrets(io);
  });

  it("takes the passphrase from --key-stdin (one line)", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["key", "init", "--key-stdin"], io)).toBe(0);
    expect(io.hiddenQuestions).toHaveLength(0);
    expect(api.state.puts).toBe(1);
    expectNoSecrets(io);
  });

  it("refuses when a key is already set up: exit 1, nothing asked, nothing sent but the read", async () => {
    const io = await fakeIO({ hidden: [PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], io)).toBe(1);
    expect(io.stderr()).toContain("Error: An account key is already set up (updated 2026-12-17T00:00:00Z). Nothing was changed.");
    expect(io.stdout()).not.toContain("Recovery code");
    expect(io.hiddenQuestions).toHaveLength(0);
    expect(api.state.seen).toEqual(["GET /api/account/key"]);
    expectNoSecrets(io);
  });

  it("refuses a weak passphrase, says why with the hint, and asks again", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await fakeIO({ hidden: [WEAK, "too short sure", PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], io)).toBe(0);
    expect(io.stderr()).toContain("Error: That passphrase is on the common-password list. Try 4 or 5 unrelated words.");
    expect(io.stderr()).toContain("Error: The passphrase is too short: use at least 15 characters. Try 4 or 5 unrelated words.");
    expect(io.hiddenQuestions).toHaveLength(4);
    expect(api.state.puts).toBe(1);
    expectNoSecrets(io);
  });

  it("refuses two different entries and asks again; after three it fails with Error", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const mismatch = await fakeIO({ hidden: [PASSPHRASE, "something else", PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], mismatch)).toBe(0);
    expect(errorLines(mismatch)).toEqual(["Error: The two entered values do not match."]);
    expect(api.state.puts).toBe(1);

    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await fakeIO({ hidden: [PASSPHRASE, "a", PASSPHRASE, "b", PASSPHRASE, "c", PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], io)).toBe(1);
    expect(errorLines(io)).toEqual([
      "Error: The two entered values do not match.",
      "Error: The two entered values do not match.",
      "Error: The two entered passphrases did not match.",
    ]);
    expect(io.hiddenQuestions).toHaveLength(6);
    expect(api.state.puts).toBe(0);
  });

  it("after three weak entries it fails with the last reason and asks no more", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await fakeIO({ hidden: [WEAK, WEAK, WEAK, PASSPHRASE] });
    expect(await run(["key", "init"], io)).toBe(1);
    // Each refused entry is told why; the last one is also how the command fails.
    expect(errorLines(io)).toEqual([
      "Error: That passphrase is on the common-password list. Try 4 or 5 unrelated words.",
      "Error: That passphrase is on the common-password list. Try 4 or 5 unrelated words.",
      "Error: That passphrase is on the common-password list. Try 4 or 5 unrelated words.",
    ]);
    expect(io.hiddenQuestions).toHaveLength(3);
    expect(api.state.puts).toBe(0);
  });

  it("fails clearly without a terminal, and never reads a passphrase from anywhere else", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await noTerminal({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["key", "init"], io)).toBe(1);
    expect(errorLines(io)).toHaveLength(1);
    expect(io.stderr()).toContain("Cannot prompt for the account passphrase without a terminal");
    expect(io.stderr()).toContain("--key-stdin");
    expect(io.stderr()).toContain("DROPITX_PASSPHRASE");
    expect(io.stderr()).not.toContain("--password");
    expect(api.state.puts).toBe(0);
    expectNoSecrets(io);
  });

  it("needs an API key and says how to set one", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    delete process.env.DROPITX_API_KEY;
    const io = await fakeIO({ hidden: [PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], io)).toBe(1);
    expect(io.stderr()).toContain("No API key configured");
    expect(api.state.seen).toHaveLength(0);
  });
});

describe("key status", () => {
  it("says the key exists and when it was updated, never key material", async () => {
    const io = await fakeIO();
    expect(await run(["key", "status"], io)).toBe(0);
    expect(io.stdout()).toContain("set up");
    expect(io.stdout()).toContain("2026-12-17T00:00:00Z");
    expect(api.state.seen).toEqual(["GET /api/account/key"]);
    expectNoSecrets(io);
    expect(io.stdout()).not.toContain(api.state.account!.record.salt);
  });

  it("says when there is no key and names key init", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const io = await fakeIO();
    expect(await run(["key", "status"], io)).toBe(0);
    expect(io.stdout()).toContain("Account key: not set up");
    expect(io.stdout()).toContain("`dropitx key init`");
  });

  it("says a personal API key is needed for a team key", async () => {
    api.setOverride((req) =>
      req.path === "/api/account/key"
        ? { status: 403, json: { detail: { code: "team_key_not_allowed", message: "Team keys cannot use the account-key or encrypted-item endpoints" } } }
        : undefined,
    );
    const io = await fakeIO();
    expect(await run(["key", "status"], io)).toBe(1);
    expect(io.stderr()).toContain("A personal API key is needed");
  });
});

describe("upload --encrypt", () => {
  it("seals the file on this machine: the container the stub received, opened with the web module, equals the file", async () => {
    const content = "# Private notes\n\nfor the holder of the link only\n";
    const path = file("notes.md", content);
    const { io, url } = await uploadEncrypted(path);

    expect(url).toMatch(/^https:\/\/dropitx\.site\/s\/page-one#key=[A-Za-z0-9_-]{43}$/);
    const lines = stdoutLines(io);
    expect(lines[lines.indexOf(`URL: ${url}`) + 1]).toBe("Page without key: https://dropitx.site/s/page-one");
    expect(io.stdout()).toContain("Encrypted Upload Successful");
    expect(io.stdout()).toMatch(/Name:\s+notes\.md/);
    expect(io.stderr()).toContain("The key is in the link after #key=. Anyone with the full link can read it.");
    expect(api.state.seen).toEqual(["GET /api/account/key", "POST /api/encrypted"]);

    // What left the machine: a DXE1 container as page.dxe, the owner wrap and nothing else.
    const sent = api.state.lastUpload!;
    expect(sent.name).toBe("page.dxe");
    expect(sent.type).toBe("application/octet-stream");
    expect(sent.bytes.subarray(0, 4).toString("latin1")).toBe("DXE1");
    expect(Object.keys(sent.fields).sort()).toEqual(["custom_slug", "dek_wrapped_owner"]);
    expect(sent.fields.custom_slug).toBe("page-one");
    expect(sent.bytes.includes(Buffer.from(content))).toBe(false);
    expect(api.stub.requests.every((r) => !r.body.includes(Buffer.from(PASSPHRASE)))).toBe(true);

    // The web app's own code opens it with the key of the link.
    const dataKey = b64urlDecode(keyOfUrl(url));
    const opened = await web.decryptItem(new Uint8Array(sent.bytes), dataKey);
    expect(opened.plaintext).toEqual(encoder.encode(content));
    expect(opened.meta).toEqual({ v: 1, name: "notes.md", mime: "text/markdown", kind: "text" });
    // The owner wrap the stub received opens the same data key with the account key.
    const ownerCopy = await unwrapItemKey(new Uint8Array(sent.bytes), b64urlDecode(sent.fields.dek_wrapped_owner), api.state.account!.itemWrapKey);
    expect(b64urlEncode(ownerCopy)).toBe(keyOfUrl(url));
    wipe(ownerCopy);
  });

  it("asks for the account passphrase once for several files, and gives each its own keyed link", async () => {
    const a = file("a.txt", "first file\n");
    const b = file("b.md", "# second\n");
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["upload", a, b, "--encrypt", "--slug", "dropped"], io)).toBe(0);
    expect(io.hiddenQuestions).toEqual(["Account passphrase: "]);
    const urls = stdoutLines(io).filter((l) => l.startsWith("URL: "));
    expect(urls).toHaveLength(2);
    expect(new Set(urls).size).toBe(2);
    expect(api.state.items.size).toBe(2);
    // A custom slug only makes sense for a single file, here as for a plain upload.
    expect([...api.state.items.keys()]).toEqual(["enc1", "enc2"]);
    expectNoSecrets(io, ...urls.map((u) => b64urlDecode(keyOfUrl(u))));
  });

  it("passes --expires, --burn, --password and --slug as the encrypted route's options", async () => {
    const path = file("a.txt");
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["upload", path, "--encrypt", "--slug", "mine", "--expires", "6h", "--burn", "--password", "s3cret"], io)).toBe(0);
    expect(api.state.lastUpload!.fields).toEqual({
      custom_slug: "mine",
      dek_wrapped_owner: expect.stringMatching(/^[A-Za-z0-9_-]{80}$/),
      expires_in: "6h",
      burn_after_reading: "true",
      password: "s3cret",
    });
    expect(io.stdout()).toMatch(/Burn:\s+Yes/);
    expect(io.stdout()).toMatch(/Password:\s+Protected/);
    expect(io.stdout()).toMatch(/Expires:\s+2027-01-16T00:00:00Z/);
  });

  it("accepts 1h, 6h, 24h, 7d, 30d or seconds for --expires, and warns that anything else means 30 days", async () => {
    const path = file("a.txt");
    for (const good of ["1h", "6h", "24h", "7d", "30d", "900"]) {
      const io = await fakeIO({ hidden: [PASSPHRASE] });
      expect(await run(["upload", path, "--encrypt", "--expires", good], io), good).toBe(0);
      expect(api.state.lastUpload!.fields.expires_in, good).toBe(good);
      expect(io.stderr(), good).not.toContain("Warning");
    }
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["upload", path, "--encrypt", "--expires", "1w"], io)).toBe(0);
    expect(io.stderr()).toContain("Warning: --expires 1w is not one of 1h, 6h, 24h, 7d, 30d or a number of seconds: the server keeps the page for 30 days.");
    expect(api.state.lastUpload!.fields.expires_in).toBeUndefined();
  });

  it("a binary file keeps its bytes and gets a type from its extension", async () => {
    const bytes = Buffer.alloc(3000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = ((i * 37 + 11) % 251) | 0x80;
    const path = file("photo.png", bytes);
    const { url } = await uploadEncrypted(path, "a-photo");
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("a-photo")!.container), b64urlDecode(keyOfUrl(url)));
    expect(opened.plaintext).toEqual(new Uint8Array(bytes));
    expect(opened.meta).toEqual({ v: 1, name: "photo.png", mime: "image/png", kind: "binary" });
  });

  it("a .md or .html file that is not valid UTF-8 is sealed as a binary file, not as a page", async () => {
    const bytes = Buffer.concat([Buffer.from("# Not a page\n"), Buffer.from([0xff, 0xfe, 0x00, 0x81])]);
    const { io, url } = await uploadEncrypted(file("broken.md", bytes), "broken-md");
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("broken-md")!.container), b64urlDecode(keyOfUrl(url)));
    expect(opened.plaintext).toEqual(new Uint8Array(bytes));
    expect(opened.meta).toEqual({ v: 1, name: "broken.md", mime: "application/octet-stream", kind: "binary" });
    expectNoSecrets(io, b64urlDecode(keyOfUrl(url)));
  });

  it("a file over 50 MiB is refused before anything is encrypted or sent", async () => {
    const path = file("huge.bin", Buffer.alloc(DEFAULT_MAX_PLAIN + 1, 0xff));
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["upload", path, "--encrypt"], io)).toBe(1);
    expect(errorLines(io)).toEqual([`Error: ${path} is over the 50 MiB limit for encrypted items.`]);
    expect(api.state.seen).toEqual(["GET /api/account/key"]);
  });

  it("with no account key yet: the key init hint, exit 1, nothing uploaded and no prompt", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const path = file("a.txt");
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["upload", path, "--encrypt"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: No account key yet. Run `dropitx key init` first."]);
    expect(io.hiddenQuestions).toHaveLength(0);
    expect(api.state.seen).toEqual(["GET /api/account/key"]);
  });

  it("a wrong passphrase gives exit 1 and the module's own message; nothing is encrypted", async () => {
    const path = file("a.txt");
    const io = await fakeIO({ hidden: ["wrong one", "wrong two", "wrong three"] });
    expect(await run(["upload", path, "--encrypt"], io)).toBe(1);
    expect(io.hiddenQuestions).toHaveLength(3);
    expect(io.stderr()).toContain("Error: The account key did not unlock with this passphrase. Try again.");
    expect(errorLines(io).at(-1)).toBe("Error: The account key did not unlock with this passphrase.");
    expect(api.state.seen).toEqual(["GET /api/account/key"]);
    expectNoSecrets(io);
  });

  it("with the passphrase in the environment a wrong one is one attempt, and no prompt", async () => {
    const path = file("a.txt");
    process.env.DROPITX_PASSPHRASE = "wrong passphrase from the environment";
    const io = await fakeIO({ hidden: ["never asked"] });
    expect(await run(["upload", path, "--encrypt"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: The account key did not unlock with this passphrase."]);
    expect(io.hiddenQuestions).toHaveLength(0);
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
    expectNoSecrets(io);
  });

  it("without a terminal or a passphrase source: the clear error, exit 1", async () => {
    const path = file("a.txt");
    const io = await noTerminal({ stdin: "not the passphrase\n" });
    expect(await run(["upload", path, "--encrypt"], io)).toBe(1);
    expect(errorLines(io)).toHaveLength(1);
    expect(io.stderr()).toContain("Cannot prompt for the account passphrase without a terminal");
    expect(api.state.seen).toEqual(["GET /api/account/key"]);
  });

  it("reads the passphrase from --key-stdin and asks nothing", async () => {
    const path = file("a.txt", "from key stdin\n");
    const io = await fakeIO({ stdin: `${PASSPHRASE}\n`, hidden: ["never asked"] });
    expect(await run(["upload", path, "--encrypt", "--key-stdin", "--slug", "stdin-one"], io)).toBe(0);
    expect(io.hiddenQuestions).toHaveLength(0);
    const dataKey = b64urlDecode(keyOfUrl(urlLine(io)));
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("stdin-one")!.container), dataKey);
    expect(new TextDecoder().decode(opened.plaintext)).toBe("from key stdin\n");
    expectNoSecrets(io, dataKey);
  });

  it("with --key-stdin stdin is the passphrase: the pipe form is refused, in upload and in the bare command", async () => {
    const piped = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["upload", "--encrypt", "--key-stdin"], piped)).toBe(1);
    expect(piped.stderr()).toContain("Error: With --key-stdin, stdin carries the passphrase: give upload file arguments instead.");
    const bare = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["--encrypt", "--key-stdin"], bare)).toBe(1);
    expect(bare.stderr()).toContain("Error: With --key-stdin, stdin carries the passphrase: give upload file arguments instead.");
    expect(api.state.seen).toEqual([]);
    expect(bare.stdout()).not.toContain(PASSPHRASE);
  });

  it("a pipe into upload --encrypt seals the piped bytes as stdin.txt (passphrase from the environment)", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO({ stdin: "piped secret\n" });
    expect(await run(["upload", "--encrypt", "--slug", "piped"], io)).toBe(0);
    const dataKey = b64urlDecode(keyOfUrl(urlLine(io)));
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("piped")!.container), dataKey);
    expect(new TextDecoder().decode(opened.plaintext)).toBe("piped secret\n");
    expect(opened.meta).toEqual({ v: 1, name: "stdin.txt", mime: "text/plain", kind: "text" });
    expect(io.stdout()).not.toContain("piped secret");
  });

  it("the bare command with --encrypt reads piped stdin too", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO({ stdin: "bare pipe\n" });
    expect(await run(["--encrypt"], io)).toBe(0);
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("enc1")!.container), b64urlDecode(keyOfUrl(urlLine(io))));
    expect(new TextDecoder().decode(opened.plaintext)).toBe("bare pipe\n");
  });

  it("text --encrypt seals the argument under the filename's type", async () => {
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["text", "--encrypt", "--filename", "note.md", "--slug", "text-one", "# Hello\nencrypted text"], io)).toBe(0);
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("text-one")!.container), b64urlDecode(keyOfUrl(urlLine(io))));
    expect(new TextDecoder().decode(opened.plaintext)).toBe("# Hello\nencrypted text");
    expect(opened.meta).toEqual({ v: 1, name: "note.md", mime: "text/markdown", kind: "text" });
    expectNoSecrets(io, b64urlDecode(keyOfUrl(urlLine(io))));
  });

  it("text --encrypt without a filename is a markdown page named Untitled document", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["text", "--encrypt", "plain words"], io)).toBe(0);
    const opened = await web.decryptItem(new Uint8Array(api.state.items.get("enc1")!.container), b64urlDecode(keyOfUrl(urlLine(io))));
    expect(opened.meta).toEqual({ v: 1, name: "Untitled document", mime: "text/markdown", kind: "text" });
  });

  it("needs an API key and says how to set one, before any prompt", async () => {
    delete process.env.DROPITX_API_KEY;
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["upload", file("a.txt"), "--encrypt"], io)).toBe(1);
    expect(errorLines(io)).toEqual([expect.stringContaining("No API key configured")]);
    expect(api.state.seen).toEqual([]);
  });

  it("reports the API's refusal of an encrypted upload", async () => {
    api.setOverride((req) => (req.path === "/api/encrypted" ? { status: 400, json: { detail: { code: "bad_container", message: "the file must be a DXE1 container" } } } : undefined));
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["upload", file("a.txt"), "--encrypt"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: API error (400): the file must be a DXE1 container"]);
  });

  it("there is no option for the passphrase, and an extra word is a missing file", async () => {
    const path = file("a.txt");
    const io = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["upload", path, "--encrypt", "--passphrase", PASSPHRASE], io)).not.toBe(0);
    expect(io.stderr()).toContain("unknown option");
    expect(io.stdout() + io.stderr()).not.toContain(PASSPHRASE);
    const io2 = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["upload", path, "--encrypt", "--key-stdin", "an-extra-word"], io2)).toBe(2);
    expect(io2.stderr()).toContain("an-extra-word");
    expect(api.state.seen).toEqual([]);
  });
});

describe("--key-stdin on a terminal", () => {
  const REFUSED = "Error: --key-stdin was given but stdin is a terminal: the passphrase would show as it is typed.";

  it("is refused in every command that reads the passphrase from stdin, before any request and any prompt", async () => {
    const commands: string[][] = [
      ["key", "init", "--key-stdin"],
      ["upload", file("a.txt"), "--encrypt", "--key-stdin"],
      ["text", "words", "--encrypt", "--key-stdin"],
      ["get", "own-one", "--unlock", "--key-stdin"],
    ];
    for (const args of commands) {
      const io = await fakeIO({ stdin: `${PASSPHRASE}\n`, hidden: ["never asked"] });
      io.stdinIsTTY = true;
      expect(await run(args, io), args.join(" ")).toBe(1);
      expect(errorLines(io), args.join(" ")).toEqual([REFUSED]);
      expect(io.stderr(), args.join(" ")).toContain("Leave --key-stdin out to be asked for the passphrase");
      expect(io.hiddenQuestions, args.join(" ")).toHaveLength(0);
      expect(io.stdout() + io.stderr(), args.join(" ")).not.toContain(PASSPHRASE);
    }
    expect(api.state.seen).toEqual([]);
    expect(api.state.puts).toBe(0);
    expect(api.state.items.size).toBe(0);
  });

  it("the bare command with a terminal behind it prints its help and reads nothing", async () => {
    const io = await fakeIO({ hidden: ["never asked"] });
    expect(await run(["--encrypt", "--key-stdin"], io)).toBe(0);
    expect(io.stdout()).toContain("Usage:");
    expect(api.state.seen).toEqual([]);
  });

  it("with a pipe behind it, the passphrase is still read from stdin and nothing is asked", async () => {
    const io = await fakeIO({ stdin: `${PASSPHRASE}\n`, hidden: ["never asked"] });
    expect(await run(["text", "words", "--encrypt", "--key-stdin", "--slug", "text-stdin"], io)).toBe(0);
    expect(io.hiddenQuestions).toHaveLength(0);
    expect(api.state.seen).toEqual(["GET /api/account/key", "POST /api/encrypted"]);
    expectNoSecrets(io, b64urlDecode(keyOfUrl(urlLine(io))));
  });
});

describe("get", () => {
  it("opens the page from the full link and writes it to stdout; the name goes to stderr", async () => {
    const content = "# Top secret\n\nbody\n";
    const { url } = await uploadEncrypted(file("s.md", content), "s-one");
    const out = await fakeIO();
    expect(await run(["get", url], out)).toBe(0);
    expect(out.stdoutBytes().equals(Buffer.from(content))).toBe(true);
    expect(out.stderr()).toBe(`Name: s.md\n`);
    expect(api.state.seen.slice(-2)).toEqual(["GET /api/shares/s-one", "GET /api/shares/s-one/content"]);
    expect(api.stub.requests.at(-1)!.headers.authorization).toBeUndefined();
    expect(api.stub.requests.at(-2)!.headers.authorization).toBeUndefined();
    expectNoSecrets(out, b64urlDecode(keyOfUrl(url)));
  });

  it("accepts the slug with #key=, the address with #key=, and --key", async () => {
    const { url } = await uploadEncrypted(file("s.md", "same page\n"), "s-two");
    const key = keyOfUrl(url);
    const plain = url.slice(0, url.indexOf("#"));
    for (const args of [["get", `s-two#key=${key}`], ["get", `${plain}#key=${key}`], ["get", plain, "--key", key], ["get", "s-two", "--key", key]]) {
      const io = await fakeIO();
      expect(await run(args, io), args.join(" ")).toBe(0);
      expect(new TextDecoder().decode(io.stdoutBytes())).toBe("same page\n");
    }
  });

  it("opens a page the web app sealed", async () => {
    const content = "sealed by the web\n";
    const sealed = await web.encryptItem(encoder.encode(content), { v: 1, name: "web.md", mime: "text/markdown", kind: "text" });
    api.addItem("web-one", sealed.container);
    const io = await fakeIO();
    expect(await run(["get", `https://dropitx.site/s/web-one#key=${b64urlEncode(sealed.dataKey)}`], io)).toBe(0);
    expect(io.stdoutBytes().equals(Buffer.from(content))).toBe(true);
    expect(io.stderr()).toBe("Name: web.md\n");
  });

  it("writes to --out when asked", async () => {
    const { url } = await uploadEncrypted(file("s.md", "to a file\n"), "s-three");
    const missing = await fakeIO();
    expect(await run(["get", url, "--out", join(env.home(), "missing", "page.md")], missing)).toBe(1); // the folder does not exist
    expect(errorLines(missing)).toHaveLength(1);
    const io = await fakeIO();
    expect(await run(["get", url, "--out", join(env.home(), "page.md")], io)).toBe(0);
    expect(readFileSync(join(env.home(), "page.md")).toString()).toBe("to a file\n");
    expect(io.stdout()).toContain(`Saved to: ${join(env.home(), "page.md")}`);
  });

  it("a binary item is written to a file named from the cleaned name, and an existing file is never overwritten", async () => {
    const bytes = Buffer.alloc(700, 0xab);
    const { url } = await uploadEncrypted(file("blob.bin", bytes), "blob-one");
    // Download into another folder: the source file has the same name, and the CLI must never overwrite a file.
    const downloads = join(env.home(), "downloads");
    mkdirSync(downloads);
    const cwd = process.cwd();
    process.chdir(downloads);
    try {
      const io = await fakeIO();
      expect(await run(["get", url], io)).toBe(0);
      expect(io.stdoutBytes().length, "nothing but the Saved line on stdout").toBe(io.stdout().length);
      expect(io.stdout()).toContain("Saved to: blob.bin");
      expect(readFileSync(join(downloads, "blob.bin")).equals(bytes)).toBe(true);
      const again = await fakeIO();
      expect(await run(["get", url], again)).toBe(1);
      expect(again.stderr()).toContain("Error: blob.bin already exists: pass --out <file> to choose another name.");
    } finally {
      process.chdir(cwd);
    }
  });

  it("a name with separators, parent folders or control characters yields a safe file name", async () => {
    const bytes = Buffer.alloc(300, 0xcd);
    const sealed = await web.encryptItem(new Uint8Array(bytes), {
      v: 1,
      name: "../../etc\u202E/passwd\u0000\nname.. .bin",
      mime: "application/octet-stream",
      kind: "binary",
    });
    api.addItem("evil-one", sealed.container);
    const cwd = process.cwd();
    process.chdir(env.home());
    try {
      const io = await fakeIO();
      expect(await run(["get", `evil-one#key=${b64urlEncode(sealed.dataKey)}`], io)).toBe(0);
      // Separators gone, every ".." gone, trailing dots and spaces gone.
      expect(io.stdout()).toContain("Saved to: etcpasswdname .bin");
      expect(existsSync(join(env.home(), "etcpasswdname .bin"))).toBe(true);
      expect(readFileSync(join(env.home(), "etcpasswdname .bin")).equals(bytes)).toBe(true);
      expect(existsSync(join(env.home(), "etc"))).toBe(false);
    } finally {
      process.chdir(cwd);
    }
  });

  it("a file whose name starts with a dot is saved under the slug: no hidden file appears in the working directory", async () => {
    const bytes = Buffer.alloc(64, 0x5a);
    const sealed = await web.encryptItem(new Uint8Array(bytes), { v: 1, name: ".zshenv", mime: "application/octet-stream", kind: "binary" });
    api.addItem("dot-one", sealed.container);
    const cwd = process.cwd();
    process.chdir(env.home());
    try {
      const io = await fakeIO();
      expect(await run(["get", `dot-one#key=${b64urlEncode(sealed.dataKey)}`], io)).toBe(0);
      expect(io.stdout()).toContain("Saved to: dot-one");
      expect(existsSync(join(env.home(), ".zshenv"))).toBe(false);
      expect(readFileSync(join(env.home(), "dot-one")).equals(bytes)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  it("a title line is cleaned the same way: no control or format character in it", async () => {
    const sealed = await web.encryptItem(encoder.encode("body\n"), {
      v: 1,
      name: "Title\u0000\nwith\u202E tricks \u200Band   runs\t\n",
      mime: "text/plain",
      kind: "text",
    });
    api.addItem("tricks-one", sealed.container);
    const io = await fakeIO();
    expect(await run(["get", `tricks-one#key=${b64urlEncode(sealed.dataKey)}`], io)).toBe(0);
    expect(io.stderr()).toBe("Name: Titlewith tricks and runs\n");
    const empty = await web.encryptItem(encoder.encode("body\n"), { v: 1, name: "\u0000\u202E", mime: "text/plain", kind: "text" });
    api.addItem("empty-name", empty.container);
    const fallback = await fakeIO();
    expect(await run(["get", `empty-name#key=${b64urlEncode(empty.dataKey)}`], fallback)).toBe(0);
    expect(fallback.stderr()).toBe("Name: Encrypted page\n");
  });

  it("--unlock opens the owner's copy with the passphrase (environment, --key-stdin, prompt)", async () => {
    await uploadEncrypted(file("s.md", "owner copy\n"), "own-one");
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const fromEnv = await fakeIO();
    expect(await run(["get", "own-one", "--unlock"], fromEnv)).toBe(0);
    expect(new TextDecoder().decode(fromEnv.stdoutBytes())).toBe("owner copy\n");
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();

    const fromStdin = await fakeIO({ stdin: `${PASSPHRASE}\n` });
    expect(await run(["get", "own-one", "--unlock", "--key-stdin"], fromStdin)).toBe(0);
    expect(new TextDecoder().decode(fromStdin.stdoutBytes())).toBe("owner copy\n");

    const fromPrompt = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["get", "own-one", "--unlock"], fromPrompt)).toBe(0);
    expect(fromPrompt.hiddenQuestions).toEqual(["Account passphrase: "]);
    expect(new TextDecoder().decode(fromPrompt.stdoutBytes())).toBe("owner copy\n");
    for (const io of [fromEnv, fromStdin, fromPrompt]) expectNoSecrets(io);
  });

  it("--unlock asks again after a wrong passphrase, up to three times", async () => {
    await uploadEncrypted(file("s.md", "third try\n"), "own-two");
    const io = await fakeIO({ hidden: ["wrong one", "wrong two", PASSPHRASE] });
    expect(await run(["get", "own-two", "--unlock"], io)).toBe(0);
    expect(new TextDecoder().decode(io.stdoutBytes())).toBe("third try\n");
    expect(io.stderr().match(/Try again\./g)).toHaveLength(2);

    const out = await fakeIO({ hidden: ["a", "b", "c", "never asked"] });
    expect(await run(["get", "own-two", "--unlock"], out)).toBe(1);
    expect(errorLines(out)).toEqual([
      "Error: The account key did not unlock with this passphrase. Try again.",
      "Error: The account key did not unlock with this passphrase. Try again.",
      "Error: The account key did not unlock with this passphrase.",
    ]);
    expect(out.hiddenQuestions).toHaveLength(3);
    expectNoSecrets(out);
  });

  it("--unlock on a page of another account says so and names the link", async () => {
    const sealed = await web.encryptItem(encoder.encode("someone else's page\n"), { v: 1, name: "x.md", mime: "text/markdown", kind: "text" });
    api.addItem("other-one", sealed.container);
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["get", "other-one", "--unlock"], io)).toBe(1);
    expect(errorLines(io)).toEqual([
      "Error: The owner's copy of this page's key did not open with your account key: the page may belong to another account. Use the full link (with #key=) instead.",
    ]);
  });

  it("with no key at all: says how to give one, and reads no content", async () => {
    await uploadEncrypted(file("s.md", "x\n"), "nokey-one");
    const seen = api.state.seen.length;
    const io = await fakeIO();
    expect(await run(["get", "nokey-one"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: This page is encrypted: give the full link with its #key=..., pass --key <base64url>, or use --unlock for your own page."]);
    expect(api.state.seen.slice(seen)).toEqual(["GET /api/shares/nokey-one"]);
  });

  it("a wrong key, or changed bytes, is the spec's fixed message", async () => {
    const { url } = await uploadEncrypted(file("s.md", "x\n"), "wrongkey-one");
    const key = keyOfUrl(url);
    // Another well-formed key: one character changed in the middle. (The last character
    // of a base64url key carries padding bits, where not every character is canonical.)
    const otherKey = `${key.slice(0, 20)}${key[20] === "A" ? "B" : "A"}${key.slice(21)}`;
    const io = await fakeIO();
    expect(await run(["get", url.replace(key, otherKey)], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: Decryption failed: wrong key or changed bytes."]);
    // A key spelled in a way the encoder never emits is not a key at all: refused before any request.
    const odd = url.replace(key, `${key.slice(0, -1)}B`);
    if (!"AQgw".includes(key.slice(-1))) {
      const before = api.state.seen.length;
      const malformed = await fakeIO();
      expect(await run(["get", odd], malformed)).toBe(1);
      expect(errorLines(malformed)).toEqual(["Error: The #key= in this link is not a valid data key."]);
      expect(api.state.seen.length).toBe(before);
    }

    api.state.items.get("wrongkey-one")!.container[40] ^= 0x01;
    const changed = await fakeIO();
    expect(await run(["get", url], changed)).toBe(1);
    expect(errorLines(changed)).toEqual(["Error: Decryption failed: wrong key or changed bytes."]);
  });

  it("an invalid --key or #key= is refused before any request", async () => {
    const seen = api.state.seen.length;
    for (const args of [["get", "abc", "--key", "not-a-key!"], ["get", "abc", "--key", "AAAA"], ["get", "abc#key=too-short"], ["get", "https://dropitx.site/s/abc#key=***"]]) {
      const io = await fakeIO();
      expect(await run(args, io), args.join(" ")).toBe(1);
      expect(errorLines(io)).toHaveLength(1);
    }
    expect(api.state.seen.length).toBe(seen);
  });

  it("refuses targets that are not a slug or a page link", async () => {
    for (const target of ["", "not a url!", "https://example.com/nope", "abc/def", "a".repeat(101)]) {
      const io = await fakeIO();
      expect(await run(["get", target], io), JSON.stringify(target)).toBe(1);
      expect(io.stderr()).toContain("Error: That is not a DropItX page");
    }
    expect(api.state.seen).toEqual([]);
  });

  it("a page that is not encrypted: the message with the address, exit 1, and no content read", async () => {
    const seen = api.state.seen.length;
    api.setOverride((req) => (req.path === "/api/shares/plain-one" ? { status: 200, json: { slug: "plain-one", encrypted: false, enc_version: null, has_password: false } } : undefined));
    const io = await fakeIO();
    expect(await run(["get", "plain-one#key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: This page is not encrypted. Open https://dropitx.site/s/plain-one"]);
    expect(api.state.seen.slice(seen)).toEqual(["GET /api/shares/plain-one"]);
  });

  it("a 404 is the not-found-or-private message", async () => {
    const io = await fakeIO();
    expect(await run(["get", "missing-one#key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: Not found, or a private page: private encrypted pages cannot be read with an API key yet; open it in the web app."]);
  });

  it("a page that is gone (410) says so", async () => {
    const { url } = await uploadEncrypted(file("s.md", "x\n"), "gone-one", ["--burn"]);
    expect(await run(["get", url, "--yes"], await fakeIO())).toBe(0);
    const io = await fakeIO();
    expect(await run(["get", url, "--yes"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: This page is no longer available: it was read once, burned or has expired."]);
  });

  it("a password-protected page is refused before its content is read", async () => {
    const { url } = await uploadEncrypted(file("s.md", "x\n"), "pw-one", ["--password", "s3cret"]);
    const io = await fakeIO();
    expect(await run(["get", url], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: This page needs its share password, which only the web app can ask for: open it in a browser."]);
    expect(api.state.seen.at(-1)).toBe("GET /api/shares/pw-one");
  });

  describe("a page that deletes itself once read", () => {
    it("asks [y/N] on a terminal: n leaves it, y reads it once", async () => {
      const { url } = await uploadEncrypted(file("s.md", "once\n"), "burn-one", ["--burn"]);
      const no = await terminal("n");
      expect(await run(["get", url], no)).toBe(1);
      expect(no.stdout()).toBe("");
      // The question and the refusal are on stderr (stdout holds pages only); the question
      // has no newline of its own, because on a terminal the typed Enter supplies it.
      expect(no.stderr()).toBe(
        "This page burns after reading: reading it now uses it up. Continue? [y/N] " +
          "Error: This page deletes itself once read (burn after reading or one download), so reading it now uses it up. Pass --yes to read it anyway.\n",
      );
      expect(api.state.items.get("burn-one")!.burned).toBe(false);
      expect(api.state.seen.at(-1)).toBe("GET /api/shares/burn-one");

      const yes = await terminal("y");
      expect(await run(["get", url], yes)).toBe(0);
      expect(yes.stdoutBytes().equals(Buffer.from("once\n"))).toBe(true);
      expect(api.state.items.get("burn-one")!.burned).toBe(true);
      expect(yes.stderr()).toBe("This page burns after reading: reading it now uses it up. Continue? [y/N] Name: s.md\n");
      expect(yes.stdout()).not.toContain("Continue?");
    });

    it("without --yes and without a terminal it is refused with the --yes hint, and nothing is read", async () => {
      const { url } = await uploadEncrypted(file("s.md", "once\n"), "burn-two", ["--burn"]);
      const io = await fakeIO({ stdin: "y\n" });
      expect(await run(["get", url], io)).toBe(1);
      expect(errorLines(io)).toEqual(["Error: Reading this page uses it up and there is no terminal to ask: pass --yes to continue."]);
      expect(api.state.items.get("burn-two")!.burned).toBe(false);
      expect(api.state.seen.at(-1)).toBe("GET /api/shares/burn-two");
    });

    it("--yes reads it without asking", async () => {
      const { url } = await uploadEncrypted(file("s.md", "once\n"), "burn-three", ["--burn"]);
      const io = await fakeIO();
      expect(await run(["get", url, "--yes"], io)).toBe(0);
      expect(new TextDecoder().decode(io.stdoutBytes())).toBe("once\n");
      expect(api.state.items.get("burn-three")!.burned).toBe(true);
    });

    it("a page already burned is reported gone without a question", async () => {
      const { url } = await uploadEncrypted(file("s.md", "once\n"), "burned-one", ["--burn"]);
      expect(await run(["get", url, "--yes"], await fakeIO())).toBe(0);
      const io = await terminal("n");
      expect(await run(["get", url], io)).toBe(1);
      expect(io.stderr().trim()).toBe("Error: This page is no longer available: it was read once, burned or has expired.");
      expect(api.state.seen.at(-1)).toBe("GET /api/shares/burned-one");
    });

    it("a one-download page asks too", async () => {
      const sealed = await web.encryptItem(encoder.encode("once only\n"), { v: 1, name: "o.txt", mime: "text/plain", kind: "text" });
      api.addItem("once-one", sealed.container, { oneTime: true });
      const io = await terminal("n");
      expect(await run(["get", `once-one#key=${b64urlEncode(sealed.dataKey)}`], io)).toBe(1);
      expect(io.stderr()).toContain("This page allows one download: reading it now uses it up. Continue? [y/N] ");
    });

    it("metadata that says burn after reading in any other way than false, 0 or null asks too, and nothing is read on n", async () => {
      const { url } = await uploadEncrypted(file("s.md", "once\n"), "truthy-one");
      for (const said of [1, "true", "false"]) {
        api.setOverride((req) =>
          req.path === "/api/shares/truthy-one"
            ? { status: 200, json: { slug: "truthy-one", encrypted: true, enc_version: 1, has_password: false, burn_after_reading: said } }
            : undefined,
        );
        const no = await terminal("n");
        expect(await run(["get", url], no), String(said)).toBe(1);
        expect(no.stderr(), String(said)).toContain("This page burns after reading: reading it now uses it up. Continue? [y/N] ");
      }
      expect(api.state.seen.filter((request) => request.endsWith("/content"))).toHaveLength(0);
    });
  });

  it("needs no API key: the share routes are public and get no Authorization header", async () => {
    const { url } = await uploadEncrypted(file("s.md", "public\n"), "public-one");
    delete process.env.DROPITX_API_KEY;
    const io = await fakeIO();
    expect(await run(["get", url], io)).toBe(0);
    expect(api.state.publicAuth).toBe(0);
  });

  it("refuses a page of a newer encryption version instead of guessing", async () => {
    const seen = api.state.seen.length;
    api.setOverride((req) => (req.path === "/api/shares/future-one" ? { status: 200, json: { slug: "future-one", encrypted: true, enc_version: 2, has_password: false } } : undefined));
    const io = await fakeIO();
    expect(await run(["get", "future-one#key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: This page uses encryption version 2, which this version of the CLI cannot open: update dropitx."]);
    expect(api.state.seen.slice(seen)).toEqual(["GET /api/shares/future-one"]);
  });

  it("a 2xx answer that is not JSON is refused by a fixed sentence that quotes none of it", async () => {
    const { url } = await uploadEncrypted(file("s.md", "x\n"), "notjson-one");
    api.setOverride((req) => (req.path === "/api/shares/notjson-one" ? { status: 200, text: "v1 is not JSON, and none of this text may be shown" } : undefined));
    const io = await fakeIO();
    expect(await run(["get", url], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: The server sent an answer that is not a JSON object."]);
    expect(io.stdout()).toBe("");
  });

  it("a container the server sends that is not valid base64 is refused", async () => {
    const { url } = await uploadEncrypted(file("s.md", "x\n"), "bad-one");
    const item = api.state.items.get("bad-one")!;
    api.setOverride((req) =>
      req.path === "/api/shares/bad-one/content"
        ? { status: 200, json: { slug: "bad-one", content: "not base64 at all", encoding: "base64", encrypted: true, enc_version: 1, dek_wrapped_owner: item.dekWrapped } }
        : undefined,
    );
    const io = await fakeIO();
    expect(await run(["get", url], io)).toBe(1);
    expect(errorLines(io)).toEqual(["Error: The server sent a page that is not a valid encrypted page."]);
  });
});

describe("plain behaviour is untouched", () => {
  it("a plain upload never touches the account key or the encrypted route", async () => {
    const io = await fakeIO();
    await run(["upload", file("a.txt")], io);
    expect(api.state.seen).toEqual(["POST /api/cli/upload"]);
    expect(api.state.items.size).toBe(0);
  });

  it("a plain pipe upload is unchanged", async () => {
    const io = await fakeIO({ stdin: "hello" });
    await run([], io);
    expect(api.state.seen).toEqual(["POST /api/cli/upload/text"]);
  });

  it("without --encrypt the passphrase is never asked for", async () => {
    const io = await fakeIO({ hidden: [] });
    await run(["upload", file("a.txt")], io);
    await run(["text", "hello"], io);
    expect(io.hiddenQuestions).toEqual([]);
  });

  it("--help lists the new commands and options", async () => {
    const io = await fakeIO();
    expect(await run(["--help"], io)).toBe(0);
    for (const cmd of ["upload", "text", "config", "key", "get", "qr", "mcp", "skill", "comments"]) {
      expect(io.stdout()).toMatch(new RegExp(`\\n\\s+${cmd}\\b`));
    }
    expect(io.stdout()).toContain("--encrypt");
    expect(io.stdout()).toContain("--key-stdin");
  });
});

describe("no secret ever reaches an output", () => {
  it("through init, upload, get and every failure path", async () => {
    await api.close();
    api = await startFakeApi({ account: false });
    process.env.DROPITX_API_URL = api.stub.url;
    const path = file("s.md", "the page body\n");
    const outputs: [string, FakeIO][] = [];

    const init = await fakeIO({ hidden: [WEAK, PASSPHRASE, PASSPHRASE] });
    expect(await run(["key", "init"], init)).toBe(0);
    // The record now on the stub was made in this run: its key bytes must not show up anywhere either.
    const account = api.state.account!;
    const made = await unlockAccountKey(account.record, PASSPHRASE);
    const extra = [...spellings(made.masterKey), ...spellings(made.itemWrapKey)];
    made.wipe();
    outputs.push(["key init", init]);

    const up = await fakeIO({ hidden: ["a wrong try", PASSPHRASE] });
    expect(await run(["upload", path, "--encrypt", "--slug", "leak-one"], up)).toBe(0);
    outputs.push(["upload --encrypt", up]);
    const url = urlLine(up);
    const dataKey = b64urlDecode(keyOfUrl(url));

    const got = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["get", "leak-one", "--unlock"], got)).toBe(0);
    outputs.push(["get --unlock", got]);

    const wrong = await fakeIO({ hidden: ["x", "y", "z"] });
    expect(await run(["get", "leak-one", "--unlock"], wrong)).toBe(1);
    outputs.push(["get --unlock, three wrong", wrong]);

    const noKey = await fakeIO();
    expect(await run(["get", "leak-one"], noKey)).toBe(1);
    outputs.push(["get without a key", noKey]);

    for (const [name, io] of outputs) {
      const everything = io.stdout() + io.stderr();
      for (const secret of [...secrets(), ...extra]) {
        expect(everything.includes(secret), `${name}: the output holds a secret (${secret.slice(0, 4)}…)`).toBe(false);
      }
      for (const spelling of spellings(dataKey)) {
        const where = everything.split("\n").filter((l) => l.includes(spelling));
        expect(where, `${name}: a data key outside the URL line`).toSatisfy((found: string[]) => found.every((l) => l.startsWith("URL: ")));
      }
    }
  });
});
