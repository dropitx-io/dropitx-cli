/**
 * The trash (src/vault/cache.ts, src/vault/sync.ts): the last version of a deleted note is
 * kept for 30 days as ciphertext, the user can bring the note back from there, and a
 * refused version of a deleted note is never pushed over (format document, section 9,
 * "Deletes").
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, utf8Decode } from "../../src/crypto/index.js";
import { VaultCache, vaultDir } from "../../src/vault/cache.js";
import { buildIndex } from "../../src/vault/index.js";
import { pullUnlocked, pushUnlocked, restoreTrashed, stageWrite, verifyUnlocked, type PushDependencies } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";
import { atItemLimit } from "./fixtures.js";

useIsolatedHome();

const NOW = new Date("2026-12-17T14:30:05Z");
const DAY = 24 * 60 * 60 * 1000;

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
  it("a tombstone moves the accepted version to trash/<id>.json with the tombstone's time; it is ciphertext, and the note is in no search", async () => {
    await start();
    try {
      const { cache, id } = await trashed(note("a.md", "Secret body."));
      expect(cache.trashIds()).toEqual([id]);
      expect(cache.trash(id)).toMatchObject({ item: { revision: 1 }, deletedAt: serverItem(id).updatedAt });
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

  it("a second tombstone for the item replaces the entry: the trash keeps the last container", async () => {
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

  it("at each pull an entry older than 30 days is gone, and one that is 30 days old to the minute stays", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md"), { id: itemId(2) });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      api.tombstone(VAULT_1, itemId(1));
      serverItem(itemId(1)).updatedAt = "2026-11-25T10:00:00.000Z";
      api.tombstone(VAULT_1, itemId(2));
      serverItem(itemId(2)).updatedAt = "2026-12-10T10:00:00.000Z";
      await pullUnlocked(cache, { now: () => new Date("2026-12-18T12:00:00.000Z") });
      expect(cache.trashIds()).toEqual([itemId(1), itemId(2)]);
      // A minute short of 30 days the first entry stays.
      await pullUnlocked(cache, { now: () => new Date("2026-12-25T09:59:59.000Z") });
      expect(cache.trashIds()).toEqual([itemId(1), itemId(2)]);
      // 30 days old to the minute it stays; a second older it is gone.
      await pullUnlocked(cache, { now: () => new Date("2026-12-25T10:00:00.000Z") });
      expect(cache.trashIds()).toEqual([itemId(1), itemId(2)]);
      await pullUnlocked(cache, { now: () => new Date("2026-12-25T10:00:01.000Z") });
      expect(cache.trashIds()).toEqual([itemId(2)]);
      await pullUnlocked(cache, { now: () => new Date("2027-01-09T10:00:00.000Z") });
      expect(cache.trashIds()).toEqual([itemId(2)]);
      await pullUnlocked(cache, { now: () => new Date("2027-01-09T10:00:01.000Z") });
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
      const came = Date.parse(cache.trash(id)!.deletedAt);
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
