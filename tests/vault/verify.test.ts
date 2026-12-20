/**
 * The check (src/vault/sync.ts, `verifyUnlocked`): what a pull brought is not trusted
 * until the key has looked at it (the format document, section 9, "The save count"). A
 * refused version is never shown: with a version of this machine's own for the item, that
 * version goes back over it once per refused container; with none, it is kept aside.
 */
import { describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, utf8Decode } from "../../src/crypto/index.js";
import { CONTAINERS_KEPT, containerSha256, VaultCache, type VaultState, withContainer } from "../../src/vault/cache.js";
import { buildIndex } from "../../src/vault/index.js";
import { openVault } from "../../src/vault/service.js";
import { openEntry, pullVault, pullUnlocked, pushPulled, pushUnlocked, stageWrite, verifyUnlocked, type PushDependencies, type VerifyResult } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";
import { atItemLimit } from "./fixtures.js";

useIsolatedHome();

const NOW = new Date("2026-12-17T14:30:05Z");
/** The stamp the name of a conflict copy carries at NOW. */
const STAMP = "2026-12-17 143005 UTC";
const me = { pid: process.pid, alive: () => true };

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

/** A note with the save count in its front matter; null for a block without one. */
const note = (path: string, body = "Body.", count: number | null = 1): string => (count === null ? `---\npath: ${path}\n---\n${body}\n` : `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`);

/** The deps of a push that has the key: the account is already unlocked, the clock is fixed. */
const deps = (): PushDependencies => ({ unlock: async () => account, keyAtHand: true, now: () => NOW, wait: async () => undefined });

/** Brings the vault into a cache and runs the check, as a command with the key does. */
async function opened(): Promise<{ cache: VaultCache; found: VerifyResult }> {
  const cache = new VaultCache(VAULT_1);
  await pullUnlocked(cache);
  return { cache, found: await verifyUnlocked(cache, account) };
}

const serverItem = (id: string) => api.state.vaults.get(VAULT_1)!.items.get(id)!;
const serverVersion = (id: string): { container: Uint8Array; dekWrapped: string } => ({ container: new Uint8Array(serverItem(id).container!), dekWrapped: serverItem(id).dekWrapped! });
const hashOfServer = (id: string): string => containerSha256({ blob: serverItem(id).container!.toString("base64") })!;

/** The pushes the API saw, with the revision each named. */
const pushes = (): string[] => api.state.log.filter((request) => request.method === "PUT").map((request) => request.parts.find((part) => part.name === "expected_revision")?.value ?? "");

async function serverText(id: string): Promise<string | null> {
  const item = serverItem(id);
  if (!item || item.deleted) return null;
  return utf8Decode((await openOwnerItem(new Uint8Array(item.container!), b64urlDecode(item.dekWrapped!), account)).plaintext);
}

const state = (cache: VaultCache): Pick<VaultState, "counts" | "containers" | "marks" | "outbox"> => {
  const { counts, containers, marks, outbox } = cache.state();
  return { counts, containers, marks, outbox };
};

describe("what the check accepts", () => {
  it("a version the web's code sealed with dx-save-count passes: it becomes the accepted one, and its count is the highest", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First.", 3), { id: itemId(1) });
      const { cache, found } = await opened();
      expect(found).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 1, blob: serverItem(itemId(1)).container!.toString("base64") });
      expect(cache.refusedIds()).toEqual([]);
      expect(state(cache).counts).toEqual({ [itemId(1)]: 3 });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ id: itemId(1), body: "First.\n", refused: false });
    } finally {
      await stop();
    }
  });

  it("the same container handed back at another revision is a replay: it is not a change, the note is marked, and the revision is remembered", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First.", 3), { id: itemId(1) });
      const { cache } = await opened();
      const first = hashOfServer(itemId(1));
      api.handBack(VAULT_1, itemId(1));
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      // The accepted version is the same container, at the revision the server reports now: the next push uses it without a 409.
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 2, blob: serverItem(itemId(1)).container!.toString("base64") });
      expect(state(cache)).toEqual({ counts: { [itemId(1)]: 3 }, containers: { [itemId(1)]: [first] }, marks: { [itemId(1)]: ["replayed-version"] }, outbox: [] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "First.\n", revision: 2, marks: ["replayed-version"] });
      expect(pushes()).toEqual([]);
      // The next edit goes out on that revision.
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 2, content: note("a.md", "Second.", 4) });
      expect((await pushPulled(cache, deps(), [itemId(1)])).pushed).toEqual([{ id: itemId(1), revision: 3 }]);
      expect(pushes()).toEqual(["2"]);
    } finally {
      await stop();
    }
  });

  it("the same container handed back at another revision is a replay: the note keeps its count", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First.", 3), { id: itemId(1) });
      const { cache } = await opened();
      api.handBack(VAULT_1, itemId(1));
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      expect(state(cache).counts).toEqual({ [itemId(1)]: 3 });
    } finally {
      await stop();
    }
  });

  it("a new version with a higher count is accepted: it replaces the accepted one, the count follows, and the text the device had goes to the trash, marked", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      const first = cache.accepted(itemId(1))!;
      await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 5), { saveCount: 5 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 2 });
      expect(state(cache).counts).toEqual({ [itemId(1)]: 5 });
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Second.\n");
      // Nothing of the text the device had is dropped (section 9): the container of the last version it synced is in the trash, and the note is marked.
      expect(cache.trashCopies(itemId(1))).toEqual([{ item: first, cameAt: NOW.toISOString(), why: "replaced" }]);
      expect((await buildIndex(cache, account)).noteAt("a.md")?.marks).toEqual(["earlier-text-in-trash"]);
    } finally {
      await stop();
    }
  });
});

describe("what the state remembers of an item", () => {
  it("the list of containers holds the container with the highest count, the ones this machine pushed and the server took, the refused ones it answered, and the one it had before a delete", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      const first = hashOfServer(itemId(1));
      expect(cache.state().containers).toEqual({ [itemId(1)]: [first] });
      // This machine's edit, pushed and taken.
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      await pushPulled(cache, deps());
      const second = hashOfServer(itemId(1));
      expect(cache.state().containers[itemId(1)]).toEqual([first, second]);
      expect(cache.state().marks).toEqual({});
      // A refused version (a count in another form), answered with this machine's own.
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
      await pullUnlocked(cache);
      const refused = hashOfServer(itemId(1));
      expect((await verifyUnlocked(cache, account)).staged).toHaveLength(1);
      // The mark is on the note from the moment the answer is staged.
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["refused-version"] });
      expect((await buildIndex(cache, account)).noteAt("a.md")?.marks).toEqual(["refused-version"]);
      const pushed = await pushPulled(cache, deps(), [itemId(1)]);
      expect(pushed.pushed.map((taken) => taken.id)).toEqual([itemId(1)]);
      const answer = containerSha256(cache.accepted(itemId(1))!);
      expect(cache.state().containers[itemId(1)]).toEqual([first, second, refused, answer]);
      // A delete: the container this machine had before it stays in the list.
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache);
      expect(cache.state().containers[itemId(1)]).toEqual([first, second, refused, answer]);
      expect(containerSha256(cache.trash(itemId(1))!.item)).toBe(answer);
    } finally {
      await stop();
    }
  });
});

describe("a replay", () => {
  /** An old container of the item, one this device synced and that is no longer the accepted one. */
  async function syncedThenMovedOn(): Promise<{ cache: VaultCache; old: { container: Uint8Array; dekWrapped: string } }> {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    const { cache } = await opened();
    const old = serverVersion(itemId(1));
    await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
    await pushPulled(cache, deps(), [itemId(1)]);
    return { cache, old };
  }

  it("an old container the device synced, handed back at a new revision: nothing changes, the note is marked, nothing is sent, and the next push uses that revision", async () => {
    await start();
    try {
      const { cache, old } = await syncedThenMovedOn();
      const accepted = cache.accepted(itemId(1));
      api.handBack(VAULT_1, itemId(1), old);
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      // Ours is still the note: the old text was never shown, and nothing went back over it.
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", revision: 3, marks: ["replayed-version"] });
      expect(cache.accepted(itemId(1))).toMatchObject({ blob: accepted!.blob, revision: 3 });
      expect(pushes()).toEqual(["1"]);
      expect(cache.state().containers[itemId(1)]).toHaveLength(2);
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 3, content: note("a.md", "Third.", 3) });
      expect((await pushPulled(cache, deps(), [itemId(1)])).pushed).toEqual([{ id: itemId(1), revision: 4 }]);
      expect(pushes()).toEqual(["1", "3"]);
    } finally {
      await stop();
    }
  });

  it("with an edit of ours waiting: the entry takes the replay's revision as its base and is sent on it, as the edit it is, with no 409 and no copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      // The server hands the version the edit started from back at a new revision.
      api.handBack(VAULT_1, itemId(1));
      const pulled = await pullVault(VAULT_1, me, { keyAtHand: async () => account, now: () => NOW });
      // The pull alone, which has no key, saw the revision move and called it a conflict; the check knew the container.
      expect(pulled.conflicts).toBe(1);
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "pending", base_revision: 2 })]);
      const pushed = await pushPulled(cache, deps(), [itemId(1)]);
      expect([pushed.pushed, pushed.conflictCopies]).toEqual([[{ id: itemId(1), revision: 3 }], []]);
      expect(pushes()).toEqual(["2"]);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["replayed-version"] });
    } finally {
      await stop();
    }
  });

  it("an edit made over a delete, and the server makes the item live with the container this device had: that is no change, the edit is still sent on that revision, and the note is back with it", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      const before = serverVersion(itemId(1));
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      // Deleted on another device: the edit puts the note back.
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache);
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore" })]);
      // Then the server brings the item back with the container this device had before the delete.
      api.handBack(VAULT_1, itemId(1), before);
      const pulled = await pullVault(VAULT_1, me, { keyAtHand: async () => account, now: () => NOW });
      expect(pulled.conflicts).toBe(1);
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 3 })]);
      const pushed = await pushPulled(cache, deps(), [itemId(1)]);
      expect([pushed.pushed, pushed.restored, pushed.conflictCopies]).toEqual([[{ id: itemId(1), revision: 4 }], [{ id: itemId(1), revision: 4 }], []]);
      expect(pushes()).toEqual(["3"]);
      // The edit was made here after the delete and puts the note back: the note is marked so (section 9), next to the mark of the replay.
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["replayed-version", "edited-here-after-delete-elsewhere"] });
    } finally {
      await stop();
    }
  });

  it("met in a 409 body while an edit of ours is sent: the entry takes the replay's revision and is sent again on it, at once", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      // No pull in between: the push learns of the new revision from the 409 answer.
      api.handBack(VAULT_1, itemId(1));
      const pushed = await pushPulled(cache, deps(), [itemId(1)]);
      expect([pushed.pushed, pushed.conflictCopies, pushed.failure]).toEqual([[{ id: itemId(1), revision: 3 }], [], undefined]);
      // The edit goes out as it was, on the replay's revision: its own count, and no 409 for the push to stop at.
      expect(pushes()).toEqual(["1", "2"]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Second.", 2));
    } finally {
      await stop();
    }
  });
});

describe("what the check refuses", () => {
  /** The server hands item 1 back its next version in a container sealed elsewhere, with a meta that is not a note's (section 3); the item it was sealed for is gone. */
  const foreignVersion = async (meta: { mime?: string; kind?: "text" | "binary" }): Promise<void> => {
    const elsewhere = await api.seal(VAULT_1, note("a.md", "Not a note.", 3), { id: itemId(90), meta, saveCount: 3 });
    api.state.vaults.get(VAULT_1)!.items.delete(itemId(90));
    api.handBack(VAULT_1, itemId(1), { container: new Uint8Array(elsewhere.container!), dekWrapped: elsewhere.dekWrapped! });
  };

  /** Each makes the server hold a refused version of item 1, whose accepted version here is revision 2 with count 2. */
  /** Each row: what makes the server hold a version of item 1 that cannot be read, whose accepted version here is revision 2 with count 2. Handed back after it was answered, it gets nothing. */
  const refused: [string, () => Promise<unknown>][] = [
    ["a missing count", () => api.replace(VAULT_1, itemId(1), note("a.md", "No count.", null), { saveCount: null })],
    ["a count in another form", () => api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null })],
    ["a count over the largest one", () => api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 9007199254740992\n---\nToo large.\n", { saveCount: null })],
    [
      "a version that does not open",
      async () => {
        await api.replace(VAULT_1, itemId(1), note("a.md", "Damaged.", 3), { saveCount: 3 });
        const bytes = Buffer.from(serverItem(itemId(1)).container!);
        bytes[bytes.length - 1] ^= 0xff;
        serverItem(itemId(1)).container = bytes;
      },
    ],
    // Rule 4 looks at all three keys of the meta (section 3): a text container of another mime is not a note either.
    ["a version whose meta has the mime text/plain", () => foreignVersion({ mime: "text/plain" })],
    ["a version whose meta has the mime application/json", () => foreignVersion({ mime: "application/json" })],
    ["a version whose kind is binary", () => foreignVersion({ mime: "application/octet-stream", kind: "binary" })],
  ];

  it.each(refused)("%s: refused, our version stays, and it is pushed back once with the next count", async (_name, makeBad) => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      await pushUnlocked(cache, deps());
      expect(state(cache).counts).toEqual({ [itemId(1)]: 2 });

      await makeBad();
      const bad = serverVersion(itemId(1));
      const badRevision = serverItem(itemId(1)).revision;
      const badHash = hashOfServer(itemId(1));
      await pullUnlocked(cache);
      const found = await verifyUnlocked(cache, account);
      expect(found).toEqual({ refused: [itemId(1)], aside: [], staged: [{ id: itemId(1), path: "a.md" }], unanswered: [], ignored: [], stopped: [] });
      // Our version is what the index shows; nothing of the refused one.
      const index = await buildIndex(cache, account);
      expect(index.notes.map((entry) => [entry.id, entry.path, entry.body, entry.revision])).toEqual([[itemId(1), "a.md", "Second.\n", 2]]);
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 2 });
      // The push-back waits in the outbox: our text, sealed again with the next count, on the refused version's revision.
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: badRevision, save_count: 3, answers: [badHash] })]);
      expect(pushes()).toHaveLength(1);

      const pushed = await pushPulled(cache, deps());
      expect(pushed.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: badRevision + 1 }]);
      expect(pushed.restored).toEqual([]);
      expect(pushed.conflictCopies).toEqual([]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Second.", 3));
      expect(state(cache)).toEqual({ counts: { [itemId(1)]: 3 }, containers: { [itemId(1)]: expect.arrayContaining([badHash]) }, marks: { [itemId(1)]: ["refused-version"] }, outbox: [] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", revision: badRevision + 1 });

      // The server hands the same refused container back once more: it was answered, so nothing is sent again.
      api.handBack(VAULT_1, itemId(1), bad);
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [itemId(1)], aside: [], staged: [], unanswered: [itemId(1)], ignored: [], stopped: [] });
      expect(cache.state().outbox).toEqual([]);
      expect(pushes()).toHaveLength(2);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n" });
      expect(state(cache)).toEqual({ counts: { [itemId(1)]: 3 }, containers: { [itemId(1)]: expect.arrayContaining([badHash]) }, marks: { [itemId(1)]: ["refused-version"] }, outbox: [] });
    } finally {
      await stop();
    }
  });

  it("no version of our own: a version whose meta is not a note's is kept aside like any other refused one, and nothing is shown or sent", async () => {
    await start();
    try {
      const outside: [string, { mime: string; kind: "text" | "binary" }][] = [
        ["a.md", { mime: "text/plain", kind: "text" }],
        ["b.md", { mime: "application/json", kind: "text" }],
        ["c.md", { mime: "application/octet-stream", kind: "binary" }],
      ];
      for (const [position, [path, meta]] of outside.entries()) await api.seal(VAULT_1, note(path, "Not a note."), { id: itemId(position + 1), meta });
      const { cache, found } = await opened();
      const ids = outside.map((_, position) => itemId(position + 1));
      expect([found.refused, found.aside, found.staged, found.unanswered, found.ignored]).toEqual([ids, ids, [], [], []]);
      expect([cache.acceptedIds(), cache.refusedIds()]).toEqual([[], ids]);
      // Nothing of them is a note: not at its path, not under Unsorted/.
      const index = await buildIndex(cache, account);
      expect(index.notes).toEqual([]);
      expect(outside.map(([path]) => index.noteAt(path))).toEqual([null, null, null]);
      expect(pushes()).toEqual([]);
      expect(cache.state().outbox).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a version whose meta is not a note's, met in a 409 body: our edit goes back over it before any conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      const elsewhere = await api.seal(VAULT_1, note("a.md", "Plain text.", 3), { id: itemId(90), meta: { mime: "text/plain" }, saveCount: 3 });
      api.state.vaults.get(VAULT_1)!.items.delete(itemId(90));
      api.handBack(VAULT_1, itemId(1), { container: new Uint8Array(elsewhere.container!), dekWrapped: elsewhere.dekWrapped! });
      const result = await pushPulled(cache, deps());
      expect(result.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: 3 }]);
      expect([result.conflictCopies, result.sameText]).toEqual([[], 0]);
      // The edit had count 2, one over the count seen: saved once more over the refused version, it counts 3 (section 9, the save count).
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 3));
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Edited here.\n", marks: ["refused-version"] });
    } finally {
      await stop();
    }
  });

  it("no version of our own: the refused version is kept aside, nothing is sent, and it shows under Unsorted/<id>.md", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Good."), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md", "No count.", null), { id: itemId(2), saveCount: null });
      const { cache, found } = await opened();
      expect(found).toEqual({ refused: [itemId(2)], aside: [itemId(2)], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect(cache.acceptedIds()).toEqual([itemId(1)]);
      expect(cache.refusedIds()).toEqual([itemId(2)]);
      expect(cache.refused(itemId(2))).toMatchObject({ revision: 1 });
      const index = await buildIndex(cache, account);
      expect(index.noteAt("b.md")).toBeNull();
      expect(index.notes.map((entry) => [entry.id, entry.path, entry.refused, entry.marked, entry.unsorted])).toEqual([
        [itemId(1), "a.md", false, false, false],
        [itemId(2), `Unsorted/${itemId(2)}.md`, true, true, true],
      ]);
      expect(index.find("no count").map((found) => found.note.path)).toEqual([`Unsorted/${itemId(2)}.md`]);
      expect(pushes()).toEqual([]);
      expect(cache.state().outbox).toEqual([]);
      expect(state(cache)).toEqual({ counts: { [itemId(1)]: 1 }, containers: { [itemId(1)]: [hashOfServer(itemId(1))] }, marks: {}, outbox: [] });
    } finally {
      await stop();
    }
  });

  it("kept aside, then a good version comes: it is accepted, and the refused copy is gone", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "No count.", null), { id: itemId(1), saveCount: null });
      const { cache } = await opened();
      expect(cache.refusedIds()).toEqual([itemId(1)]);
      await api.replace(VAULT_1, itemId(1), note("a.md", "Fixed.", 1), { saveCount: 1 });
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect(cache.refusedIds()).toEqual([]);
      expect(cache.acceptedIds()).toEqual([itemId(1)]);
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Fixed.\n");
    } finally {
      await stop();
    }
  });

  it("a refused version the server reports without a revision to replace: nothing is sent, and the check says so", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
      // An answer outside the contract: a live item at revision 0.
      serverItem(itemId(1)).revision = 0;
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [itemId(1)], aside: [], staged: [], unanswered: [itemId(1)], ignored: [], stopped: [] });
      expect(cache.state().outbox).toEqual([]);
      expect(pushes()).toEqual([]);
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("First.\n");
    } finally {
      await stop();
    }
  });

  it("rule 5: a push-back whose version would be over the limit is neither staged nor sent; the check goes on, the note counts as met with nothing to send, and the vault is still read", async () => {
    await start();
    try {
      // The note fills the limit exactly with count 9: saved again, the count has one more digit.
      await api.seal(VAULT_1, atItemLimit(note("a.md", "Nine.\n", 9), "a.md"), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md", "Good."), { id: itemId(2) });
      const { cache, found } = await opened();
      expect(found.refused).toEqual([]);
      expect(cache.state().counts[itemId(1)]).toBe(9);
      // The server hands a version back that cannot be read.
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nOld.\n", { saveCount: null });
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [itemId(1)], aside: [], staged: [], unanswered: [itemId(1)], ignored: [], stopped: [] });
      expect(cache.state().outbox).toEqual([]);
      expect(pushes()).toEqual([]);
      // A read command is not stopped by it: the note is still this machine's version.
      const read = await openVault(VAULT_1, account, me);
      expect([read.repaired, read.index.noteAt("a.md")?.body.slice(0, 5), read.index.noteAt("a.md")?.saveCount]).toEqual([[], "Nine.", 9]);
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  }, 60_000);

  it("a version whose save count is in quotes is accepted, as the web's own reader accepts it: it is the note, and nothing is pushed over it", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      // Another device wrote the count in quotes: the web app's reader gives it count 2, and so does this one.
      // A client that refused it would push its own older version back over that edit.
      await api.replace(VAULT_1, itemId(1), `---\npath: a.md\ndx-save-count: "2"\nowner: Dana\n---\nQuoted.\n`, { saveCount: null });
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 2 });
      // The quoted count is the newer version: it took the note, and the text the note had is in the trash, marked.
      expect(state(cache)).toEqual({ counts: { [itemId(1)]: 2 }, containers: { [itemId(1)]: [expect.any(String), hashOfServer(itemId(1))] }, marks: { [itemId(1)]: ["earlier-text-in-trash"] }, outbox: [] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Quoted.\n", marks: ["earlier-text-in-trash"] });
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a refused version met while an edit of ours waits in conflict with the note we hold: the note goes back over it, never that edit, and the edit becomes a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "one\ntwo", 1), { id: itemId(1) });
      const { cache } = await opened();
      // We edit, away: the edit waits on the first text.
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "one\ntwo\nthree", 2) });
      // The server holds another text, written from the first one too: a concurrent edit. It is the note here, and our edit, which never saw it, waits in conflict with it.
      await api.replace(VAULT_1, itemId(1), note("a.md", "one\nOTHER", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      expect(cache.state().outbox[0]).toMatchObject({ id: itemId(1), state: "conflict" });
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("one\nOTHER\n");
      // Then the server holds a version that cannot be read.
      await api.replace(VAULT_1, itemId(1), note("a.md", "No count.", null), { saveCount: null });
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect(found.staged.map((back) => back.id)).toEqual([itemId(1)]);
      const result = await pushPulled(cache, deps());
      // The note we hold went back over the refused one. Our edit did not: it never started from that note, so it is a conflict copy.
      expect(await serverText(itemId(1))).toBe(note("a.md", "one\nOTHER", 3));
      const index = await buildIndex(cache, account);
      expect(index.noteAt("a.md")).toMatchObject({ body: "one\nOTHER\n" });
      expect(index.noteAt("a.md")?.marks).toEqual(expect.arrayContaining(["refused-version"]));
      expect(index.noteAt(`a (conflict copy ${STAMP}).md`)).toMatchObject({ body: "one\ntwo\nthree\n", conflictCopyOf: itemId(1) });
      expect(result.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: 4 }]);
      expect(cache.state().outbox).toEqual([]);
      // The note says what happened to it: the text it had first is in the trash, then "When the edit becomes a conflict copy, the note is marked: your edit is a conflict copy", and it met a refused version.
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["earlier-text-in-trash", "your-edit-is-a-conflict-copy", "refused-version"] });
    } finally {
      await stop();
    }
  });

  it("a refused version the server reports without a revision to replace: nothing is sent, the check says so, and the note is marked", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
      // An answer outside the contract: a live item at revision 0.
      serverItem(itemId(1)).revision = 0;
      await pullUnlocked(cache);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [itemId(1)], aside: [], staged: [], unanswered: [itemId(1)], ignored: [], stopped: [] });
      expect(pushes()).toEqual([]);
      // "A client sends one only when the revision the server reports is 1 or more; with 0 or no revision it sends nothing and marks the note."
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["no-revision-to-replace"] });
      expect((await buildIndex(cache, account)).noteAt("a.md")?.marks).toEqual(["no-revision-to-replace"]);
    } finally {
      await stop();
    }
  });

  it("a concurrent edit met in a 409 body, with an unpushed edit of ours, and the version is the one the edit started from: nothing changed for the edit (rule 2), it is saved once more and pushed over it, and no copy is made", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      // After this machine's last pull, the server holds the same text as our base, at the base's count, in another container.
      await api.replace(VAULT_1, itemId(1), note("a.md", "First.", 1), { saveCount: 1 });
      const otherHash = hashOfServer(itemId(1));
      const result = await pushPulled(cache, deps());
      expect([result.conflictCopies, result.sameText, result.pushedCopies]).toEqual([[], 0, []]);
      expect(result.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: 3, over: "concurrent" }]);
      // One over the highest of the count seen (1), the edit's (2) and that version's (1).
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 3));
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Edited here.\n");
      // The item itself was written to once over the other version: one PUT on the old revision, answered 409, then the answer on the revision the server reports.
      expect(pushes()).toEqual(["1", "2"]);
      expect(state(cache)).toMatchObject({ counts: { [itemId(1)]: 3 }, containers: { [itemId(1)]: expect.arrayContaining([otherHash]) }, marks: {}, outbox: [] });
    } finally {
      await stop();
    }
  });

  it("the push-back is a push like any other: when the server cannot be reached, the entry waits and a later push sends it", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
      const badHash = hashOfServer(itemId(1));
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      // The connection drops on every PUT.
      api.setOverride((request) => (request.method === "PUT" ? { status: 0, drop: true } : undefined));
      const dropped = await pushPulled(cache, deps());
      expect(dropped.repaired).toEqual([]);
      expect(dropped.failure).toMatch(/could not be reached|network|fetch|connect/i);
      expect(dropped.waiting).toBe(1);
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", answers: [badHash] })]);
      // The container this machine accepted is the only one remembered so far, and the note is marked from the moment the answer is staged.
      expect(state(cache).containers[itemId(1)]).toHaveLength(1);
      expect(state(cache).marks).toEqual({ [itemId(1)]: ["refused-version"] });
      api.setOverride(() => undefined);
      const later = await pushUnlocked(cache, deps());
      expect(later.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: 3 }]);
      expect(state(cache).containers[itemId(1)]).toContain(badHash);
      expect(state(cache).marks).toEqual({ [itemId(1)]: ["refused-version"] });
    } finally {
      await stop();
    }
  });
});

describe("the count of what this machine seals", () => {
  it("an answer is saved one over the highest of the count seen and the count of an edit this machine holds and has not pushed (section 9, the save count)", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First.", 5), { id: itemId(1) });
      const { cache } = await opened();
      expect(state(cache).counts).toEqual({ [itemId(1)]: 5 });
      // An edit of ours whose count is over any count this machine has seen, and that is not pushed.
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.", 7) });
      // The server holds a version that cannot be read: our text goes back over it, saved once more.
      await api.replace(VAULT_1, itemId(1), note("a.md", "No count.", null), { saveCount: null });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", save_count: 8, answers: [hashOfServer(itemId(1))] })]);
      await pushPulled(cache, deps());
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 8));
      expect(state(cache).counts).toEqual({ [itemId(1)]: 8 });
    } finally {
      await stop();
    }
  });

  it("stageWrite gives every version the highest count seen for the item, plus one: a missing or lower count in the text is raised", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First.", 4), { id: itemId(1) });
      const { cache } = await opened();
      const none = await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: "---\npath: a.md\n---\nNo count in the text.\n" });
      expect((await openEntry(none, account)).saveCount).toBe(5);
      expect(none.save_count).toBe(5);
      const low = await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Too low.", 2) });
      expect((await openEntry(low, account)).saveCount).toBe(5);
      // A new note counts 1, and a loose text gets the block a first save writes.
      const fresh = await stageWrite(cache, account, { id: itemId(7), baseRevision: 0, content: "# Loose\n" });
      expect((await openEntry(fresh, account))).toMatchObject({ path: `Unsorted/${itemId(7)}.md`, saveCount: 1 });
      // A front matter that names a path which is not valid: the note is filed under Unsorted, and its other keys stay.
      const odd = await stageWrite(cache, account, {
        id: itemId(8),
        baseRevision: 0,
        content: "---\npath: /leading.md\ntitle: Kept\ntags: [work]\nowner: Dana\n---\nBody.\n",
      });
      expect(await openEntry(odd, account)).toMatchObject({ path: `Unsorted/${itemId(8)}.md`, title: "Kept", titleIsSet: true, tags: ["work"], properties: { owner: "Dana" }, saveCount: 1, unsorted: true, body: "Body.\n" });
      expect(await serverText(itemId(7))).toBeNull();
    } finally {
      await stop();
    }
  });

  it("a restore entry whose count fell behind is sealed again, one over the highest count seen, before it goes out", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      // A higher count is synced and seen after the edit was staged, then the note is deleted on another device.
      await api.replace(VAULT_1, itemId(1), note("a.md", "Third.", 5), { saveCount: 5 });
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      expect(state(cache).counts).toEqual({ [itemId(1)]: 5 });
      await api.tombstone(VAULT_1, itemId(1));
      const result = await pushUnlocked(cache, deps());
      expect(result.restored).toEqual([{ id: itemId(1), revision: 4 }]);
      expect(result.repaired).toEqual([]);
      expect(await serverText(itemId(1))).toBe("---\npath: a.md\ndx-save-count: 6\n---\nEdited here.\n");
      expect(state(cache).counts).toEqual({ [itemId(1)]: 6 });
    } finally {
      await stop();
    }
  });
});

describe("where the check runs", () => {
  it("a pull needs no key: it stores what the server answered, and nothing is accepted until the check runs", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md", "No count.", null), { id: itemId(2), saveCount: null });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache);
      expect(cache.itemIds()).toEqual([itemId(1), itemId(2)]);
      expect(cache.acceptedIds()).toEqual([]);
      expect(cache.refusedIds()).toEqual([]);
      expect(state(cache).counts).toEqual({});
    } finally {
      await stop();
    }
  });

  it("the counts and the answered containers survive a new process: they are in state.json", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
      const badHash = hashOfServer(itemId(1));
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      await pushPulled(cache, deps());
      const later = new VaultCache(VAULT_1);
      expect(state(later)).toEqual({ counts: { [itemId(1)]: 2 }, containers: { [itemId(1)]: expect.arrayContaining([badHash]) }, marks: { [itemId(1)]: ["refused-version"] }, outbox: [] });
    } finally {
      await stop();
    }
  });

  it("a read command pushes in the one case: a refused version met with the key", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md", "Good."), { id: itemId(2) });
      const first = await openVault(VAULT_1, account, me);
      expect(first.repaired).toEqual([]);
      expect(first.index.noteAt("a.md")?.body).toBe("First.\n");
      expect(pushes()).toEqual([]);

      // A good change on the server: read, and nothing is sent.
      await api.replace(VAULT_1, itemId(2), note("b.md", "Second.", 2), { saveCount: 2 });
      const second = await openVault(VAULT_1, account, me);
      expect(second.repaired).toEqual([]);
      expect(second.index.noteAt("b.md")?.body).toBe("Second.\n");
      expect(pushes()).toEqual([]);

      // A refused version of a note this machine has a version of: ours goes back, in the same command.
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
      const third = await openVault(VAULT_1, account, me);
      expect(third.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: 3 }]);
      expect(pushes()).toEqual(["2"]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "First.", 2));
      expect(third.index.noteAt("a.md")).toMatchObject({ body: "First.\n", revision: 3 });
    } finally {
      await stop();
    }
  });
});

describe("a run that stopped between two saves of the check", () => {
  /** What such a run leaves: the accepted files are there, and the state has lost the counts of some of them. */
  const loseCounts = (cache: VaultCache, ...ids: string[]): void => {
    const held = cache.state();
    cache.saveState({ ...held, counts: Object.fromEntries(Object.entries(held.counts).filter(([id]) => !ids.includes(id))) });
  };

  it("an accepted file without its count in the state is checked again: the count is back, and nothing else happens", async () => {
    await start();
    try {
      for (const n of [1, 2, 3]) await api.seal(VAULT_1, note(`${n}.md`, `Note ${n}.`, 5), { id: itemId(n) });
      const { cache } = await opened();
      expect(state(cache).counts).toEqual({ [itemId(1)]: 5, [itemId(2)]: 5, [itemId(3)]: 5 });
      loseCounts(cache, itemId(2), itemId(3));
      expect(Object.keys(cache.state().counts)).toEqual([itemId(1)]);
      expect(await verifyUnlocked(cache, account)).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
      expect(state(cache).counts).toEqual({ [itemId(1)]: 5, [itemId(2)]: 5, [itemId(3)]: 5 });
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("after such a stop, an older version the server hands back at a new revision is a concurrent edit, not a replay: the recovered count is still the highest seen", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Third.", 3), { id: itemId(1) });
      const { cache } = await opened();
      loseCounts(cache, itemId(1));
      await api.replace(VAULT_1, itemId(1), note("a.md", "An old version.", 1), { saveCount: 1 });
      await pullUnlocked(cache);
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect(found.staged).toEqual([{ id: itemId(1), path: "a.md", copy: { id: expect.stringMatching(/^[0-9a-f-]{36}$/), path: "a (conflict copy 2026-12-17 143005 UTC).md", kept: false } }]);
      expect([found.refused, found.aside, found.unanswered, found.ignored]).toEqual([[], [], [], []]);
      // Ours is still the note, and the push-back that waits carries a count one over the highest seen; the other text waits as a conflict copy.
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Third.\n");
      expect(cache.state().outbox).toEqual(expect.arrayContaining([expect.objectContaining({ id: itemId(1), state: "restore", save_count: 4 }), expect.objectContaining({ is_copy: true })]));
      expect(state(cache).counts).toEqual({ [itemId(1)]: 3 });
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });
});
