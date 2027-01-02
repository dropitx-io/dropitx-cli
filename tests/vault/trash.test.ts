/**
 * The trash (src/vault/cache.ts, src/vault/sync.ts): the last version of a deleted note is
 * kept as ciphertext, and so is the text a note had before a version from the server took
 * it with another text; each for 30 days from the day it came to the trash, at most 1,000
 * copies and 1 GiB in a vault. The user can bring a copy back from there, and a refused
 * version of a deleted note is never pushed over (format document, section 9).
 */
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, utf8Decode } from "../../src/crypto/index.js";
import { containerSha256, VaultCache, vaultDir, TRASH_MAX_BYTES } from "../../src/vault/cache.js";
import { buildIndex, readStoredItem } from "../../src/vault/index.js";
import { pullUnlocked, pushUnlocked, restoreTrashed, stageWrite, verifyUnlocked, type PushDependencies, type VerifyResult } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";
import { atItemLimit } from "./fixtures.js";

useIsolatedHome();

const NOW = new Date("2026-12-17T14:30:05Z");
const DAY = 24 * 60 * 60 * 1000;
/** Root reads a file whatever its permissions: the test that makes a copy unreadable means nothing there. */
const asRoot = process.getuid?.() === 0;

let api: FakeApi;
let account: UnlockedAccount;

async function start(): Promise<void> {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
}
async function stop(): Promise<void> {
  account?.wipe();
  await api?.close();
}

const note = (path: string, body = "Body.", count = 1): string => `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;
const deps = (): PushDependencies => ({ unlock: async () => account, keyAtHand: true, now: () => NOW, wait: async () => undefined });

/** Brings the vault into a cache, checks it, then deletes the note on another device and pulls that too. */
async function trashed(content = note("a.md", "First.")): Promise<{ cache: VaultCache; id: string }> {
  const id = itemId(1);
  await api.seal(VAULT_1, content, { id });
  const cache = new VaultCache(VAULT_1);
  await pullUnlocked(cache, { now: () => NOW });
  await verifyUnlocked(cache, account, { now: () => NOW });
  api.tombstone(VAULT_1, id);
  await pullUnlocked(cache, { now: () => NOW });
  return { cache, id };
}

const serverItem = (id: string) => api.state.vaults.get(VAULT_1)!.items.get(id)!;
const pushes = (): string[] => api.state.log.filter((request) => request.method === "PUT").map((request) => request.parts.find((part) => part.name === "expected_revision")?.value ?? "");

async function serverText(id: string): Promise<string | null> {
  const item = serverItem(id);
  if (!item || item.deleted) return null;
  return utf8Decode((await openOwnerItem(new Uint8Array(item.container!), b64urlDecode(item.dekWrapped!), account)).plaintext);
}

/** Every file under a folder. */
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

describe("what the trash holds", () => {
  it("a tombstone keeps the accepted version in the trash, with the day it came to it on this machine; it is ciphertext, and the note is in no search", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Secret body."));
      expect(cache.trashIds()).toEqual([id]);
      // "Each trash copy stays 30 days from the day it came to the trash": the day of this pull, not the server's time of the delete.
      expect(cache.trash(id)).toEqual({ item: expect.objectContaining({ revision: 1 }), cameAt: NOW.toISOString(), why: "delete" });
      expect(cache.accepted(id)).toBeNull();
      // Ciphertext only: the path and the body are in no file of the cache.
      for (const file of filesUnder(vaultDir(VAULT_1))) {
        const bytes = readFileSync(file);
        expect(bytes.includes(Buffer.from("Secret body")), file).toBe(false);
        expect(bytes.includes(Buffer.from("a.md")), file).toBe(false);
      }
      expect((await buildIndex(cache, account)).notes).toEqual([]);
      expect((await buildIndex(cache, account)).find("secret")).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a second tombstone for the item: the trash keeps that last container as the copy of the delete, and the copy of the first delete stays for its own 30 days", async () => {
    await start();
    try {
      const { cache, id } = await trashed();
      await api.restore(VAULT_1, id, note("a.md", "Second."));
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      expect(cache.accepted(id)).toMatchObject({ revision: 3 });
      // The note is back, and the trash copy stays for its 30 days (section 9): it is still the version this machine had before the delete.
      expect(cache.trash(id)).toMatchObject({ item: { revision: 1 } });
      api.tombstone(VAULT_1, id);
      await pullUnlocked(cache, { now: () => NOW });
      const kept = cache.trash(id)!;
      expect(kept.item.revision).toBe(3);
      expect(utf8Decode((await openOwnerItem(Buffer.from(kept.item.blob, "base64"), b64urlDecode(kept.item.dek_wrapped), account)).plaintext)).toBe(note("a.md", "Second.", 2));
      // Two copies of the item now, each of a text the machine synced before a delete.
      expect(cache.trashCopies(id).map((copy) => copy.item.revision)).toEqual([1, 3]);
      expect(cache.trashIds()).toEqual([id]);
    } finally {
      await stop();
    }
  });

  it("a tombstone for an item this machine has no version of keeps nothing", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
      api.tombstone(VAULT_1, itemId(1));
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      expect(cache.trashIds()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("at each pull a copy more than 30 days past the day it came to the trash is gone, and one that is 30 days old to the minute stays", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md"), { id: itemId(2) });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      // The two deletes reach this machine on two days, whatever day the server made them.
      api.tombstone(VAULT_1, itemId(1));
      serverItem(itemId(1)).updatedAt = "2026-11-25T10:00:00.000Z";
      await pullUnlocked(cache, { now: () => new Date("2026-12-18T12:00:00.000Z") });
      api.tombstone(VAULT_1, itemId(2));
      serverItem(itemId(2)).updatedAt = "2026-12-10T10:00:00.000Z";
      await pullUnlocked(cache, { now: () => new Date("2026-12-20T08:00:00.000Z") });
      expect(cache.trashIds()).toEqual([itemId(1), itemId(2)]);
      // A minute short of 30 days since the first copy came, it stays.
      await pullUnlocked(cache, { now: () => new Date("2027-01-17T11:59:59.000Z") });
      expect(cache.trashIds()).toEqual([itemId(1), itemId(2)]);
      // 30 days old to the minute it stays; a second older it is gone.
      await pullUnlocked(cache, { now: () => new Date("2027-01-17T12:00:00.000Z") });
      expect(cache.trashIds()).toEqual([itemId(1), itemId(2)]);
      await pullUnlocked(cache, { now: () => new Date("2027-01-17T12:00:01.000Z") });
      expect(cache.trashIds()).toEqual([itemId(2)]);
      await pullUnlocked(cache, { now: () => new Date("2027-01-19T08:00:00.000Z") });
      expect(cache.trashIds()).toEqual([itemId(2)]);
      await pullUnlocked(cache, { now: () => new Date("2027-01-19T08:00:01.000Z") });
      expect(cache.trashIds()).toEqual([]);
    } finally {
      await stop();
    }
  });
});

describe("restore", () => {
  it("brings the note back under its own id and path, with a count one over the highest seen, on the tombstone's revision; the trash copy stays for the rest of its 30 days", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "First.", 7));
      expect(cache.state().counts).toEqual({ [id]: 7 });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome).toEqual({ kind: "back", path: "a.md", revision: 3 });
      expect(pushes()).toEqual(["2"]);
      expect(serverItem(id)).toMatchObject({ deleted: false, revision: 3 });
      expect(await serverText(id)).toBe(note("a.md", "First.", 8));
      // A trash copy that comes back stays in the trash for the rest of its 30 days (section 9, "Deletes").
      const came = Date.parse(cache.trash(id)!.cameAt);
      expect(cache.trash(id)).toMatchObject({ item: { revision: 1 } });
      expect(cache.accepted(id)).toMatchObject({ revision: 3 });
      expect(cache.state()).toMatchObject({ counts: { [id]: 8 }, outbox: [] });
      const index = await buildIndex(cache, account);
      expect(index.noteAt("a.md")).toMatchObject({ id, body: "First.\n", revision: 3 });
      // Asked again, there is nothing to bring back: the live note has the text of the copy.
      expect(await restoreTrashed(cache, account, id, { now: () => NOW })).toEqual({ kind: "same-text" });
      expect(pushes()).toEqual(["2"]);
      // A minute short of 30 days the copy stays; 30 days and a second after it came, it is gone.
      await pullUnlocked(cache, { now: () => new Date(came + 30 * DAY - 60_000) });
      expect(cache.trash(id)).not.toBeNull();
      await pullUnlocked(cache, { now: () => new Date(came + 30 * DAY + 1_000) });
      expect(cache.trash(id)).toBeNull();
    } finally {
      await stop();
    }
  });

  it("an edit of ours that puts the note back over a tombstone leaves the trash copy in the trash", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "First."));
      const held = cache.item(id);
      await stageWrite(cache, account, { id, baseRevision: held?.kind === "deleted" ? held.revision : 0, content: note("a.md", "Edited here.") });
      const pushed = await pushUnlocked(cache, deps());
      expect(pushed.restored).toEqual([{ id, revision: 3 }]);
      expect(await serverText(id)).toBe(note("a.md", "Edited here.", 2));
      // The text this machine had before the delete stays in the trash for its 30 days (section 9, "Deletes").
      expect(cache.trash(id)).toMatchObject({ item: { revision: 1 } });
      expect(cache.trashIds()).toEqual([id]);
    } finally {
      await stop();
    }
  });

  it("a 409: the note changed on the server after its delete, so it is not brought back; the entry stays and nothing else is made", async () => {
    await start();
    try {
      const { cache, id } = await trashed();
      // Another device puts the note back before this command's push arrives.
      api.setOverride(async (request) => {
        if (request.method === "PUT") await api.restore(VAULT_1, id, note("a.md", "Back elsewhere."));
        return undefined;
      });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome).toEqual({ kind: "changed", revision: 3 });
      // The entry stays, as the brief says; the cache holds the item as it is now.
      expect(cache.trash(id)).not.toBeNull();
      expect(cache.item(id)).toMatchObject({ kind: "live", item: { revision: 3 } });
      expect(cache.accepted(id)).toBeNull();
      expect(await serverText(id)).toBe(note("a.md", "Back elsewhere.", 2));
      expect(cache.state().outbox).toEqual([]);
      expect(api.state.vaults.get(VAULT_1)!.items.size).toBe(1);
      // The next command with the key takes the server's version. The trash copy stays: the note is back already.
      await verifyUnlocked(cache, account, { now: () => NOW });
      expect(cache.accepted(id)).toMatchObject({ revision: 3 });
      expect(cache.trash(id)).not.toBeNull();
    } finally {
      await stop();
    }
  });

  it("no entry for the id: it is not in the trash, and nothing is sent", async () => {
    await start();
    try {
      const cache = new VaultCache(VAULT_1);
      expect(await restoreTrashed(cache, account, itemId(9), { now: () => NOW })).toEqual({ kind: "missing" });
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a tombstone the server reports without a revision: nothing is sent, and the entry stays", async () => {
    await start();
    try {
      const { cache, id } = await trashed();
      // An answer outside the contract, as the cache would hold it: the tombstone at revision 0.
      cache.saveItem({ id, revision: 0, seq: 3, deleted: true, enc_version: 1, size_bytes: 0, created_at: "c", updated_at: "u", dek_wrapped: null, blob: null });
      expect(await restoreTrashed(cache, account, id, { now: () => NOW })).toEqual({ kind: "no-revision" });
      expect(pushes()).toEqual([]);
      expect(cache.trash(id)).not.toBeNull();
    } finally {
      await stop();
    }
  });

  it("a tombstone the server reports without a revision: nothing is sent, the entry stays, and the note is marked", async () => {
    await start();
    try {
      const { cache, id } = await trashed();
      // An answer outside the contract, as the cache would hold it: the tombstone at revision 0.
      cache.saveItem({ id, revision: 0, seq: 3, deleted: true, enc_version: 1, size_bytes: 0, created_at: "c", updated_at: "u", dek_wrapped: null, blob: null });
      expect(await restoreTrashed(cache, account, id, { now: () => NOW })).toEqual({ kind: "no-revision" });
      expect(pushes()).toEqual([]);
      // A restore from the trash is a replace too: "with 0 or no revision it sends nothing and marks the note."
      expect(cache.state().marks).toEqual({ [id]: ["no-revision-to-replace"] });
    } finally {
      await stop();
    }
  });

  it("a note whose next version would be over the limit is not brought back (rule 5): nothing is sent, and it stays in the trash", async () => {
    await start();
    try {
      // The note fills the limit exactly with count 9: brought back, the count has one more digit.
      const { cache, id } = await trashed(atItemLimit(note("a.md", "Nine.\n", 9), "a.md"));
      const outcome = await restoreTrashed(cache, account, id, deps());
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.message).toMatch(/^The note is over the limit of 10485760 bytes once saved again with its next save count \(10485761 bytes\), so it was not brought back\. /);
        expect(outcome.message).toContain("stays in the trash");
      }
      expect(pushes()).toEqual([]);
      expect(cache.trash(id)).not.toBeNull();
      expect(cache.state().outbox).toEqual([]);
    } finally {
      await stop();
    }
  }, 60_000);

  it("when the server cannot be reached the entry stays, to be brought back later", async () => {
    await start();
    try {
      const { cache, id } = await trashed();
      api.setOverride((request) => (request.method === "PUT" ? { status: 0, drop: true } : undefined));
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome.kind).toBe("failed");
      expect(cache.trash(id)).not.toBeNull();
      expect(cache.state().outbox).toEqual([]);
      api.setOverride(() => undefined);
      expect(await restoreTrashed(cache, account, id, { now: () => NOW })).toEqual({ kind: "back", path: "a.md", revision: 3 });
    } finally {
      await stop();
    }
  });

  it("a restore whose push gets 404 item_not_found: the copy stays in the trash, and the next restore brings the note back as a new item", async () => {
    await start();
    try {
      const { cache, id } = await trashed();
      // The server holds no row for the id any more.
      api.state.vaults.get(VAULT_1)!.items.delete(id);
      const outcome = await restoreTrashed(cache, account, id, deps());
      expect(outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("The server holds no item") });
      expect(pushes()).toEqual(["2"]);
      expect(cache.trash(id)).not.toBeNull();
      // The next run sends the version as a create: the note is back under its own id, as a new item.
      expect(await restoreTrashed(cache, account, id, deps())).toEqual({ kind: "back", path: "a.md", revision: 1 });
      expect(pushes()).toEqual(["2", "0"]);
      expect(await serverText(id)).toBe(note("a.md", "First.", 2));
    } finally {
      await stop();
    }
  });
});

describe("a restore from the trash (the fourth draft, section 9, Deletes)", () => {
  const COPY = "a (conflict copy 2026-12-17 143005 UTC).md";

  /** Opens the meta of the container the server holds for an item. */
  async function metaNameOf(id: string): Promise<string | null> {
    const item = serverItem(id);
    return (await openOwnerItem(Buffer.from(item.container!), b64urlDecode(item.dekWrapped!), account)).meta.name;
  }

  it("a restore whose path another live note has gets the next free path: ` 2` before `.md`, and ` 3` when that one is taken too", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 4));
      // After the delete, notes were made at that path and at its first free one, and this device pulled them.
      await api.seal(VAULT_1, note("a.md", "New at the path."), { id: itemId(2) });
      await api.seal(VAULT_1, note("a 2.md", "New at the next one."), { id: itemId(3) });
      await pullUnlocked(cache, { now: () => NOW });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome).toEqual({ kind: "back", path: "a 3.md", revision: 3 });
      expect(await serverText(id)).toBe("---\npath: a 3.md\ndx-save-count: 5\n---\nGone.\n");
      expect(await metaNameOf(id)).toBe("a 3.md");
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          ["a 2.md", "New at the next one.\n"],
          ["a 3.md", "Gone.\n"],
          ["a.md", "New at the path.\n"],
        ].sort(),
      );
      // A trash copy that comes back stays in the trash for the rest of its 30 days (section 9, "Deletes").
      expect(cache.trash(id)).not.toBeNull();
      expect(pushes()).toEqual(["2"]);
    } finally {
      await stop();
    }
  });

  it.each([
    [4, "a newer version"],
    [2, "a concurrent edit"],
  ] as const)("a restore when the live text of the id is the same text as the trash copy (count %s, %s): there is nothing to bring back, the live note stays and the copy stays in the trash", async (count, _name) => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 3));
      // Another device brought the note back with the same text, in another container: an answer of a text that did not change.
      await api.restore(VAULT_1, id, note("a.md", "Gone.", count), { saveCount: count });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome).toEqual({ kind: "same-text" });
      expect(pushes()).toEqual([]);
      expect(api.state.vaults.get(VAULT_1)!.items.size).toBe(1);
      expect(await serverText(id)).toBe(note("a.md", "Gone.", count));
      expect(cache.trash(id)).toMatchObject({ item: { revision: 1 } });
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body])).toEqual([["a.md", "Gone.\n"]]);
    } finally {
      await stop();
    }
  });

  it("a restore when the note is back already, because another device brought it back with a newer version: the trash copy does not replace it and becomes a conflict copy", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 3));
      await api.restore(VAULT_1, id, note("a.md", "Back elsewhere.", 4), { saveCount: 4 });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome).toMatchObject({ kind: "copied", path: COPY, revision: 1 });
      const copyId = (outcome as { id: string }).id;
      // The note is the other device's, untouched; the trash copy is a new item with the name of a conflict copy.
      expect(await serverText(id)).toBe(note("a.md", "Back elsewhere.", 4));
      expect(cache.accepted(id)).toMatchObject({ revision: 3 });
      expect(await serverText(copyId)).toBe(`---\npath: ${COPY}\ndx-save-count: 1\ndx-conflict-copy-of: ${id}\n---\nGone.\n`);
      // A trash copy that comes back stays in the trash for the rest of its 30 days (section 9, "Deletes").
      expect(cache.trash(id)).not.toBeNull();
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          [COPY, "Gone.\n"],
          ["a.md", "Back elsewhere.\n"],
        ].sort(),
      );
      // One request: the copy's create. Nothing was sent for the note itself.
      expect(pushes()).toEqual(["0"]);
    } finally {
      await stop();
    }
  });

  it("a restore when the note is back already through a version of a lower count (a concurrent edit): the same, the trash copy becomes a conflict copy", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 3));
      await api.restore(VAULT_1, id, note("a.md", "Their edit.", 2), { saveCount: 2 });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW });
      expect(outcome).toMatchObject({ kind: "copied", path: COPY, revision: 1 });
      expect(await serverText(id)).toBe(note("a.md", "Their edit.", 2));
      // A trash copy that comes back stays in the trash for the rest of its 30 days (section 9, "Deletes").
      expect(cache.trash(id)).not.toBeNull();
      expect(pushes()).toEqual(["0"]);
    } finally {
      await stop();
    }
  });

  it("a restore when the server holds a live version that cannot be read: the note is not back, nothing is copied, and the entry stays", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 3));
      await api.restore(VAULT_1, id, note("a.md", "No count.", 0), { saveCount: 0 });
      expect(await restoreTrashed(cache, account, id, { now: () => NOW })).toEqual({ kind: "changed", revision: 3 });
      expect(cache.trash(id)).not.toBeNull();
      expect(cache.state().outbox).toEqual([]);
      expect(pushes()).toEqual([]);
      expect(api.state.vaults.get(VAULT_1)!.items.size).toBe(1);
    } finally {
      await stop();
    }
  });

  it("with an edit of the same note waiting to put it back: the note comes back from the trash, and the edit becomes a conflict copy; it is never dropped", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 3));
      // The user edited the deleted note on this machine; the edit waits to put it back.
      await stageWrite(cache, account, { id, baseRevision: 2, content: note("a.md", "Gone.\nEdited here.", 4) });
      expect(cache.state().outbox).toMatchObject([{ id, state: "restore" }]);
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW, wait: async () => undefined });
      expect(outcome).toMatchObject({ kind: "back", path: "a.md", revision: 3, copy: { path: COPY } });
      expect(await serverText(id)).toBe(note("a.md", "Gone.", 4));
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          ["a.md", "Gone.\n"],
          [COPY, "Gone.\nEdited here.\n"],
        ].sort(),
      );
      expect(cache.state().outbox).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("with an edit of the same note waiting to put it back, the edit becomes a conflict copy: the note that comes back is marked, your edit is a conflict copy", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Gone.", 3));
      // The user edited the deleted note on this machine; the edit waits to put it back.
      await stageWrite(cache, account, { id, baseRevision: 2, content: note("a.md", "Gone.\nEdited here.", 4) });
      const outcome = await restoreTrashed(cache, account, id, { now: () => NOW, wait: async () => undefined });
      expect(outcome).toMatchObject({ kind: "back", copy: { path: COPY } });
      // The edit is never dropped: it is a conflict copy, and the note it was an edit of says so (section 9).
      expect(cache.state().marks).toEqual({ [id]: ["your-edit-is-a-conflict-copy"] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Gone.\n", marks: ["your-edit-is-a-conflict-copy"] });
    } finally {
      await stop();
    }
  });
});

describe("a deleted note and a refused version of it", () => {
  it("is ignored: the trash copy stays, nothing is sent, and the note is not shown", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      await pushUnlocked(cache, deps());
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      expect(cache.trash(itemId(1))).toMatchObject({ item: { revision: 2 } });

      // The server then holds a live version of the item that cannot be read: it has no save count.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Bad version.", 0), { saveCount: 0 });
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect(found).toMatchObject({ refused: [itemId(1)], ignored: [itemId(1)], aside: [], staged: [], unanswered: [] });
      expect(pushes()).toHaveLength(1);
      expect(cache.trash(itemId(1))).not.toBeNull();
      expect(cache.accepted(itemId(1))).toBeNull();
      expect(cache.refused(itemId(1))).toBeNull();
      expect((await buildIndex(cache, account)).notes).toEqual([]);
      expect(cache.state()).toMatchObject({ counts: { [itemId(1)]: 2 }, containers: {}, marks: {} });
    } finally {
      await stop();
    }
  });

  it("a good version that comes after brings the note back, and the trash copy stays for its 30 days", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "First.", 3));
      await api.restore(VAULT_1, id, note("a.md", "Back elsewhere.", 4), { saveCount: 4 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toMatchObject({ refused: [], ignored: [] });
      // The note is back on this device; the trash copy does not replace it and stays (section 9).
      expect(cache.trash(id)).not.toBeNull();
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Back elsewhere.\n");
    } finally {
      await stop();
    }
  });

  it("after its trash copy is gone, a note whose last synced state is a tombstone is still never pushed over: a refused version of it is ignored and the note is marked, not kept aside", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "First."));
      // Thirty days passed, and the trash copy is gone; the note is still one this machine synced and saw deleted.
      cache.removeTrash(id);
      await api.restore(VAULT_1, id, note("a.md", "Bad version.", 0), { saveCount: 0 });
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect([found.refused, found.ignored, found.aside, cache.refusedIds()]).toEqual([[id], [id], [], []]);
      expect(cache.state().marks).toEqual({ [id]: ["refused-version-ignored"] });
      expect((await buildIndex(cache, account)).notes).toEqual([]);
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("an edit waiting to put the note back goes over a refused live version under its own id: no copy, and the trash entry goes", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      // Before the push, the server holds a live version again, one that cannot be read: its save count is 0, which is not the form.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Bad version.", 0), { saveCount: 0 });
      const result = await pushUnlocked(cache, deps());
      expect(result.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: 4 }]);
      expect(result.conflictCopies).toEqual([]);
      expect(result.restored).toEqual([]);
      // The edit had count 2, one over the count seen: saved once more over the refused version, it counts 3 (section 9, the save count).
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 3));
      expect(pushes()).toEqual(["3"]);
      expect(cache.trash(itemId(1))).toBeNull();
      expect(cache.state().outbox).toEqual([]);
      expect(api.state.vaults.get(VAULT_1)!.items.size).toBe(1);
    } finally {
      await stop();
    }
  });
});

/**
 * The copy of a replaced version (format document, section 9, "When a version from the
 * server takes the note, nothing of the text the device had is dropped" and "Deletes").
 */
describe("the copy of a replaced version (section 9)", () => {
  const id = itemId(1);
  const COPY = "a (conflict copy 2026-12-17 143005 UTC).md";
  /** A trash one copy under its bound: the next copy does not fit. */
  const FULL: [string, { copies: number; bytes: number }][] = [
    ["its copies", { copies: 1, bytes: TRASH_MAX_BYTES }],
    ["its bytes", { copies: 1_000, bytes: 1 }],
  ];

  /** Brings a vault into a cache that holds item 1 as "First.", with the bounds of the trash given. */
  async function holding(limits?: { copies: number; bytes: number }): Promise<VaultCache> {
    await api.seal(VAULT_1, note("a.md", "First."), { id });
    const cache = new VaultCache(VAULT_1, undefined, limits);
    await pullUnlocked(cache, { now: () => NOW });
    await verifyUnlocked(cache, account, { now: () => NOW });
    return cache;
  }
  /** Another device saves the note with the count given. */
  const elsewhere = (body: string, count: number): Promise<unknown> => api.replace(VAULT_1, id, note("a.md", body, count), { saveCount: count });
  /** The device pulls and looks at what came, as a command with the key does. */
  async function arrived(cache: VaultCache): Promise<VerifyResult> {
    await pullUnlocked(cache, { now: () => NOW });
    return verifyUnlocked(cache, account, { now: () => NOW });
  }
  /** Why the trash holds what it holds for the item, the copy that came first first. */
  const copiesOf = (cache: VaultCache): string[] => cache.trashCopies(id).map((copy) => copy.why);
  /** Puts one copy in the trash, past the bounds, of another note: the trash is full whatever its bound. */
  async function fill(cache: VaultCache): Promise<void> {
    await api.seal(VAULT_1, note("b.md", "Other."), { id: itemId(2) });
    await pullUnlocked(cache, { now: () => NOW });
    await verifyUnlocked(cache, account, { now: () => NOW });
    // Write the filler copy directly under a wider cache view so even bytes: 1 tests start filled.
    expect(new VaultCache(VAULT_1, undefined, { copies: 10, bytes: TRASH_MAX_BYTES }).addTrashCopy(cache.accepted(itemId(2))!, "delete", NOW)).toBe("written");
    expect(cache.trashIds()).toEqual([itemId(2)]);
  }

  it("a newer version with another text takes the note: the last version this machine synced goes to the trash first, as ciphertext, and the note is marked: an earlier text is in the trash", async () => {
    await start();
    try {
      const cache = await holding();
      const first = cache.accepted(id)!;
      await elsewhere("Second.", 2);
      expect(await arrived(cache)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["earlier-text-in-trash"] });
      // The copy is the container this machine synced, with the day it came; it is not the copy of a delete, and it opens.
      expect(cache.trashCopies(id)).toEqual([{ item: first, cameAt: NOW.toISOString(), why: "replaced" }]);
      expect(cache.trash(id)).toBeNull();
      expect((await readStoredItem(cache.trashCopies(id)[0]!.item, account))?.content).toBe(note("a.md", "First."));
      // Ciphertext only: the path and the body are in no file of the cache.
      for (const file of filesUnder(vaultDir(VAULT_1))) {
        expect(readFileSync(file).includes(Buffer.from("First.")), file).toBe(false);
        expect(readFileSync(file).includes(Buffer.from("a.md")), file).toBe(false);
      }
      expect(pushes()).toEqual([]);
      // The copy leaves 30 days from the day it came. The mark stays: it says what happened.
      await pullUnlocked(cache, { now: () => new Date(NOW.getTime() + 30 * DAY - 1) });
      expect(copiesOf(cache)).toEqual(["replaced"]);
      await pullUnlocked(cache, { now: () => new Date(NOW.getTime() + 30 * DAY + 1) });
      expect(copiesOf(cache)).toEqual([]);
      expect(cache.state().marks).toEqual({ [id]: ["earlier-text-in-trash"] });
    } finally {
      await stop();
    }
  });

  it("the same text in another container, the save count left out: nothing is replaced, so no trash copy and no mark", async () => {
    await start();
    try {
      const cache = await holding();
      // Another device answered a refused version with the text this device already has: the same text, with a count over any seen here.
      await elsewhere("First.", 5);
      expect(await arrived(cache)).toMatchObject({ stopped: [] });
      expect(cache.accepted(id)).toMatchObject({ revision: 2 });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "First.\n", marks: [] });
      expect([cache.trashCopies(id), cache.trashIds()]).toEqual([[], []]);
    } finally {
      await stop();
    }
  });

  it("with an edit of ours waiting: the edit becomes a conflict copy, the last version synced goes to the trash, and the note says both", async () => {
    await start();
    try {
      const cache = await holding();
      const first = cache.accepted(id)!;
      await stageWrite(cache, account, { id, baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      await elsewhere("Second.", 3);
      const pushed = await pushUnlocked(cache, deps());
      expect(pushed.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "changed" })]);
      expect(cache.trashCopies(id)).toEqual([{ item: first, cameAt: NOW.toISOString(), why: "replaced" }]);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["earlier-text-in-trash", "your-edit-is-a-conflict-copy"] });
    } finally {
      await stop();
    }
  });

  it("with an edit of ours whose text the server holds too: the version takes the note and the edit is dropped as the same text; nothing is replaced, so no trash copy", async () => {
    await start();
    try {
      const cache = await holding();
      await stageWrite(cache, account, { id, baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      await elsewhere("Edited here.", 5);
      const pushed = await pushUnlocked(cache, deps());
      expect([pushed.sameText, pushed.conflictCopies]).toEqual([1, []]);
      expect(cache.state().outbox).toEqual([]);
      // "The text a device shows for an id is its edit ... When the version from the server has the same text as the note had ... nothing is replaced."
      expect([cache.trashCopies(id), cache.state().marks]).toEqual([[], {}]);
    } finally {
      await stop();
    }
  });

  it.each(FULL)("when the trash is full (%s): the version does not take the note, the device keeps its text, nothing is sent, and the note is marked: the trash is full; the next run takes the version once the trash has room", async (_bound, limits) => {
    await start();
    try {
      const cache = await holding(limits);
      await fill(cache);
      await elsewhere("Second.", 2);
      // "When the trash cannot take that container and no copy of it is in the trash, the version from the server does not take the note: the device keeps the text it has, and the note is marked: the trash is full."
      expect(await arrived(cache)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [id] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "First.\n", marks: ["trash-full"] });
      expect(cache.accepted(id)).toMatchObject({ revision: 1 });
      expect(copiesOf(cache)).toEqual([]);
      expect(pushes()).toEqual([]);
      // The change is not forgotten: the cache holds it, and each run looks at it again.
      expect(cache.item(id)).toMatchObject({ kind: "live", item: { revision: 2 } });
      expect(await arrived(cache)).toMatchObject({ stopped: [id] });
      // Room in the trash: the copy is written, the version takes the note, and the mark of the full trash is gone. (With a bound of one byte no copy fits even then: that bound is asked about in cache.test.ts.)
      if (_bound === "its copies") {
        cache.removeTrash(itemId(2));
        expect(await verifyUnlocked(cache, account, { now: () => NOW })).toMatchObject({ stopped: [] });
        expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["earlier-text-in-trash"] });
        expect(copiesOf(cache)).toEqual(["replaced"]);
      }
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a copy of that container in the trash already: the rule goes on though the trash is full, and nothing is written again", async () => {
    await start();
    try {
      const cache = await holding({ copies: 1, bytes: TRASH_MAX_BYTES });
      const first = cache.accepted(id)!;
      expect(cache.addTrashCopy(first, "replaced", new Date(NOW.getTime() - 3_600_000))).toBe("written");
      await elsewhere("Second.", 2);
      expect(await arrived(cache)).toMatchObject({ stopped: [] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["earlier-text-in-trash"] });
      // One copy, the one that was there, with its own day.
      expect(cache.trashCopies(id)).toEqual([{ item: first, cameAt: new Date(NOW.getTime() - 3_600_000).toISOString(), why: "replaced" }]);
    } finally {
      await stop();
    }
  });

  it("after a delete no copy is made when the note comes back, and a full trash does not stop it: the copy of the delete is in the trash already", async () => {
    await start();
    try {
      const cache = await holding({ copies: 1, bytes: TRASH_MAX_BYTES });
      api.tombstone(VAULT_1, id);
      await pullUnlocked(cache, { now: () => NOW });
      expect(copiesOf(cache)).toEqual(["delete"]);
      await api.restore(VAULT_1, id, note("a.md", "Second.", 5), { saveCount: 5 });
      expect(await arrived(cache)).toMatchObject({ stopped: [] });
      // "no trash copy is made there: the device wrote the trash copy of that text at the delete"
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["back-after-delete"] });
      expect(copiesOf(cache)).toEqual(["delete"]);
    } finally {
      await stop();
    }
  });

  it.each([
    ["a newer", 5],
    ["a concurrent", 1],
  ] as const)("after a delete, with an edit of ours waiting, and %s version bringing the note back: the edit becomes a conflict copy, nothing is sent to the trash, and a full trash does not stop it", async (_kind, count) => {
    await start();
    try {
      const cache = await holding({ copies: 1, bytes: TRASH_MAX_BYTES });
      await stageWrite(cache, account, { id, baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      api.tombstone(VAULT_1, id);
      await pullUnlocked(cache, { now: () => NOW });
      await api.restore(VAULT_1, id, note("a.md", "Their edit.", count), { saveCount: count });
      const pushed = await pushUnlocked(cache, deps());
      // "While the trash copy is in the trash, the third rule does not wait for room in the trash there, and it sends nothing to the trash."
      expect(pushed.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "changed" })]);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["back-after-delete", "your-edit-is-a-conflict-copy"] });
      expect(copiesOf(cache)).toEqual(["delete"]);
    } finally {
      await stop();
    }
  });

  it("an edit of ours and a newer version, with a full trash: nothing is copied and nothing is sent for that note, the other notes still go, and the next push does it once the trash has room", async () => {
    await start();
    try {
      const cache = await holding({ copies: 1, bytes: TRASH_MAX_BYTES });
      await fill(cache);
      await stageWrite(cache, account, { id, baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      // Another note of this machine waits too.
      await api.seal(VAULT_1, note("c.md", "Third."), { id: itemId(3) });
      await arrived(cache);
      await stageWrite(cache, account, { id: itemId(3), baseRevision: 1, content: note("c.md", "Edited too.", 2) });
      await elsewhere("Second.", 3);
      const first = await pushUnlocked(cache, deps());
      // The rule that needs the trash copy is not carried out: no copy and no push for a.md. The other write is not that rule.
      expect([first.pushed.map((one) => one.id), first.conflictCopies, first.notCarried, first.waiting]).toEqual([[itemId(3)], [], [{ id, path: "a.md" }], 1]);
      expect(cache.state().outbox.map((entry) => [entry.id, entry.state])).toEqual([[id, "conflict"]]);
      expect(cache.state().marks).toEqual({ [id]: ["trash-full"] });
      expect(copiesOf(cache)).toEqual([]);
      expect(await serverText(id)).toBe(note("a.md", "Second.", 3));
      // The next push, with room in the trash: the text the note had is copied, the edit becomes a conflict copy, and nothing waits.
      cache.removeTrash(itemId(2));
      const next = await pushUnlocked(cache, deps());
      expect([next.conflictCopies, next.notCarried, next.waiting]).toEqual([[expect.objectContaining({ path: COPY, because: "changed" })], [], 0]);
      expect(copiesOf(cache)).toEqual(["replaced"]);
      expect(cache.state().marks).toEqual({ [id]: ["earlier-text-in-trash", "your-edit-is-a-conflict-copy"] });
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          [COPY, "Edited here.\n"],
          ["a.md", "Second.\n"],
          ["b.md", "Other.\n"],
          ["c.md", "Edited too.\n"],
        ].sort(),
      );
    } finally {
      await stop();
    }
  });

  it("an edit of ours meets a newer version in a 409 body, with a full trash: the push sends nothing more for that note, copies nothing, and keeps the entry as it was", async () => {
    await start();
    try {
      const cache = await holding({ copies: 1, bytes: TRASH_MAX_BYTES });
      await fill(cache);
      await stageWrite(cache, account, { id, baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      // Another device saves the note after this push pulled and before its PUT is answered.
      let raced = false;
      api.setOverride(async (request) => {
        if (request.method !== "PUT" || raced) return undefined;
        raced = true;
        await elsewhere("Second.", 3);
        return undefined;
      });
      const result = await pushUnlocked(cache, deps());
      expect([result.pushed, result.conflictCopies, result.notCarried]).toEqual([[], [], [{ id, path: "a.md" }]]);
      expect(pushes()).toEqual(["1"]);
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id, state: "pending", base_revision: 1 })]);
      expect(cache.state().marks).toEqual({ [id]: ["trash-full"] });
      expect(copiesOf(cache)).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a device away for 40 days: the copy of the delete stays 30 days from the day it comes to the trash, not from the day of the delete", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      const back = new Date(NOW.getTime() + 40 * DAY);
      api.tombstone(VAULT_1, id);
      await pullUnlocked(cache, { now: () => back });
      expect(cache.trashCopies(id)).toEqual([{ item: expect.objectContaining({ revision: 1 }), cameAt: back.toISOString(), why: "delete" }]);
      await pullUnlocked(cache, { now: () => new Date(back.getTime() + 30 * DAY - 1) });
      expect(copiesOf(cache)).toEqual(["delete"]);
      await pullUnlocked(cache, { now: () => new Date(back.getTime() + 30 * DAY + 1) });
      expect(copiesOf(cache)).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a tombstone's copy is stopped when the trash is full: the note stays accepted, marked trash-full, and is queued for re-read", async () => {
    await start();
    try {
      const cache = await holding({ copies: 1, bytes: 1 });
      api.tombstone(VAULT_1, id);
      await pullUnlocked(cache, { now: () => NOW });
      expect(copiesOf(cache)).toEqual([]);
      expect(cache.accepted(id)).not.toBeNull();
      expect((await buildIndex(cache, account)).noteAt("a.md")?.marks).toContain("trash-full");
      expect(cache.state().marks).toEqual({ [id]: ["trash-full"] });
    } finally {
      await stop();
    }
  });
});

describe("a hard link at a copy's path", () => {
  it("is not taken for the copy of this note: the copy written there is a file of its own, and the file it shared keeps its text", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md", "Other."), { id: itemId(2) });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      const firstHash = containerSha256(cache.accepted(itemId(1))!);
      // A well-formed copy of the OTHER note, outside the vault, hard-linked at this note's copy path.
      const outside = join(vaultDir(VAULT_1), "..", "outside-the-vault.json");
      const copyOfB = JSON.stringify({ item: cache.accepted(itemId(2)), came_at: NOW.toISOString(), why: "replaced" });
      writeFileSync(outside, copyOfB);
      mkdirSync(join(vaultDir(VAULT_1), "trash", itemId(1)), { recursive: true });
      const copyPath = join(vaultDir(VAULT_1), "trash", itemId(1), `${firstHash}.json`);
      linkSync(outside, copyPath);
      // Another device takes the note with another text: the pull needs a copy of "First." at that very path.
      await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n" });
      // The copy at the path is this note's own, it opens, and it shares nothing.
      const copy = cache.trashCopies(itemId(1))[0]!;
      expect(copy.why).toBe("replaced");
      expect(containerSha256(copy.item)).toBe(firstHash);
      expect((await readStoredItem(copy.item, account))?.content).toBe(note("a.md", "First."));
      expect(lstatSync(copyPath).nlink).toBe(1);
      // The file the name shared keeps the other note's copy, byte for byte.
      expect(readFileSync(outside, "utf8")).toBe(copyOfB);
    } finally {
      await stop();
    }
  });
});

describe("a file at a copy's path that is not a readable copy", () => {
  it("at the path of the copy a change needs: the copy is written over it, and the text the note had stays readable", async () => {
    await start();
    try {
      const id = itemId(1);
      await api.seal(VAULT_1, note("a.md", "First."), { id });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      // A version from the server takes the note: the copy of "First." is written, and "Second." is accepted.
      await api.replace(VAULT_1, id, note("a.md", "Second.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      const secondHash = containerSha256(cache.accepted(id)!);
      // A file that is not a copy stands at the path of the copy the NEXT change needs.
      writeFileSync(join(vaultDir(VAULT_1), "trash", id, `${secondHash}.json`), '{"item":{"id":"');
      await api.replace(VAULT_1, id, note("a.md", "Third.", 3), { saveCount: 3 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Third.\n" });
      // The copy of "Second." is there and opens; the copy of "First." beside it stays.
      const copies = cache.trashCopies(id);
      const second = copies.find((copy) => containerSha256(copy.item) === secondHash)!;
      expect(second.why).toBe("replaced");
      expect((await readStoredItem(second.item, account))?.content).toBe(note("a.md", "Second.", 2));
      expect(copies).toHaveLength(2);
    } finally {
      await stop();
    }
  });

  it("at the path of the copy a delete needs: the note is removed and its last text is still a copy in the trash", async () => {
    await start();
    try {
      const id = itemId(1);
      await api.seal(VAULT_1, note("a.md", "First."), { id });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      const firstHash = containerSha256(cache.accepted(id)!);
      mkdirSync(join(vaultDir(VAULT_1), "trash", id), { recursive: true });
      writeFileSync(join(vaultDir(VAULT_1), "trash", id, `${firstHash}.json`), '{"item":{"id":"');
      api.tombstone(VAULT_1, id);
      await pullUnlocked(cache, { now: () => NOW });
      // The note is gone from this machine, as the delete says.
      expect(cache.accepted(id)).toBeNull();
      expect(cache.item(id)).toMatchObject({ kind: "deleted" });
      // Its last text is a copy in the trash, and it opens.
      const copy = cache.trash(id)!;
      expect(copy.why).toBe("delete");
      expect(containerSha256(copy.item)).toBe(firstHash);
      expect((await readStoredItem(copy.item, account))?.content).toBe(note("a.md", "First."));
    } finally {
      await stop();
    }
  });

  it("a real copy whose mode is 000, with no change waiting: the next pull leaves it where it is", async () => {
    if (asRoot) return; // Root reads a file whatever its permissions: the copy would not be unreadable.
    await start();
    try {
      const id = itemId(1);
      await api.seal(VAULT_1, note("a.md", "First."), { id });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      await api.replace(VAULT_1, id, note("a.md", "Second.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      const copyPath = join(vaultDir(VAULT_1), "trash", id, `${containerSha256(cache.trashCopies(id)[0]!.item)}.json`);
      chmodSync(copyPath, 0o000);
      await pullUnlocked(cache, { now: () => NOW });
      expect(existsSync(copyPath), "the copy that could not be read just now stays in the trash").toBe(true);
    } finally {
      await stop();
    }
  });
});
