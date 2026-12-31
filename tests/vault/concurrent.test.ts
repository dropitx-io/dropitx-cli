/**
 * A concurrent edit (src/vault/sync.ts, the check; format document dbe1e3b, section 9,
 * "Versions that did not see each other"). Each device counts what it has seen, so a device
 * that was offline can write a version with a count of its own, lower than another device's
 * or equal to it in another container. A valid version in a container this device never
 * synced is never refused for its count, never dropped, and never replaces a text this
 * device holds.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, utf8Decode } from "../../src/crypto/index.js";
import { CONTAINERS_KEPT, containerSha256, type VaultState, VaultCache, withContainer } from "../../src/vault/cache.js";
import { buildIndex, readStoredItem } from "../../src/vault/index.js";
import { openEntry, pullUnlocked, pushPulled, pushUnlocked, stageWrite, verifyUnlocked, type PushDependencies, type VerifyResult } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";
import { atItemLimit } from "./fixtures.js";

const { home } = useIsolatedHome();

const NOW = new Date("2026-12-17T14:30:05Z");
const STAMP = "2026-12-17 143005 UTC";
/** The path of a conflict copy of `a.md` made at NOW. */
const COPY = `a (conflict copy ${STAMP}).md`;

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

/** Brings the vault into a cache and runs the check at the fixed clock, as a command with the key does. */
async function opened(): Promise<{ cache: VaultCache; found: VerifyResult }> {
  const cache = new VaultCache(VAULT_1);
  await pullUnlocked(cache, { now: () => NOW });
  return { cache, found: await verifyUnlocked(cache, account, { now: () => NOW }) };
}

const serverItem = (id: string) => api.state.vaults.get(VAULT_1)!.items.get(id)!;
const serverVersion = (id: string): { container: Uint8Array; dekWrapped: string } => ({ container: new Uint8Array(serverItem(id).container!), dekWrapped: serverItem(id).dekWrapped! });
const hashOfServer = (id: string): string => containerSha256({ blob: serverItem(id).container!.toString("base64") })!;
const hashOf = (version: { container: Uint8Array }): string => containerSha256({ blob: Buffer.from(version.container).toString("base64") })!;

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

const NOTHING: VerifyResult = { refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] };

/** Item 1 accepted here as "Second." with count 2 at revision 2, pushed by this machine. */
async function holdingSecond(): Promise<VaultCache> {
  await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
  const { cache } = await opened();
  await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
  await pushUnlocked(cache, deps());
  expect(state(cache).counts).toEqual({ [itemId(1)]: 2 });
  return cache;
}

describe("a concurrent edit on a note this device holds", () => {
  /** The three versions the third draft refused for their count: valid, in a container this device never synced, with a count lower than the highest, or equal to it in another container. */
  const rows: [string, string, number][] = [
    ["a lower count", "An old version.", 1],
    ["the same count with another text", "Another text.", 2],
  ];

  it.each(rows)("%s: a concurrent edit is never refused: our text stays, it is saved once more and pushed on the server's revision, and the other text becomes a conflict copy", async (_name, body, otherCount) => {
    await start();
    try {
      const cache = await holdingSecond();
      await api.replace(VAULT_1, itemId(1), note("a.md", body, otherCount), { saveCount: otherCount });
      const other = serverVersion(itemId(1));
      const otherRevision = serverItem(itemId(1)).revision;
      const otherHash = hashOfServer(itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      const copyId = found.staged[0]?.copy?.id as string;
      expect(found).toEqual({ ...NOTHING, staged: [{ id: itemId(1), path: "a.md", copy: { id: copyId, path: COPY, kept: false } }] });
      // Ours is still the note, marked; the other text is not shown as the note.
      const index = await buildIndex(cache, account);
      expect(index.notes.map((entry) => [entry.id, entry.path, entry.body, entry.revision, entry.marks])).toEqual([[itemId(1), "a.md", "Second.\n", 2, ["concurrent-edit"]]]);
      // Two entries wait: the copy of the other text, and our text sealed again with the next count on the other version's revision.
      expect(cache.state().outbox).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: copyId, state: "pending", base_revision: 0, is_copy: true, save_count: 1 }),
          expect.objectContaining({ id: itemId(1), state: "restore", base_revision: otherRevision, save_count: 3, answers: [otherHash] }),
        ]),
      );
      expect(cache.state().outbox).toHaveLength(2);
      expect(pushes()).toHaveLength(1);

      const pushed = await pushPulled(cache, deps(), [itemId(1)]);
      expect(pushed.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: otherRevision + 1, copy: { id: copyId, path: COPY } }]);
      expect(pushed.conflictCopies).toEqual([{ id: copyId, path: COPY, because: "concurrent" }]);
      expect(pushed.pushedCopies).toEqual([copyId]);
      expect(pushes()).toHaveLength(3);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Second.", 3));
      expect(await serverText(copyId)).toBe(`---\npath: ${COPY}\ndx-save-count: 1\ndx-conflict-copy-of: ${itemId(1)}\n---\n${body}\n`);
      // Both items are counted and remembered: the note, and the copy as a note of its own.
      expect(cache.state().counts).toEqual({ [itemId(1)]: 3, [copyId]: 1 });
      expect(cache.state().containers[itemId(1)]).toContain(otherHash);
      expect(cache.state().containers[copyId]).toHaveLength(1);
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["concurrent-edit"] });
      expect(cache.state().outbox).toEqual([]);
      // Every device ends with the same two notes: the note, and the other text as a conflict copy.
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          [COPY, `${body}\n`],
          ["a.md", "Second.\n"],
        ].sort(),
      );

      // The server hands the same container back once more: it is in the list of the id now, so it is a replay and nothing is sent.
      api.handBack(VAULT_1, itemId(1), other);
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      expect(cache.state().outbox).toEqual([]);
      expect(pushes()).toHaveLength(3);
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Second.\n");
    } finally {
      await stop();
    }
  });

  it("a container that left the list, the oldest of 128, is met as unknown: a concurrent edit, not a replay", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const { cache } = await opened();
      const first = serverVersion(itemId(1));
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Second.", 2) });
      await pushUnlocked(cache, deps());
      // 127 other containers were remembered since the first version's: a full list, and the first one's is the oldest.
      const hash = (n: number): string => n.toString(16).padStart(64, "0");
      cache.saveState({ ...cache.state(), containers: { ...cache.state().containers, [itemId(1)]: withContainer(cache.state().containers[itemId(1)], ...Array.from({ length: 127 }, (_, n) => hash(n + 100))) } });
      expect(cache.state().containers[itemId(1)]).toHaveLength(CONTAINERS_KEPT);
      expect(cache.state().containers[itemId(1)]).not.toContain(hashOf(first));
      api.handBack(VAULT_1, itemId(1), first);
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect(found.staged).toEqual([{ id: itemId(1), path: "a.md", copy: { id: expect.stringMatching(/^[0-9a-f-]{36}$/), path: COPY, kept: false } }]);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: ["concurrent-edit"] });
    } finally {
      await stop();
    }
  });

  it("the same count with the same text in another container: the version is this device's own text, so nothing is saved, no copy and no new mark, and only the revision is remembered", async () => {
    await start();
    try {
      const cache = await holdingSecond();
      // Another device answered a refused version with the text this device already has: the same text, in another container, at the same count.
      await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 2), { saveCount: 2 });
      const otherRevision = serverItem(itemId(1)).revision;
      const otherHash = hashOfServer(itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      // The note is this device's own container, at the revision the server reports; the other container is known, so it is a replay if it comes back.
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: otherRevision });
      expect(cache.accepted(itemId(1))?.blob).not.toBe(serverItem(itemId(1)).container!.toString("base64"));
      expect(state(cache)).toMatchObject({ counts: { [itemId(1)]: 2 }, marks: {}, outbox: [] });
      expect(cache.state().containers[itemId(1)]).toContain(otherHash);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Second.\n", marks: [] });
      expect(pushes()).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  it("a copy too large to sync is kept on this machine as a conflict copy; our text still stays and is pushed back", async () => {
    await start();
    try {
      const cache = await holdingSecond();
      await api.replace(VAULT_1, itemId(1), atItemLimit(note("a.md", "Edited elsewhere.\nSecond line.\n", 1), "a.md"), { saveCount: 1 });
      const otherRevision = serverItem(itemId(1)).revision;
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      const kept = { id: found.staged[0]?.copy?.id as string, path: COPY, kept: true };
      expect(found).toEqual({ ...NOTHING, staged: [{ id: itemId(1), path: "a.md", copy: kept }] });
      const pushed = await pushPulled(cache, deps(), [itemId(1)]);
      expect(pushed.failure).toBeUndefined();
      expect(pushed.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: otherRevision + 1, copy: { id: kept.id, path: COPY } }]);
      expect(pushed.kept).toEqual([{ id: kept.id, path: COPY, because: "concurrent" }]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Second.", 3));
      const shown = (await buildIndex(cache, account)).noteAt(COPY);
      expect(shown?.body.startsWith("Edited elsewhere.\nSecond line.")).toBe(true);
      expect(shown).toMatchObject({ id: kept.id, marks: ["kept-not-pushed"], kept: true });
    } finally {
      await stop();
    }
  }, 60_000);

  const BASE = "one\ntwo\nthree";

  it("with an unpushed edit of ours and a version of a lower count, on another line: our text keeps the note and is pushed over it, and the other text becomes a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", BASE, 5), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "ONE\ntwo\nthree", 6) });
      // A device that had seen less of the note saved a version with a count of its own, lower than this device's highest.
      await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo\nTHREE", 3), { saveCount: 3 });
      const otherRevision = serverItem(itemId(1)).revision;
      const otherHash = hashOfServer(itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      const copyId = found.staged[0]?.copy?.id as string;
      expect(found).toEqual({ ...NOTHING, staged: [{ id: itemId(1), path: "a.md", copy: { id: copyId, path: COPY, kept: false } }] });
      // Our text is still the note (section 9, "On a note this device holds, its own text stays"), marked; our edit waits as the answer, one over the highest of the counts seen.
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 1 });
      expect((await buildIndex(cache, account)).noteAt("a.md")?.marks).toEqual(["concurrent-edit"]);
      expect(cache.state().outbox).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: copyId, state: "pending", base_revision: 0, is_copy: true, save_count: 1 }),
          expect.objectContaining({ id: itemId(1), state: "restore", base_revision: otherRevision, save_count: 7, answers: [otherHash] }),
        ]),
      );
      const pushed = await pushPulled(cache, deps());
      expect(pushed.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: otherRevision + 1, copy: { id: copyId, path: COPY } }]);
      expect(pushed.conflictCopies).toEqual([{ id: copyId, path: COPY, because: "concurrent" }]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "ONE\ntwo\nthree", 7));
      expect(await serverText(copyId)).toBe(`---\npath: ${COPY}\ndx-save-count: 1\ndx-conflict-copy-of: ${itemId(1)}\n---\none\ntwo\nTHREE\n`);
      expect(state(cache)).toMatchObject({ counts: { [itemId(1)]: 7 }, marks: { [itemId(1)]: ["concurrent-edit"] }, outbox: [] });
      expect(cache.state().containers[itemId(1)]).toContain(otherHash);
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          [COPY, "one\ntwo\nTHREE\n"],
          ["a.md", "ONE\ntwo\nthree\n"],
        ].sort(),
      );
    } finally {
      await stop();
    }
  });

  it("with an unpushed edit of ours, and the other version written from an older text that had fewer lines: the lines our text has and that one lacks are not taken for deletions; our text keeps the note and the other becomes a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "one", 5), { id: itemId(1) });
      const { cache } = await opened();
      // The note grew by a line, twice: this device holds the third text.
      await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo", 6), { saveCount: 6 });
      await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo\nthree", 7), { saveCount: 7 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 3, content: note("a.md", "one\ntwo\nthree\nfour", 8) });
      // A bad server hands a version back that was written from the first text, by a device that had seen no more: a container this device never synced, with a line of its own and a lower count.
      const old = await api.seal(VAULT_1, note("a.md", "one\nother", 6), { id: itemId(90), meta: { id: itemId(1) }, saveCount: 6 });
      api.state.vaults.get(VAULT_1)!.items.delete(itemId(90));
      api.handBack(VAULT_1, itemId(1), { container: new Uint8Array(old.container!), dekWrapped: old.dekWrapped! });
      const pushed = await pushUnlocked(cache, deps());
      // No line this device held is gone: our text, with every line it had, keeps the note, and the other version is a conflict copy (section 9, "On a note this device holds, its own text stays").
      expect(pushed.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "concurrent" })]);
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          [COPY, "one\nother\n"],
          ["a.md", "one\ntwo\nthree\nfour\n"],
        ].sort(),
      );
    } finally {
      await stop();
    }
  });

  it("with an unpushed edit of ours on the same line: our text keeps the note and is pushed over it, and the other text becomes a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", BASE, 5), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "ONE\ntwo\nthree", 6) });
      await api.replace(VAULT_1, itemId(1), note("a.md", "FIRST\ntwo\nthree", 3), { saveCount: 3 });
      await pullUnlocked(cache, { now: () => NOW });
      await verifyUnlocked(cache, account, { now: () => NOW });
      const pushed = await pushPulled(cache, deps());
      expect(pushed.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "concurrent" })]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "ONE\ntwo\nthree", 7));
      expect((await buildIndex(cache, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
        [
          [COPY, "FIRST\ntwo\nthree\n"],
          ["a.md", "ONE\ntwo\nthree\n"],
        ].sort(),
      );
    } finally {
      await stop();
    }
  });
  it("with an unpushed edit of ours, and a concurrent version that has the text the edit started from: nothing changed for the edit, it is saved once more and pushed over, and no copy is made (rule 2)", async () => {
    await start();
    try {
      const cache = await holdingSecond();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 2, content: note("a.md", "Third.", 3) });
      // The server holds the text the edit started from, in another container and at a count this device has seen: an answer of another device.
      await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 1), { saveCount: 1 });
      const otherRevision = serverItem(itemId(1)).revision;
      const otherHash = hashOfServer(itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect(found).toEqual({ ...NOTHING, staged: [{ id: itemId(1), path: "a.md", over: "concurrent" }] });
      // The edit is the answer: one over the highest of the count seen (2), its own (3) and that version's (1).
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: otherRevision, save_count: 4, answers: [otherHash] })]);
      expect(state(cache).marks).toEqual({});
      const pushed = await pushPulled(cache, deps());
      expect(pushed.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: otherRevision + 1, over: "concurrent" }]);
      expect([pushed.conflictCopies, pushed.pushedCopies]).toEqual([[], []]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Third.", 4));
      expect(cache.state().counts).toEqual({ [itemId(1)]: 4 });
      // The container pushed over is remembered as answered.
      expect(cache.state().containers[itemId(1)]).toContain(otherHash);
    } finally {
      await stop();
    }
  });

  it("with an unpushed edit of ours, and a newer version that has the text the edit started from: the edit is saved once more, above the counts seen, its own and that version's, and pushed over; no copy is made (rule 2)", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "T0", 5), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "T1", 6) });
      // Another device answered a refused version with the first text: the same text, with a count over any this device has seen.
      await api.replace(VAULT_1, itemId(1), note("a.md", "T0", 7), { saveCount: 7 });
      const otherRevision = serverItem(itemId(1)).revision;
      const otherHash = hashOfServer(itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      expect(found).toEqual({ ...NOTHING, staged: [{ id: itemId(1), path: "a.md", over: "concurrent" }] });
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: otherRevision, save_count: 8, answers: [otherHash] })]);
      // The version from the server does not take the note: the edit is pushed over it.
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 1 });
      const pushed = await pushPulled(cache, deps());
      expect(pushed.repaired).toEqual([{ id: itemId(1), path: "a.md", revision: otherRevision + 1, over: "concurrent" }]);
      expect([pushed.conflictCopies, pushed.pushedCopies]).toEqual([[], []]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "T1", 8));
      expect(state(cache)).toMatchObject({ counts: { [itemId(1)]: 8 }, marks: {}, outbox: [] });
      expect(cache.state().containers[itemId(1)]).toContain(otherHash);
    } finally {
      await stop();
    }
  });
});

describe("a concurrent edit after a delete", () => {
  it("a valid version in a container this device never synced brings the note back: it counts on from its count, the trash copy stays, and an unpushed edit of ours becomes a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Base.", 3), { id: itemId(1) });
      const { cache } = await opened();
      const before = serverVersion(itemId(1));
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.", 4) });
      // Deleted on another device: this device learns of it, so its edit waits to put the note back.
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore" })]);
      expect(cache.trash(itemId(1))).not.toBeNull();
      // Then the note is put back there with a version of its own, counted from what that device had seen.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Their edit.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      // The version brought the note back: it is the note, the highest count is its count, and the trash copy is still there.
      expect(cache.accepted(itemId(1))).toMatchObject({ revision: 3 });
      expect(state(cache)).toMatchObject({ counts: { [itemId(1)]: 2 }, marks: { [itemId(1)]: ["back-after-delete"] } });
      expect(cache.state().containers[itemId(1)]).toContain(hashOf(before));
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["back-after-delete"] });
      expect(cache.trash(itemId(1))).not.toBeNull();
      // A conflict always makes a copy: the other version did not start from the one the edit did. Our edit becomes a conflict copy, and the server's version keeps the note.
      expect(cache.state().outbox[0]).toMatchObject({ id: itemId(1), state: "conflict", base_revision: 3 });
      expect(cache.state().outbox[0]?.base_blob).toBeUndefined();
      const pushed = await pushPulled(cache, deps());
      expect(pushed.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "changed" })]);
      expect(pushed.repaired).toEqual([]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Their edit.", 2));
      const copy = (await buildIndex(cache, account)).noteAt(COPY);
      expect(copy).toMatchObject({ body: "Edited here.\n", conflictCopyOf: itemId(1) });

      // The container this device had before the delete, handed back: it is in the list, so it is a replay, and it never brings that text back.
      api.handBack(VAULT_1, itemId(1), before);
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      expect((await buildIndex(cache, account)).noteAt("a.md")?.body).toBe("Their edit.\n");
      expect(cache.accepted(itemId(1))?.blob).not.toBe(Buffer.from(before.container).toString("base64"));
    } finally {
      await stop();
    }
  });

  it("with no edit of ours and no trash copy left: a valid version is the note again", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Base.", 3), { id: itemId(1) });
      const { cache } = await opened();
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      cache.removeTrash(itemId(1));
      // Another device's version, counted from less than this device had seen.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Their edit.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["back-after-delete"] });
      expect(state(cache).counts).toEqual({ [itemId(1)]: 2 });
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });
});

describe("the marks of a note that comes back after a delete (section 9)", () => {
  it("on a device that held the note and saw the tombstone, a newer version brings it back: the note is marked back after a delete", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Base.", 1), { id: itemId(1) });
      const { cache } = await opened();
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      expect(cache.trash(itemId(1))).not.toBeNull();
      // Another device brings the note back with a count over any this device has seen: a newer version.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Their edit.", 5), { saveCount: 5 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      // "When the last synced state on this device was a tombstone, this is how the note comes back, the note is then marked: back after a delete."
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["back-after-delete"] });
      expect(state(cache)).toMatchObject({ counts: { [itemId(1)]: 5 }, marks: { [itemId(1)]: ["back-after-delete"] }, outbox: [] });
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("on a device that never held the note and saw only its tombstone: the note is marked the same", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Base.", 1), { id: itemId(1) });
      api.tombstone(VAULT_1, itemId(1));
      const { cache } = await opened();
      expect(cache.trash(itemId(1))).toBeNull();
      expect(cache.item(itemId(1))).toMatchObject({ kind: "deleted" });
      // "... or it never held that text": the mark does not depend on a trash copy.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Their edit.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["back-after-delete"] });
      expect(cache.trash(itemId(1))).toBeNull();
    } finally {
      await stop();
    }
  });

  it("on a device that never saw the tombstone, the restored version is a newer version like any other: the note is not marked", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Base.", 1), { id: itemId(1) });
      const { cache } = await opened();
      // Deleted and brought back while this device was away: a pull shows an item once, at its latest revision.
      api.tombstone(VAULT_1, itemId(1));
      await api.restore(VAULT_1, itemId(1), note("a.md", "Their edit.", 2), { saveCount: 2 });
      await pullUnlocked(cache, { now: () => NOW });
      expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual(NOTHING);
      // Not "back after a delete": for this device an ordinary newer version took the note. The text it had is in the trash, as for any newer version, and that is the note's only mark.
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["earlier-text-in-trash"] });
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["earlier-text-in-trash"] });
    } finally {
      await stop();
    }
  });

  it("with an edit of ours made after the delete, and a newer version that brings the note back: the note comes back marked, the edit becomes a conflict copy, and the note says so", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "Base.", 1), { id: itemId(1) });
      const { cache } = await opened();
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.", 2) });
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(cache, { now: () => NOW });
      expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore" })]);
      // Another device brings the note back with a count over any this device has seen.
      await api.restore(VAULT_1, itemId(1), note("a.md", "Their edit.", 5), { saveCount: 5 });
      const pushed = await pushUnlocked(cache, deps());
      // The three rules of Conflicts hold for the edit, whatever the count: the version from the server keeps the note, and the edit is a conflict copy.
      expect(pushed.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "changed" })]);
      expect(pushed.restored).toEqual([]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Their edit.", 5));
      // "The note is marked: back after a delete", and: "When the edit becomes a conflict copy, the note is marked: your edit is a conflict copy."
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["back-after-delete", "your-edit-is-a-conflict-copy"] });
      expect((await buildIndex(cache, account)).noteAt("a.md")).toMatchObject({ body: "Their edit.\n", marks: ["back-after-delete", "your-edit-is-a-conflict-copy"] });
      expect((await buildIndex(cache, account)).noteAt(COPY)).toMatchObject({ body: "Edited here.\n", conflictCopyOf: itemId(1) });
    } finally {
      await stop();
    }
  });

  it("a concurrent edit that brings the note back, met at a revision of 0: nothing can be sent over it, and the note is marked", async () => {
    await start();
    try {
      const cache = await holdingSecond();
      await api.replace(VAULT_1, itemId(1), note("a.md", "An old version.", 1), { saveCount: 1 });
      // An answer outside the contract: the item at revision 0.
      serverItem(itemId(1)).revision = 0;
      await pullUnlocked(cache, { now: () => NOW });
      const found = await verifyUnlocked(cache, account, { now: () => NOW });
      // The other text is kept as a copy, but a replace goes out only from a revision of 1 or more: nothing is sent for the note.
      expect(found).toEqual({ ...NOTHING, unanswered: [itemId(1)] });
      expect(cache.state().outbox.map((entry) => [entry.is_copy === true, entry.state])).toEqual([[true, "pending"]]);
      expect(pushes()).toHaveLength(1);
      // "With 0 or no revision it sends nothing and marks the note."
      expect(cache.state().marks).toEqual({ [itemId(1)]: ["concurrent-edit", "no-revision-to-replace"] });
      expect((await buildIndex(cache, account)).noteAt("a.md")?.marks).toEqual(["concurrent-edit", "no-revision-to-replace"]);
    } finally {
      await stop();
    }
  });
});

/**
 * Two counterexamples the property test found (tests/vault/property.test.ts, run on 240
 * seeds), against the promise of format document section 9 that a device never drops or
 * replaces the text it holds. The document ruled on both (web main 0c4f041, L244 and L248):
 * a valid version in a container a device never synced, with a count over the highest the
 * device has seen, is newer and takes the note, and nothing of the text the device had is
 * dropped: the container of the last version it synced goes to the trash for its 30 days,
 * and the note is marked.
 *
 * The rules at work. Rule 3 (a valid version in an unknown container, with a count over the
 * highest the device has seen, is newer: it is the note) makes the count the only thing
 * that says which text is the newer one. Rules 1 and 4 (a refused version, and a concurrent
 * edit, have the device save its own text once more, with a count one higher than any it
 * has seen) raise that count while the text stays the same. And each device counts what it
 * has seen, so two texts written from one version can carry one count. In both roads a
 * device that was away takes a text for the note because its count is over its highest.
 *
 * So each story ends in the trash of the device that was away: its own line is in no note
 * there, and it is in the trash copy of the text the device had. Until the trash copy
 * existed (web main 0c4f041), these two were expected failures.
 */
describe("two counterexamples from the property test, each closed by the trash copy", () => {
  /** The bodies in the trash of a cache for item 1, the copy that came first first. */
  const trashed = async (cache: VaultCache): Promise<string[]> => {
    const out: string[] = [];
    for (const copy of cache.trashCopies(itemId(1))) out.push((await readStoredItem(copy.item, account))?.body ?? "(cannot be opened)");
    return out;
  };

  /**
   * The first road: a push-over raises the count of a text that did not change. A bad server
   * holds versions that cannot be read, and each device pushes its own text back over them,
   * saved once more (rules 1 and 4): its highest count rises while its text stays the same.
   * Rule 3 then has a device that was away take that text for the note, because its count is
   * over its highest. Seeds on the head of round 3: 52, 87, 99, 121.
   */
  it("a push-over's count, raised over versions a device never saw, outranks a newer text on a device that was away: that device takes the stale text for the note, and its own lines are in its trash", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "one\ntwo", 1), { id: itemId(1) });
      const a = new VaultCache(VAULT_1, join(home(), "a"));
      const b = new VaultCache(VAULT_1, join(home(), "b"));
      const sync = async (cache: VaultCache): Promise<void> => {
        await pullUnlocked(cache, { now: () => NOW });
        await verifyUnlocked(cache, account, { now: () => NOW });
        await pushUnlocked(cache, deps());
      };
      const bodies = async (cache: VaultCache): Promise<string[]> => (await buildIndex(cache, account)).notes.map((entry) => entry.body);
      await sync(a);
      await sync(b);
      // A bad server holds a version that cannot be read: each device pushes its text back over it, saved once more (rule 1), so its highest count rises while its text stays the same.
      await api.replace(VAULT_1, itemId(1), note("a.md", "No count.", null), { saveCount: null });
      await sync(a);
      await api.replace(VAULT_1, itemId(1), note("a.md", "No count.", null), { saveCount: null });
      await sync(b);
      // Another device adds a line: b takes it as the newer version (count 3 over its highest, 2).
      await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo\nthree", 3), { saveCount: 3 });
      await sync(b);
      expect(await bodies(b)).toEqual(["one\ntwo\nthree\n"]);
      expect(await trashed(b)).toEqual(["one\ntwo\n"]);
      // a, away since its push, meets a version written from the first text (count 2): a concurrent edit. Its own text stays, saved once more with the count 3 (rule 4).
      await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo\nsix", 2), { saveCount: 2 });
      await sync(a);
      // And once more over a version that cannot be read: a's text now counts 4, over b's highest.
      await api.replace(VAULT_1, itemId(1), note("a.md", "No count.", null), { saveCount: null });
      await sync(a);
      // b comes back. It takes a's text for the note, as the rules say (L244, L248), and the text it had, with its own line, is in its trash: the note is marked so.
      await sync(b);
      expect((await bodies(b)).sort()).toEqual(["one\ntwo\n", "one\ntwo\nsix\n"]);
      expect(await trashed(b)).toEqual(["one\ntwo\n", "one\ntwo\nthree\n"]);
      expect((await buildIndex(b, account)).noteAt("a.md")?.marks).toEqual(["refused-version", "earlier-text-in-trash"]);
    } finally {
      await stop();
    }
  });

  /**
   * The second road: two lineages of a note stand at one count, and one grows by honest
   * saves. Two texts are written from one version, so they carry one count; one of them is
   * saved again (rule 1: one higher), and rule 3 takes it as newer on a device that holds
   * the other and never saw it. That device's line is in its trash, in the copy of the text
   * it had. No device re-saves a text in this story: only honest saves. Seeds on the head
   * of round 3: 57, 174, 220.
   */
  it("two lineages of a note stand at one count and one grows by honest saves: rule 3 takes it as newer on a device that holds the other, and that device's own line is in its trash", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "one\ntwo", 1), { id: itemId(1) });
      const a = new VaultCache(VAULT_1, join(home(), "a"));
      const b = new VaultCache(VAULT_1, join(home(), "b"));
      const sync = async (cache: VaultCache): Promise<void> => {
        await pullUnlocked(cache, { now: () => NOW });
        await verifyUnlocked(cache, account, { now: () => NOW });
        await pushUnlocked(cache, deps());
      };
      const bodies = async (cache: VaultCache): Promise<string[]> => (await buildIndex(cache, account)).notes.map((entry) => entry.body);
      /** Another device saves the note from a text it names, with the count that follows from it: an honest save, never a re-save of the same text. */
      const elsewhere = (body: string, count: number): Promise<unknown> => api.replace(VAULT_1, itemId(1), note("a.md", body, count), { saveCount: count });
      await sync(a);
      await sync(b);
      // Another device writes X from the first text: count 2. a takes it and is away from now on.
      await elsewhere("one\ntwo\nX", 2);
      await sync(a);
      expect(await bodies(a)).toEqual(["one\ntwo\nX\n"]);
      // The server holds Y, written from the first text too: count 2 again, in another container. b takes it.
      await elsewhere("one\ntwo\nY", 2);
      await sync(b);
      // Y's lineage grows by one honest save: count 3.
      await elsewhere("one\ntwo\nY\nZ", 3);
      await sync(b);
      expect(await bodies(b)).toEqual(["one\ntwo\nY\nZ\n"]);
      // a comes back. It takes that text for the note, as the rules say (L244, L248), and X is in its trash: in the copy of the text a had.
      await sync(a);
      expect(await bodies(a)).toEqual(["one\ntwo\nY\nZ\n"]);
      expect(await trashed(a)).toEqual(["one\ntwo\n", "one\ntwo\nX\n"]);
      expect((await buildIndex(a, account)).noteAt("a.md")?.marks).toEqual(["earlier-text-in-trash"]);
    } finally {
      await stop();
    }
  });
});
