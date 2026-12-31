/**
 * The note id in a note's container meta (docs/vault-item-format.md, sections 3 and 9),
 * through the real sync entry points: `dropitx vault …` and the MCP vault tools. What the
 * CLI seals is opened with the web app's own code, and what the web seals is read back by
 * the CLI, so neither direction opens a container by hand on the CLI's side.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sealItem, type UnlockedAccount, unlockAccountKey } from "../../src/account-key.js";
import * as cli from "../../src/crypto/index.js";
import { createServer } from "../../src/mcp-server.js";
import { run } from "../../src/program.js";
import { VaultCache } from "../../src/vault/cache.js";
import { type VaultItem } from "../../src/vault/client.js";
import { type FakeApi, type FakeVaultItem, itemId, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";
import { fakeIO, useIsolatedHome } from "../helpers.js";
import { web } from "../interop/web.js";

useIsolatedHome();

const LIMIT = 10 * 1024 * 1024;
let api: FakeApi;
let account: UnlockedAccount;
let client: Client | null = null;

beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
});
afterEach(async () => {
  await client?.close();
  client = null;
  account.wipe();
  await api.close();
});

const note = (path: string, body = "Body.", count = 1): string => `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;

async function vault(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
  // Set for every command: the CLI takes the passphrase out of the environment once it has read it.
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  const io = await fakeIO(stdin === undefined ? {} : { stdin });
  const code = await run(["vault", ...args], io);
  return { code, out: io.stdout(), err: io.stderr() };
}
const put = (path: string, text: string) => vault(["put", path, "-"], text);

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };
async function tool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  if (client === null) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverTransport);
    client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);
  }
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}
const parsed = (result: ToolResult): Record<string, unknown> => {
  expect(result.isError ?? false, result.content[0]!.text).toBe(false);
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
};

/** The items of the vault on the server. */
const serverItems = (vaultId = VAULT_1): FakeVaultItem[] => [...api.state.vaults.get(vaultId)!.items.values()];
const serverItem = (id: string): FakeVaultItem => api.state.vaults.get(VAULT_1)!.items.get(id)!;

/** A container the server holds, opened with the web app's own code. */
async function openWithWeb(item: { container: Buffer | null; dekWrapped: string | null }): Promise<{ meta: string; text: string }> {
  const container = new Uint8Array(item.container!);
  const dataKey = await web.unwrapItemKey(container, cli.b64urlDecode(item.dekWrapped!), account.itemWrapKey);
  const opened = await web.decryptItem(container, dataKey);
  return { meta: JSON.stringify(opened.meta), text: cli.utf8Decode(opened.plaintext) };
}
/** The meta the web writes for a note: the document's keys in the document's order. */
const webMeta = (id: string, path: string): string => `{"v":1,"id":"${id}","name":"${path}","mime":"text/markdown","kind":"text"}`;
/**
 * A note whose container is exactly at the API's limit for one item under the web's meta,
 * worked out here and not by the code under test: the header, the meta with its 4 length
 * bytes, the text, and a 32-byte tag for each 1 MiB chunk.
 */
function noteAtLimit(path: string): string {
  const size = (text: string): number => {
    const plain = 4 + Buffer.byteLength(webMeta(itemId(1), path)) + Buffer.byteLength(text);
    return 16 + plain + 32 * Math.ceil(plain / 1048576);
  };
  const of = (length: number): string => note(path, "x".repeat(length));
  let length = LIMIT - size(of(0));
  while (size(of(length)) > LIMIT) length -= size(of(length)) - LIMIT;
  expect(size(of(length))).toBe(LIMIT);
  return of(length);
}
/** Every note on the server says it is the item it is stored under. */
async function expectOwnIds(): Promise<void> {
  for (const item of serverItems()) {
    if (item.deleted) continue;
    expect(JSON.parse((await openWithWeb(item)).meta).id, item.id).toBe(item.id);
  }
}

const asCached = (item: FakeVaultItem): VaultItem => ({ id: item.id, revision: item.revision, seq: item.seq, deleted: false, enc_version: 1, size_bytes: item.sizeBytes, created_at: item.createdAt, updated_at: item.updatedAt, dek_wrapped: item.dekWrapped!, blob: item.container!.toString("base64") });
const marksOf = (id: string): string[] => new VaultCache(VAULT_1).state().marks[id] ?? [];

/** Stages a write and does not send it: sealed without the note id, as an older build did, or under the id given. */
async function stageOld(id: string, path: string, text: string, baseRevision = 0, metaId?: string): Promise<void> {
  const sealed = await sealItem(cli.utf8Encode(text), { v: 1, ...(metaId === undefined ? {} : { id: metaId }), name: path, mime: "text/markdown", kind: "text" }, account);
  const cache = new VaultCache(VAULT_1);
  const state = cache.state();
  cache.saveState({
    ...state,
    outbox: [...state.outbox, { id, base_revision: baseRevision, dek_wrapped: cli.b64urlEncode(sealed.dekWrapped), blob: Buffer.from(sealed.container).toString("base64"), sealed_at: "2026-12-30T00:00:00.000Z", state: "pending", save_count: 1 }],
  });
}

/** An accepted version an older build took without the note id: the server and the cache hold it. */
async function holdOld(path: string, body = "Written by an older build."): Promise<FakeVaultItem> {
  const old = await api.seal(VAULT_1, note(path, body), { id: itemId(1), meta: { id: null } });
  expect((await vault(["pull"])).code).toBe(0);
  new VaultCache(VAULT_1).saveAccepted(asCached(old));
  return old;
}

describe("the generic DXE1 meta", () => {
  const base = { v: 1 as const, name: "a.md", mime: "text/markdown", kind: "text" as const };

  it("keeps the id, in the document's key order, and stays without one when none is given", async () => {
    for (const [meta, json] of [
      [{ ...base, id: itemId(1) }, webMeta(itemId(1), "a.md")],
      [base, '{"v":1,"name":"a.md","mime":"text/markdown","kind":"text"}'],
    ] as const) {
      const sealed = await cli.encryptItem(cli.utf8Encode("x"), meta);
      expect(JSON.stringify((await cli.decryptItem(sealed.container, sealed.dataKey)).meta)).toBe(json);
      expect(JSON.stringify((await web.decryptItem(sealed.container, sealed.dataKey)).meta)).toBe(json);
    }
  });

  it("refuses an id of another form", async () => {
    for (const id of ["", "A", "a b", "a".repeat(65), 7, null]) {
      await expect(cli.encryptItem(cli.utf8Encode("x"), { ...base, id } as never), String(id)).rejects.toMatchObject({ code: "BAD_FORMAT" });
    }
  });
});

describe("what the CLI and the MCP tools seal carries the note's own id", () => {
  it("vault put: a new note and the next version of it", async () => {
    expect((await put("a.md", note("a.md"))).code).toBe(0);
    const id = serverItems()[0]!.id;
    expect((await openWithWeb(serverItem(id))).meta).toBe(webMeta(id, "a.md"));
    expect((await put("a.md", note("a.md", "Second."))).code).toBe(0);
    expect(serverItem(id).revision).toBe(2);
    expect((await openWithWeb(serverItem(id))).meta).toBe(webMeta(id, "a.md"));
  });

  it("vault_write: a new note and the next version of it", async () => {
    const created = parsed(await tool("vault_write", { path: "a.md", body: "First.\n" }));
    expect(created.pushed).toBe(true);
    const id = created.item_id as string;
    expect((await openWithWeb(serverItem(id))).meta).toBe(webMeta(id, "a.md"));
    expect(parsed(await tool("vault_write", { path: "a.md", body: "Second.\n" })).pushed).toBe(true);
    expect((await openWithWeb(serverItem(id))).meta).toBe(webMeta(id, "a.md"));
  });

  it("a conflict copy gets its own id before it is sealed", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await vault(["get", "a.md"]);
    await api.replace(VAULT_1, itemId(1), note("a.md", "Theirs.", 2));
    await put("a.md", note("a.md", "Mine.", 2));
    await vault(["push"]);
    const copies = serverItems().filter((item) => item.id !== itemId(1));
    expect(copies).toHaveLength(1);
    const copy = await openWithWeb(copies[0]!);
    expect(JSON.parse(copy.meta).id).toBe(copies[0]!.id);
    await expectOwnIds();
  });

  it("a vault's name has no id", async () => {
    api.state.limits.vaultLimit = 2;
    expect((await vault(["create", "Work"])).code).toBe(0);
    const created = api.state.vaults.get(VAULT_2)!;
    const opened = await openWithWeb({ container: Buffer.from(created.name!, "base64"), dekWrapped: created.nameDekWrapped });
    expect(opened.meta).toBe('{"v":1,"name":"vault","mime":"text/plain","kind":"text"}');
  });

  it("the size check counts the id: a note exactly at the limit is sent, one byte more is refused before it is sealed", async () => {
    const full = noteAtLimit("big.md");
    const over = full.replace(/\n$/, "y\n");
    const refused = await put("big.md", over);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("over the limit");
    expect(serverItems()).toHaveLength(0);
    expect((await put("big.md", full)).code).toBe(0);
    expect(serverItems()[0]!.sizeBytes).toBe(LIMIT);
  }, 60_000);
});

describe("what the web seals is read by the CLI and the MCP tools only under its own id", () => {
  it("a version with its own id is the note", async () => {
    await api.seal(VAULT_1, note("a.md", "From the web."), { id: itemId(1) });
    await vault(["pull"]);
    expect((await vault(["get", "a.md"])).out).toBe(note("a.md", "From the web."));
    const read = parsed(await tool("vault_read", { path: "a.md" }));
    expect(read.marks).toEqual([]);
    await api.replace(VAULT_1, itemId(1), note("a.md", "Again from the web.", 2));
    await vault(["pull"]);
    expect((await vault(["get", "a.md"])).out).toBe(note("a.md", "Again from the web.", 2));
  });

  for (const [what, metaId] of [
    ["another note's id", itemId(2)],
    ["no id", null],
  ] as const) {
    it(`pull: a new item whose version has ${what} is never shown`, async () => {
      await api.seal(VAULT_1, note("a.md", "Not this note."), { id: itemId(1), meta: { id: metaId } });
      await vault(["pull"]);
      const got = await vault(["get", "a.md"]);
      expect(got.code).toBe(1);
      expect(got.out).toBe("");
      expect((await vault(["search", "Not this note"])).out).not.toContain("a.md");
      expect((await tool("vault_read", { path: "a.md" })).isError).toBe(true);
    });

    it(`pull: a held note keeps its text when the server's next version has ${what}, is marked, and the next save replaces that version`, async () => {
      await api.seal(VAULT_1, note("a.md", "Held."), { id: itemId(1) });
      await vault(["pull"]);
      await vault(["get", "a.md"]);
      await api.replace(VAULT_1, itemId(1), note("a.md", "Not this note.", 7), { metaId });
      await vault(["pull"]);
      expect((await vault(["get", "a.md"])).out).toBe(note("a.md", "Held."));
      expect(marksOf(itemId(1))).toContain("another-note");
      expect(parsed(await tool("vault_read", { path: "a.md" })).marks).toContain("another-note");
      expect((await put("a.md", note("a.md", "Saved here.", 2))).code).toBe(0);
      expect(serverItem(itemId(1)).revision).toBe(3);
      expect((await openWithWeb(serverItem(itemId(1)))).text).toContain("Saved here.");
      expect(serverItems()).toHaveLength(1);
      await expectOwnIds();
    });

    it(`409 on a conflict copy's own create: a current version with ${what} and the same text is not adopted, and the copy stays on this machine`, async () => {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      await vault(["pull"]);
      await vault(["get", "a.md"]);
      await api.replace(VAULT_1, itemId(1), note("a.md", "Theirs.", 2));
      let copyId: string | undefined;
      api.setOverride(async (request) => {
        const id = /\/items\/([^/]+)$/.exec(request.path)?.[1];
        if (request.method === "PUT" && id !== undefined && id !== itemId(1) && copyId === undefined) {
          copyId = id;
          const waiting = new VaultCache(VAULT_1).state().outbox.find((entry) => entry.id === id)!;
          const { text } = await openWithWeb({ container: Buffer.from(waiting.blob, "base64"), dekWrapped: waiting.dek_wrapped });
          await api.seal(VAULT_1, text, { id, meta: { id: metaId }, saveCount: null });
        }
        return undefined;
      });
      await put("a.md", note("a.md", "Mine.", 2));
      expect(copyId).toBeDefined();
      expect(new VaultCache(VAULT_1).state().outbox.map((entry) => [entry.id, entry.state])).toEqual([[copyId, "kept"]]);
      expect((await vault(["search", "Mine."])).out).toContain("conflict copy");
    });

    it(`409 on a replace: a current version with ${what} is not merged or copied, and the edit goes over it`, async () => {
      await api.seal(VAULT_1, note("a.md", "Held."), { id: itemId(1) });
      await vault(["pull"]);
      await vault(["get", "a.md"]);
      let raced = false;
      api.setOverride(async (request) => {
        if (request.method === "PUT" && !raced) {
          raced = true;
          await api.replace(VAULT_1, itemId(1), note("a.md", "Not this note.", 7), { metaId });
        }
        return undefined;
      });
      const saved = await put("a.md", note("a.md", "Saved here.", 2));
      expect(saved.code).toBe(0);
      expect(raced).toBe(true);
      expect(serverItems()).toHaveLength(1);
      expect((await openWithWeb(serverItem(itemId(1)))).text).toContain("Saved here.");
      expect((await vault(["get", "a.md"])).out).toContain("Saved here.");
      expect(marksOf(itemId(1))).toContain("another-note");
      await expectOwnIds();
    });

    it(`409 on a create: a current version with ${what} is not adopted even with the same text; the edit becomes a copy with a new id`, async () => {
      let taken: FakeVaultItem | null = null;
      let sent: string | null = null;
      api.setOverride(async (request) => {
        const id = /\/items\/([^/]+)$/.exec(request.path)?.[1];
        if (request.method === "PUT" && taken === null && id !== undefined) {
          sent = id;
          taken = await api.seal(VAULT_1, note("a.md", "Same text."), { id, meta: { id: metaId } });
        }
        return undefined;
      });
      await put("a.md", note("a.md", "Same text."));
      await vault(["push"]);
      expect(sent).not.toBeNull();
      const copies = serverItems().filter((item) => item.id !== sent);
      expect(copies).toHaveLength(1);
      expect(serverItem(sent!).revision).toBe(1);
      expect((await openWithWeb(copies[0]!)).text).toContain("Same text.");
      expect(JSON.parse((await openWithWeb(copies[0]!)).meta).id).toBe(copies[0]!.id);
    });

    it(`restore: a live version with ${what} is not taken for the note, and the trashed text comes back as a conflict copy`, async () => {
      await api.seal(VAULT_1, note("a.md", "Held."), { id: itemId(1) });
      await vault(["pull"]);
      api.tombstone(VAULT_1, itemId(1));
      await vault(["pull"]);
      await api.restore(VAULT_1, itemId(1), note("a.md", "Not this note.", 7), { metaId });
      const restored = await vault(["restore", VAULT_1, itemId(1)]);
      expect(restored.code, restored.err).toBe(0);
      expect((await vault(["get", "a.md"])).out).not.toContain("Not this note.");
      expect(new VaultCache(VAULT_1).trashCopies(itemId(1))).toHaveLength(1);
      // The server's version stays as it was; the text is a new item with its own id.
      expect((await openWithWeb(serverItem(itemId(1)))).text).toContain("Not this note.");
      const copies = serverItems().filter((item) => item.id !== itemId(1));
      expect(copies).toHaveLength(1);
      expect((await openWithWeb(copies[0]!)).text).toContain("Held.");
      expect(JSON.parse((await openWithWeb(copies[0]!)).meta).id).toBe(copies[0]!.id);
    });
  }
});

describe("a waiting write sealed under another note's id", () => {
  it("is not sent, and stays on this machine", async () => {
    await vault(["pull"]);
    await stageOld(itemId(1), "a.md", note("a.md", "Another note's."), 0, itemId(2));
    const pushed = await vault(["push"]);
    expect(pushed.code).not.toBe(0);
    expect(pushed.err).toContain("sealed as another note");
    expect(api.state.log.filter((request) => request.method === "PUT")).toHaveLength(0);
    expect(serverItems()).toHaveLength(0);
    expect(new VaultCache(VAULT_1).state().outbox).toHaveLength(1);
  });
});

describe("a write answer that names another item", () => {
  /** The text of the writes that wait to be sent. */
  const waitingTexts = (): Promise<string[]> => Promise.all(new VaultCache(VAULT_1).state().outbox.map(async (entry) => (await openWithWeb({ container: Buffer.from(entry.blob, "base64"), dekWrapped: entry.dek_wrapped })).text));

  it("200: is not taken; the other note keeps its text, and ours waits to be sent again", async () => {
    const other = await api.seal(VAULT_1, note("z.md", "The other note."), { id: itemId(1) });
    await vault(["pull"]);
    await vault(["get", "z.md"]);
    api.setOverride((request) => (request.method === "PUT" ? { status: 201, json: asCached(other) } : undefined));
    const saved = await put("y.md", note("y.md", "Mine."));
    expect(saved.code).not.toBe(0);
    expect(saved.err).toContain("cannot be read");
    expect((await vault(["get", "z.md"])).out).toBe(note("z.md", "The other note."));
    expect(await waitingTexts()).toEqual([expect.stringContaining("Mine.")]);
    api.setOverride(() => undefined);
    expect((await vault(["push"])).code).toBe(0);
    expect((await vault(["get", "z.md"])).out).toBe(note("z.md", "The other note."));
    expect((await vault(["get", "y.md"])).out).toContain("Mine.");
    expect(serverItems()).toHaveLength(2);
    await expectOwnIds();
  });

  for (const deleted of [false, true]) {
    it(`409: a ${deleted ? "tombstone" : "version"} of another item is not held; both notes keep their text`, async () => {
      await api.seal(VAULT_1, note("a.md", "Held."), { id: itemId(1) });
      const other = await api.seal(VAULT_1, note("z.md", "The other note."), { id: itemId(2) });
      await vault(["pull"]);
      await vault(["get", "a.md"]);
      const cached = asCached(other);
      const current = deleted ? { ...cached, revision: 9, seq: 99, deleted: true, dek_wrapped: null, blob: null } : { ...cached, revision: 9, seq: 99 };
      api.setOverride((request) => (request.method === "PUT" ? { status: 409, json: { detail: { code: "revision_conflict", current_revision: 9, current } } } : undefined));
      const saved = await put("a.md", note("a.md", "Mine.", 2));
      expect(saved.code).not.toBe(0);
      expect(saved.err).toContain("cannot be read");
      expect(new VaultCache(VAULT_1).item(itemId(2))).toMatchObject({ kind: "live", item: { revision: 1 } });
      expect((await vault(["get", "z.md"])).out).toBe(note("z.md", "The other note."));
      expect(await waitingTexts()).toEqual([expect.stringContaining("Mine.")]);
      expect(new VaultCache(VAULT_1).state().outbox.map((entry) => entry.id)).toEqual([itemId(1)]);
    });
  }
});

describe("a version this machine already holds under another note's id", () => {
  /** What an older build, which did not compare the ids, could have left in the cache. */
  async function holdOthers(): Promise<FakeVaultItem> {
    const wrong = await api.seal(VAULT_1, note("a.md", "Not this note."), { id: itemId(1), meta: { id: itemId(2) } });
    expect((await vault(["pull"])).code).toBe(0);
    new VaultCache(VAULT_1).saveAccepted(asCached(wrong));
    return wrong;
  }

  it("is not shown as the note", async () => {
    await holdOthers();
    const got = await vault(["get", "a.md"]);
    expect(got.code).toBe(1);
    expect(got.out).toBe("");
    expect((await tool("vault_read", { path: "a.md" })).isError).toBe(true);
  });

  it("is not brought back from the trash", async () => {
    await holdOthers();
    api.tombstone(VAULT_1, itemId(1));
    await vault(["pull"]);
    expect(new VaultCache(VAULT_1).trashCopies(itemId(1))).toHaveLength(1);
    const restored = await vault(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(1);
    expect(restored.err).toContain("cannot be opened");
    expect(serverItem(itemId(1)).deleted).toBe(true);
  });
});

describe("an older local note without an id is never lost", () => {
  it("an accepted version stays readable, with a message, and the next save writes the id", async () => {
    await holdOld("a.md");
    const got = await vault(["get", "a.md"]);
    expect(got.code).toBe(0);
    expect(got.out).toBe(note("a.md", "Written by an older build."));
    expect(got.err).toContain("without its note id");
    expect((await vault(["search", "older build"])).out).toContain("without its note id");
    const read = parsed(await tool("vault_read", { path: "a.md" }));
    expect(read.marks).toEqual(["saved-without-note-id"]);
    expect(String(read.content)).toContain("Written by an older build.");
    expect((await put("a.md", note("a.md", "Saved again.", 2))).code).toBe(0);
    expect((await openWithWeb(serverItem(itemId(1)))).meta).toBe(webMeta(itemId(1), "a.md"));
    expect((await vault(["get", "a.md"])).err).not.toContain("without its note id");
  });

  it("an edit that waits to be sent is sealed with the id before it is sent", async () => {
    await vault(["pull"]);
    await stageOld(itemId(1), "a.md", note("a.md", "Waiting."));
    const sentBefore = api.state.log.filter((request) => request.method === "PUT").length;
    expect((await vault(["push"])).code).toBe(0);
    expect(api.state.log.filter((request) => request.method === "PUT")).toHaveLength(sentBefore + 1);
    expect((await openWithWeb(serverItem(itemId(1)))).meta).toBe(webMeta(itemId(1), "a.md"));
    expect((await openWithWeb(serverItem(itemId(1)))).text).toBe(note("a.md", "Waiting."));
    expect((await vault(["get", "a.md"])).out).toBe(note("a.md", "Waiting."));
  });

  it("an edit that is over the limit once the id is counted is kept on this machine, readable, and not sent", async () => {
    await vault(["pull"]);
    const full = noteAtLimit("big.md").replace(/\n$/, "y\n");
    await stageOld(itemId(1), "big.md", full);
    const pushed = await vault(["push"]);
    expect(pushed.code).toBe(1);
    expect(serverItems()).toHaveLength(0);
    const kept = new VaultCache(VAULT_1).state().outbox;
    expect(kept.map((entry) => entry.state)).toEqual(["kept"]);
    // The message names the copy that keeps the text, and its whole text is still read on this machine.
    const copyPath = /The conflict copy "([^"]+)" is too large to sync/.exec(pushed.err)?.[1];
    expect(copyPath, pushed.err).toBeDefined();
    const got = await vault(["get", copyPath!]);
    expect(got.code, got.err).toBe(0);
    expect(got.out.length).toBeGreaterThan(full.length);
    expect(got.out.endsWith(full.slice(-1000))).toBe(true);
  }, 60_000);

  it("a trashed copy comes back from the trash sealed with the id", async () => {
    await holdOld("a.md");
    api.tombstone(VAULT_1, itemId(1));
    await vault(["pull"]);
    const restored = await vault(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(0);
    expect((await openWithWeb(serverItem(itemId(1)))).meta).toBe(webMeta(itemId(1), "a.md"));
    expect((await openWithWeb(serverItem(itemId(1)))).text).toContain("Written by an older build.");
  });
});
