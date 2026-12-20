/**
 * The promise of the vault, checked byte for byte: after create, put, pull, search,
 * backlinks and one conflict, no note path, title, tag, body word, vault name or
 * passphrase is in any file of the cache folder; and none is in any request the API saw,
 * in any spelling (as `spellings` in tests/fake-api.ts encodes key bytes).
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode } from "../../src/crypto/index.js";
import { containerSha256 } from "../../src/vault/cache.js";
import { isItemId } from "../../src/vault/format.js";
import { type FakeApi, type FakeLoggedRequest, type FakeVaultItem, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";
import { type FakeIO, fakeIO, useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();
let api: FakeApi;

const VAULT_NAME = "Hidden vault";
const PATH = "secret/plan.md";
const NOTE = `---
path: ${PATH}
title: Secret plan
tags: [private-idea, hushproject]
---
The quixotic zephyr bends the wobbly lantern.
`;
const LINK = `---
path: links.md
---
See [[secret/plan]].
`;
/** Every string that must never be on disk or on the wire: what the user typed, the note's words, the passphrase. */
const NEEDLES = [PATH, "secret/plan", "Secret plan", "private-idea", "hushproject", "quixotic", "zephyr", "wobbly lantern", VAULT_NAME, "conflict copy", PASSPHRASE, "tangerine", "soda quilt"];

/**
 * A string as it could be written: UTF-8, UTF-16, hex, and base64 (standard and URL) at
 * each of its three alignments, so a needle inside a larger encoded text is found too.
 */
function spellings(text: string): Buffer[] {
  const bytes = Buffer.from(text, "utf8");
  const out: Buffer[] = [bytes, Buffer.from(text, "utf16le"), Buffer.from(bytes.toString("hex"), "latin1"), Buffer.from(bytes.toString("hex").toUpperCase(), "latin1")];
  for (const prefixLength of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(prefixLength, 0x61), bytes]);
    const groups = Math.floor(padded.length / 3);
    // The groups that hold bytes of the needle only: after the one the prefix is in, before a last partial one.
    const first = prefixLength === 0 ? 0 : 1;
    const last = prefixLength === 0 ? groups : groups;
    const standard = padded.toString("base64");
    out.push(Buffer.from(standard.slice(first * 4, last * 4), "latin1"));
    out.push(Buffer.from(b64urlEncode(new Uint8Array(padded)).slice(first * 4, last * 4), "latin1"));
  }
  return out.filter((spelling) => spelling.length >= 6);
}

const ALL_SPELLINGS = NEEDLES.flatMap((needle) => spellings(needle).map((spelling) => ({ needle, spelling })));

/** Every file under a folder, by path. */
function filesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(root);
  return out;
}

/** The needles found in a buffer, by the needle's first characters only (never the whole secret). */
function foundIn(data: Buffer): string[] {
  const hits = new Set<string>();
  for (const { needle, spelling } of ALL_SPELLINGS) if (data.includes(spelling)) hits.add(`${needle.slice(0, 4)}…`);
  return [...hits];
}

async function cli(args: string[], stdin?: string): Promise<FakeIO> {
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  const { run } = await import("../../src/program.js");
  const io = await fakeIO(stdin === undefined ? {} : { stdin });
  const code = await run(["vault", ...args], io);
  expect(code, io.stderr()).toBe(0);
  return io;
}

/** The live item of a vault whose note holds `needle`, found by opening the server's items with the account key. */
async function serverNoteWith(vaultId: string, needle: string): Promise<FakeVaultItem> {
  const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
  try {
    for (const item of api.state.vaults.get(vaultId)!.items.values()) {
      if (item.deleted) continue;
      const opened = await openOwnerItem(new Uint8Array(item.container!), b64urlDecode(item.dekWrapped!), account);
      if (utf8Decode(opened.plaintext).includes(needle)) return item;
    }
  } finally {
    account.wipe();
  }
  throw new Error(`no live note of vault ${vaultId} holds that text`);
}

/**
 * A URL as the server reads it: percent-encoding decoded. A path can travel in a request
 * as `secret%2Fplan.md`, which none of the spellings below finds, so every path and query
 * is searched decoded as well.
 */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The request log as one buffer per request, with every part of the request in it: the URL as sent and as the server reads it, the headers, the body, and the header lines of each multipart part. */
function requestParts(log: FakeLoggedRequest[]): { label: string; data: Buffer }[] {
  return log.flatMap((request) => {
    const text = (value: unknown): string => (typeof value === "string" ? value : Array.isArray(value) ? value.join("\n") : "");
    return [
      { label: `${request.method} ${request.path}`, data: Buffer.from(`${request.method}\n${request.path}\n${request.search}\n`) },
      { label: `${request.method} ${request.path} (decoded)`, data: Buffer.from(`${decoded(request.path)}\n${decoded(request.search)}\n`) },
      ...Object.entries(request.headers).map(([name, value]) => ({ label: `header ${name}`, data: Buffer.from(`${name}: ${text(value)}\n`) })),
      { label: "body", data: request.body },
      ...request.parts.map((part) => ({ label: `part ${part.name}`, data: Buffer.concat([Buffer.from(`${part.name}\n${part.fileName ?? ""}\n${part.type ?? ""}\n${part.value ?? ""}\n`), part.bytes ?? Buffer.alloc(0)]) })),
      ...request.parts.map((part) => ({
        label: `part ${part.name} headers`,
        data: Buffer.from(decoded(`Content-Disposition: form-data; name="${part.name}"${part.fileName === undefined ? "" : `; filename="${part.fileName}"`}\nContent-Type: ${part.type ?? ""}\n${part.value ?? ""}\n`)),
      })),
    ];
  });
}

describe("no plain text on disk", () => {
  beforeEach(async () => {
    api = await startFakeApi();
    process.env.DROPITX_API_URL = api.stub.url;
    process.env.DROPITX_API_KEY = "shk_test";
    // The account's second vault is created in these tests.
    api.state.limits.vaultLimit = 2;
  });
  afterEach(async () => {
    await api.close();
  });

  it("after create, put, pull, search, backlinks and one conflict, the cache folder holds ciphertext only", async () => {
    const file = (name: string, text: string): string => {
      const path = join(env.home(), name);
      writeFileSync(path, text);
      return path;
    };
    await cli(["create", VAULT_NAME]);
    expect(api.state.vaults.get(VAULT_2)!.name).not.toBeNull();
    await cli(["put", VAULT_NAME, PATH, file("plan.md", NOTE)]);
    await cli(["put", VAULT_NAME, "links.md", file("links.md", LINK)]);
    // Each put already pulled the vault, so this pull brings nothing.
    const pulled = await cli(["pull", VAULT_NAME]);
    expect(pulled.stdout()).toContain("0 new, 0 changed, 0 deleted (cursor 2).");
    const found = await cli(["search", VAULT_NAME, "quixotic"]);
    // Line 7 of the stored text: five lines of front matter (the save count was added), then the closing line.
    expect(found.stdout()).toContain("7: The quixotic zephyr");
    const links = await cli(["backlinks", VAULT_NAME, PATH]);
    expect(links.stdout()).toEqual("links.md  links  5: See [[secret/plan]].\n");
    // (Ids are random, so the notes are found by their text.)
    const serverItem = await serverNoteWith(VAULT_2, "Secret plan");
    await api.replace(VAULT_2, serverItem.id, NOTE.replace("quixotic", "altered"));
    // The same line changed on both devices: a conflict copy.
    const conflicted = await cli(["put", VAULT_NAME, PATH, file("plan2.md", NOTE.replace("quixotic", "local"))]);
    expect(conflicted.stdout()).toMatch(/conflict copy/);
    // Different lines: the server changed the link note's line, this machine only adds lines after it. A conflict always makes a copy, so this is a copy too.
    const linkItem = await serverNoteWith(VAULT_2, "See [[secret/plan]]");
    await api.replace(VAULT_2, linkItem.id, LINK.replace("See [[secret/plan]].", "Saw [[secret/plan]]."));
    const copied = await cli(["put", VAULT_NAME, "links.md", file("links2.md", LINK + "\nRead it.\n")]);
    expect(copied.stdout()).toMatch(/Your text is saved as a conflict copy/);
    const status = await cli(["status", VAULT_NAME, "--key-stdin"], `${PASSPHRASE}\n`);
    expect(status.stdout()).toContain("Notes: 4 live");

    // A note the server holds without a save count: the check keeps it aside, under refused/.
    const aside = await api.seal(VAULT_2, "---\npath: loose.md\ntitle: Quixotic hushproject\n---\nWobbly lantern.\n", { saveCount: null });
    // The server loses the plan's version: what it holds now has no save count, and this machine's goes back over it, which is a push of its own.
    await api.replace(VAULT_2, serverItem.id, NOTE, { saveCount: null });
    const lost = containerSha256({ blob: Buffer.from(api.state.vaults.get(VAULT_2)!.items.get(serverItem.id)!.container!).toString("base64") });
    const repaired = await cli(["search", VAULT_NAME, "quixotic"]);
    expect(repaired.stdout()).toContain(`The server had a version of ${PATH} that could not be read; your version was saved again`);
    // A note deleted on another device: its last version moves to the trash.
    api.tombstone(VAULT_2, linkItem.id);
    const after = await cli(["pull", VAULT_NAME]);
    expect(after.stdout()).toContain("1 deleted");

    // Every byte of ~/.dropitx: the cache folder, and nothing else it might have written.
    const files = filesUnder(join(env.home(), ".dropitx"));
    // The server's last answers, the accepted versions, the one kept aside, the copies in the trash, and the state.
    expect(files.filter((path) => path.includes("/items/")).length).toBeGreaterThanOrEqual(4);
    // The plan with its conflict copy, and the conflict copy of the links note.
    expect(files.filter((path) => path.includes("/accepted/"))).toHaveLength(3);
    // Three copies in the trash, one file per container under the folder of its item (section 9): the text the plan had before a version from the server took it, the text the links note had before one took it, and the last version of the links note at its delete.
    const trashed = files.filter((path) => path.includes("/trash/"));
    expect(trashed).toHaveLength(3);
    expect(trashed.filter((path) => path.includes(join("trash", linkItem.id)))).toHaveLength(2);
    for (const path of trashed) expect(path).toMatch(/\/trash\/[0-9a-f-]{36}\/[0-9a-f]{64}\.json$/);
    expect(files.filter((path) => path.includes("/refused/"))).toEqual([join(env.home(), ".dropitx", "vaults", VAULT_2, "refused", `${aside.id}.json`)]);
    for (const path of files) {
      // A file is named by an id or by its role, never by a note.
      expect(foundIn(Buffer.from(path.split("/").at(-1) ?? "")), path).toEqual([]);
      expect(foundIn(readFileSync(path)), path).toEqual([]);
    }
    const state = JSON.parse(readFileSync(join(env.home(), ".dropitx", "vaults", VAULT_2, "state.json"), "utf8")) as { vault_id: string; outbox: unknown[]; containers: Record<string, string[]> };
    expect(state.vault_id).toBe(VAULT_2);
    expect(state.outbox).toEqual([]);
    // Every container this machine synced is remembered for its item: the two notes and their two conflict copies; among the plan's is the refused one.
    expect(Object.keys(state.containers).filter((id) => id !== serverItem.id && id !== linkItem.id)).toHaveLength(2);
    expect(state.containers[serverItem.id]).toContain(lost);
  }, 30_000);

  it("a write that waits in the outbox is ciphertext on disk too", async () => {
    api.state.limits.itemLimit = 0;
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const { run } = await import("../../src/program.js");
    const path = join(env.home(), "plan.md");
    writeFileSync(path, NOTE);
    const io = await fakeIO();
    expect(await run(["vault", "put", VAULT_1, PATH, path], io)).toBe(1);
    const files = filesUnder(join(env.home(), ".dropitx"));
    expect(files.some((file) => file.endsWith("state.json"))).toBe(true);
    for (const file of files) expect(foundIn(readFileSync(file)), file).toEqual([]);
  });
});

describe("no plain text to the API", () => {
  beforeEach(async () => {
    api = await startFakeApi();
    process.env.DROPITX_API_URL = api.stub.url;
    process.env.DROPITX_API_KEY = "shk_test";
    // The account's second vault is created in these tests.
    api.state.limits.vaultLimit = 2;
  });
  afterEach(async () => {
    await api.close();
  });

  it("no request holds a path, a title, a tag, a body word, the vault name or the passphrase, in any spelling", async () => {
    const file = (name: string, text: string): string => {
      const path = join(env.home(), name);
      writeFileSync(path, text);
      return path;
    };
    await cli(["create", VAULT_NAME]);
    await cli(["put", VAULT_NAME, PATH, file("plan.md", NOTE)]);
    await cli(["put", VAULT_NAME, "links.md", file("links.md", LINK)]);
    await cli(["pull", VAULT_NAME]);
    await cli(["search", VAULT_NAME, "quixotic"]);
    await cli(["backlinks", VAULT_NAME, PATH]);
    // (Ids are random, so the notes are found by their text.)
    const serverItem = await serverNoteWith(VAULT_2, "Secret plan");
    await api.replace(VAULT_2, serverItem.id, NOTE.replace("quixotic", "altered"));
    await cli(["put", VAULT_NAME, PATH, file("plan2.md", NOTE.replace("quixotic", "local"))]);
    // The server changed one line of the link note, and this machine adds a line after it: a conflict copy now.
    const linkItem = await serverNoteWith(VAULT_2, "See [[secret/plan]]");
    await api.replace(VAULT_2, linkItem.id, LINK.replace("See [[secret/plan]].", "Saw [[secret/plan]]."));
    await cli(["put", VAULT_NAME, "links.md", file("links2.md", LINK + "Read it.\n")]);
    // A note without a save count on the server, and a version of the plan without one, which this machine pushes back over.
    await api.seal(VAULT_2, "---\npath: loose.md\ntitle: Quixotic hushproject\n---\nWobbly lantern.\n", { saveCount: null });
    await api.replace(VAULT_2, serverItem.id, NOTE, { saveCount: null });
    const repaired = await cli(["search", VAULT_NAME, "quixotic"]);
    expect(repaired.stdout()).toContain("your version was saved again");

    expect(api.state.log.length).toBeGreaterThan(5);
    // Pulls, creates, replaces, and the push-back: every kind of request the vault makes.
    expect(api.state.log.filter((request) => request.method === "PUT").length).toBeGreaterThanOrEqual(4);
    for (const { label, data } of requestParts(api.state.log)) expect(foundIn(data), label).toEqual([]);
    // The user's own argument, the vault's name, is asked for nowhere: the vault is found by decrypting names client-side.
    expect(JSON.stringify(api.state.log.map((request) => [request.path, request.search, request.body.toString("utf8")]))).not.toContain(VAULT_NAME);
  }, 30_000);

  it("the multipart file name of a push is the item id, never the note path", async () => {
    const path = join(env.home(), "plan.md");
    writeFileSync(path, NOTE);
    await cli(["put", PATH, path]);
    const pushes = api.state.log.filter((request) => request.method === "PUT");
    expect(pushes.length).toBeGreaterThan(0);
    for (const push of pushes) {
      const filePart = push.parts.find((part) => part.name === "file");
      expect(filePart?.fileName, push.path).toMatch(/^[0-9a-f-]{36}$/);
      expect(isItemId(filePart?.fileName ?? "")).toBe(true);
      expect(filePart?.fileName).toBe(push.path.split("/").at(-1));
      expect(push.parts.map((part) => part.name)).toEqual(["file", "dek_wrapped", "expected_revision"]);
      expect(push.search).toBe("");
    }
  });

  it("a vault is created with a sealed name only", async () => {
    await cli(["create", VAULT_NAME]);
    const post = api.state.log.find((request) => request.method === "POST")!;
    const body = JSON.parse(post.body.toString("utf8")) as { name: string; name_dek_wrapped: string };
    expect(Object.keys(body)).toEqual(["name", "name_dek_wrapped"]);
    expect(Buffer.from(body.name, "base64").subarray(0, 4).toString("latin1")).toBe("DXE1");
    expect(body.name_dek_wrapped).toMatch(/^[A-Za-z0-9_-]{80}$/);
  });
});
