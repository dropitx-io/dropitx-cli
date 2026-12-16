// A wipe leaves nothing to see in a command's output: the only witness is the key array
// itself. These tests capture the arrays where they are born, by wrapping the module
// functions that hand out key bytes, and check that each reads all zero once the command
// is over. Module mocking is used for this and for nothing else in this file: every
// wrapper calls the real function and returns its real result untouched.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnlockedAccount } from "../src/account-key.js";
import { createServer } from "../src/mcp-server.js";
import { run } from "../src/program.js";
import { keyOfUrl, PASSPHRASE, startFakeApi, type FakeApi } from "./fake-api.js";
import { fakeIO, useIsolatedHome } from "./helpers.js";

/** The keys handed out during a test, by the function that handed them out, and the accounts unlocked. */
const seen = vi.hoisted(() => ({
  keys: [] as { from: "encryptItem" | "decryptItem" | "unwrapItemKey"; key: Uint8Array }[],
  accounts: [] as { account: UnlockedAccount; wipeWasCalled: () => boolean }[],
}));

vi.mock("../src/crypto/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/crypto/index.js")>();
  return {
    ...actual,
    encryptItem: async (...args: Parameters<typeof actual.encryptItem>) => {
      const sealed = await actual.encryptItem(...args);
      seen.keys.push({ from: "encryptItem", key: sealed.dataKey });
      return sealed;
    },
    decryptItem: async (...args: Parameters<typeof actual.decryptItem>) => {
      seen.keys.push({ from: "decryptItem", key: args[1] });
      return actual.decryptItem(...args);
    },
    unwrapItemKey: async (...args: Parameters<typeof actual.unwrapItemKey>) => {
      const key = await actual.unwrapItemKey(...args);
      seen.keys.push({ from: "unwrapItemKey", key });
      return key;
    },
  };
});

vi.mock("../src/account-key.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/account-key.js")>();
  return {
    ...actual,
    loadUnlockedAccount: async (...args: Parameters<typeof actual.loadUnlockedAccount>) => {
      const account = await actual.loadUnlockedAccount(...args);
      const wipe = account.wipe.bind(account);
      let called = false;
      account.wipe = () => {
        called = true;
        wipe();
      };
      seen.accounts.push({ account, wipeWasCalled: () => called });
      return account;
    },
  };
});

const env = useIsolatedHome();
let api: FakeApi;

const zero = (key: Uint8Array) => Array.from(key).every((byte) => byte === 0);

/** Every account was wiped, and reads all zero; every key handed out reads all zero. */
function expectAllWiped(command: string): void {
  expect(seen.accounts.length, `${command}: an account was unlocked`).toBeGreaterThan(0);
  for (const { account, wipeWasCalled } of seen.accounts) {
    expect(wipeWasCalled(), `${command}: wipe() was called on the account`).toBe(true);
    expect(zero(account.masterKey) && zero(account.itemWrapKey), `${command}: the account key reads all zero`).toBe(true);
  }
  expectKeysZero(command);
}

function expectKeysZero(command: string): void {
  for (const { from, key } of seen.keys) {
    expect(zero(key), `${command}: the key ${from} handed out reads all zero`).toBe(true);
  }
}

async function publishPage(slug = "page-one"): Promise<{ link: string }> {
  const path = join(env.home(), "note.md");
  writeFileSync(path, "# a page\n");
  const io = await fakeIO({ hidden: [PASSPHRASE] });
  expect(await run(["upload", path, "--encrypt", "--slug", slug], io), io.stderr()).toBe(0);
  const link = io.stdout()
    .split("\n")
    .find((line) => line.startsWith("URL: "))!
    .slice(5);
  seen.keys.length = 0;
  seen.accounts.length = 0;
  return { link };
}

beforeEach(async () => {
  seen.keys.length = 0;
  seen.accounts.length = 0;
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_FRONTEND_URL = "https://dropitx.site";
});
afterEach(async () => {
  await api.close();
});

describe("the CLI wipes every key once it is done", () => {
  it("after upload <file> --encrypt: the account key and the data key of the page", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const path = join(env.home(), "a.txt");
    writeFileSync(path, "a file\n");
    const io = await fakeIO();
    expect(await run(["upload", path, "--encrypt"], io), io.stderr()).toBe(0);
    expect(seen.keys.map((k) => k.from)).toEqual(["encryptItem"]);
    expectAllWiped("upload --encrypt");
  });

  it("after upload <file> --encrypt that the server refuses: the finally block runs on the way out", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    api.setOverride((req) => (req.path === "/api/encrypted" ? { status: 400, json: { detail: { code: "bad_container", message: "no" } } } : undefined));
    const path = join(env.home(), "a.txt");
    writeFileSync(path, "a file\n");
    const io = await fakeIO();
    expect(await run(["upload", path, "--encrypt"], io)).toBe(1);
    expect(seen.keys.map((k) => k.from)).toEqual(["encryptItem"]);
    expectAllWiped("upload --encrypt, refused");
  });

  it("after a pipe into upload --encrypt", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO({ stdin: "piped secret\n" });
    expect(await run(["upload", "--encrypt"], io), io.stderr()).toBe(0);
    expect(seen.keys.map((k) => k.from)).toEqual(["encryptItem"]);
    expectAllWiped("a pipe into upload --encrypt");
  });

  it("after text --encrypt", async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["text", "--encrypt", "words"], io), io.stderr()).toBe(0);
    expect(seen.keys.map((k) => k.from)).toEqual(["encryptItem"]);
    expectAllWiped("text --encrypt");
  });

  it("after get <slug> --unlock: the account key, and the owner's copy of the data key", async () => {
    const { link } = await publishPage();
    const slug = link.slice(link.indexOf("/s/") + 3, link.indexOf("#"));
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const io = await fakeIO();
    expect(await run(["get", slug, "--unlock"], io), io.stderr()).toBe(0);
    expect(io.stdout()).toBe("# a page\n");
    expect(seen.keys.map((k) => k.from)).toEqual(["unwrapItemKey", "decryptItem"]);
    expectAllWiped("get --unlock");
  });

  it("after get <slug> --unlock with the passphrase typed at the prompt", async () => {
    const { link } = await publishPage();
    const slug = link.slice(link.indexOf("/s/") + 3, link.indexOf("#"));
    const io = await fakeIO({ hidden: [PASSPHRASE] });
    expect(await run(["get", slug, "--unlock"], io), io.stderr()).toBe(0);
    expectAllWiped("get --unlock, passphrase typed");
  });

  it("after get <link>: the key the link carried", async () => {
    const { link } = await publishPage();
    const io = await fakeIO();
    expect(await run(["get", link], io), io.stderr()).toBe(0);
    expect(seen.keys.map((k) => k.from)).toEqual(["decryptItem"]);
    expectKeysZero("get <link>");
    expect(seen.accounts).toHaveLength(0); // the link's key needs no account key
  });

  it("after get <link> with a wrong key: the failed read wipes it all the same", async () => {
    const { link } = await publishPage();
    const key = keyOfUrl(link);
    const io = await fakeIO();
    expect(await run(["get", link.replace(key, `${key.slice(0, 20)}${key[20] === "A" ? "B" : "A"}${key.slice(21)}`)], io)).toBe(1);
    expect(seen.keys.map((k) => k.from)).toEqual(["decryptItem"]);
    expectKeysZero("get <link>, wrong key");
  });
});

describe("the MCP server wipes the data key of every page it seals", () => {
  let client: Client;

  async function call(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string; data: Record<string, string> }> {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError, text: r.content[0].text, data: r.isError ? {} : JSON.parse(r.content[0].text) };
  }

  beforeEach(async () => {
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverT);
    client = new Client({ name: "test", version: "0" });
    await client.connect(clientT);
  });
  afterEach(async () => {
    await client.close();
  });

  it("after publish_page with encrypt", async () => {
    const r = await call("publish_page", { content: "x", encrypt: true });
    expect(r.isError).toBeFalsy();
    expect(seen.keys.map((k) => k.from)).toEqual(["encryptItem"]);
    expectKeysZero("publish_page with encrypt");
  });

  it("after update_page with encrypt on an encrypted page", async () => {
    const pub = await call("publish_page", { content: "one", encrypt: true, title: "T", filename: "t.md" });
    seen.keys.length = 0;
    const r = await call("update_page", { slug: pub.data.slug, content: "two", encrypt: true, title: "T", filename: "t.md" });
    expect(r.isError).toBeFalsy();
    expect(seen.keys.map((k) => k.from)).toEqual(["encryptItem"]);
    expectKeysZero("update_page with encrypt");
  });

  it("after publish_page with encrypt that the server refuses", async () => {
    api.setOverride((req) => (req.path === "/api/encrypted" ? { status: 400, json: { detail: { code: "bad_container", message: "no" } } } : undefined));
    const r = await call("publish_page", { content: "x", encrypt: true });
    expect(r.isError).toBe(true);
    expectKeysZero("publish_page with encrypt, refused");
  });

  it("and keeps the account key in memory until the server exits", async () => {
    await call("publish_page", { content: "x", encrypt: true });
    await call("publish_page", { content: "y", encrypt: true });
    expect(seen.accounts).toHaveLength(1);
    expect(seen.accounts[0].wipeWasCalled(), "the account key stays unlocked between calls").toBe(false);
    expect(seen.keys).toHaveLength(2);
    expectKeysZero("two publish_page calls");
  });
});
