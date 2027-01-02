/**
 * Push (src/vault/sync.ts): every write is staged in the outbox as a sealed container
 * before anything is sent; a write based on an old revision never overwrites the
 * server's item, and the local text becomes a conflict copy. The six cases of the
 * conflict path, the five limit answers, and the one retry after a 429.
 */
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, utf8Decode } from "../../src/crypto/index.js";
import { type PendingChange, VaultCache, vaultDir } from "../../src/vault/cache.js";
import { LockHeldError } from "../../src/vault/lock.js";
import { buildIndex } from "../../src/vault/index.js";
import { planSave } from "../../src/vault/service.js";
import { createVault, KEPT_NOTE_SENTENCE, type VaultClientError } from "../../src/vault/client.js";
import { openEntry, pullUnlocked, pushUnlocked, pushVault, stageWrite, verifyUnlocked, type PushDependencies, type PushResult } from "../../src/vault/sync.js";
import { type FakeApi, type FakeVaultItem, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { atItemLimit } from "./fixtures.js";
import { useIsolatedHome } from "../helpers.js";

useIsolatedHome();

const NOW = new Date("2026-12-17T14:30:05Z");
const STAMP = "2026-12-17 143005 UTC";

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

/** A note as a device that follows the format writes it: with its save count. */
const note = (path: string, body = "Body.", count = 1): string => `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;
const cache = () => new VaultCache(VAULT_1);

/** Stages a write of `content` for the item `id`, based on `baseRevision` (0 for a new note). */
async function stage(content: string, id: string, baseRevision: number, at = "2026-12-17T14:00:00.000Z"): Promise<PendingChange> {
  return stageWrite(cache(), account, { id, baseRevision, content }, { now: () => new Date(at) });
}

/** The deps of a push: the account is already unlocked, the clock is fixed, and the wait is recorded. */
function deps(extra: Partial<PushDependencies> = {}): PushDependencies {
  return { unlock: async () => account, keyAtHand: true, now: () => NOW, ...extra };
}

/** The text of an item the server holds, opened with the account key. */
async function serverText(id: string): Promise<string | null> {
  const item = api.state.vaults.get(VAULT_1)!.items.get(id);
  if (!item || item.deleted) return null;
  const opened = await openOwnerItem(new Uint8Array(item.container!), b64urlDecode(item.dekWrapped!), account);
  return utf8Decode(opened.plaintext);
}

const serverItem = (id: string): FakeVaultItem | undefined => api.state.vaults.get(VAULT_1)!.items.get(id);
const liveIds = () => [...api.state.vaults.get(VAULT_1)!.items.values()].filter((item) => !item.deleted).map((item) => item.id);
/** The pushes the API saw, with the revision each named. */
const pushes = (): string[] => api.state.log.filter((request) => request.method === "PUT").map((request) => request.parts.find((part) => part.name === "expected_revision")?.value ?? "");

/** Has `act` run once, on the first PUT the API receives and before it is answered: another device's move between this machine's pull and its push. */
const onFirstPut = (act: () => void | Promise<void>): void => {
  let done = false;
  api.setOverride(async (request) => {
    if (request.method !== "PUT" || done) return undefined;
    done = true;
    await act();
    return undefined;
  });
};

/** Brings the vault into a fresh cache and checks what the pull brought, as a command with the key does. */
async function pulled(): Promise<VaultCache> {
  const fresh = cache();
  await pullUnlocked(fresh);
  await verifyUnlocked(fresh, account);
  return fresh;
}

const summary = (result: PushResult) => ({ pushed: result.pushed, copies: result.conflictCopies, same: result.sameText, waiting: result.waiting, failure: result.failure });


describe("staging", () => {
  it("a write is sealed before anything is sent: the outbox holds a container, and the server saw nothing", async () => {
    await start();
    try {
      const entry = await stage(note("ideas/plan.md", "My plan."), itemId(5), 0);
      expect(Object.keys(entry)).toEqual(["id", "base_revision", "dek_wrapped", "blob", "has_id", "sealed_at", "state", "save_count"]);
      expect(entry).toMatchObject({ id: itemId(5), base_revision: 0, has_id: true, sealed_at: "2026-12-17T14:00:00.000Z", state: "pending" });
      expect(entry.dek_wrapped).toMatch(/^[A-Za-z0-9_-]{80}$/);
      expect(Buffer.from(entry.blob, "base64").subarray(0, 4).toString("latin1")).toBe("DXE1");
      expect(cache().state().outbox).toEqual([entry]);
      expect(api.state.log).toEqual([]);
      expect(JSON.stringify(cache().state())).not.toContain("ideas/plan.md");
    } finally {
      await stop();
    }
  });

  it("staging the same item again replaces its entry, so two saves in a row never conflict with each other", async () => {
    await start();
    try {
      await stage(note("a.md", "first"), itemId(5), 0);
      const second = await stage(note("a.md", "second"), itemId(5), 0, "2026-12-17T14:05:00.000Z");
      expect(cache().state().outbox).toEqual([second]);
    } finally {
      await stop();
    }
  });

  it("a note whose container would be over 10 MiB is refused before it is sealed", async () => {
    await start();
    try {
      const error = await stage(note("big.md", "x".repeat(10 * 1024 * 1024)), itemId(5), 0).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/over the limit of 10485760 bytes/);
      expect(cache().state().outbox).toEqual([]);
    } finally {
      await stop();
    }
  });
});

describe("push", () => {
  it("sends a pending entry with the revision it is based on, then the cache holds the item the server accepted and the entry is gone", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [{ id: itemId(1), revision: 2 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 2));
      expect(local.state().outbox).toEqual([]);
      const cached = local.item(itemId(1));
      expect(cached).toMatchObject({ kind: "live", item: { revision: 2 } });
      if (cached?.kind !== "live") throw new Error("live");
      const opened = await openOwnerItem(new Uint8Array(Buffer.from(cached.item.blob, "base64")), b64urlDecode(cached.item.dek_wrapped), account);
      expect(utf8Decode(opened.plaintext)).toBe(note("a.md", "Edited here.", 2));
      // Pull first, then one PUT: nothing else.
      expect(api.state.log.slice(-2).map((r) => `${r.method} ${r.path}`)).toEqual([`GET /api/vaults/${VAULT_1}/changes`, `PUT /api/vaults/${VAULT_1}/items/${itemId(1)}`]);
    } finally {
      await stop();
    }
  });

  it("pushes the outbox oldest first, and stops at the first failure keeping that entry and the ones after it", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0, "2026-12-17T14:00:00.000Z");
      await stage(note("two.md"), itemId(2), 0, "2026-12-17T14:01:00.000Z");
      await stage(note("three.md"), itemId(3), 0, "2026-12-17T14:02:00.000Z");
      // The second create is refused by the item limit.
      api.state.limits.itemLimit = 1;
      const result = await pushUnlocked(cache(), deps());
      expect(result.pushed.map((p) => p.id)).toEqual([itemId(1)]);
      expect(result.failure).toContain("1 of 1 items");
      expect(cache().state().outbox.map((e) => e.id)).toEqual([itemId(2), itemId(3)]);
      expect(api.state.log.filter((r) => r.method === "PUT").map((r) => r.path.slice(-12))).toEqual([itemId(1).slice(-12), itemId(2).slice(-12)]);
    } finally {
      await stop();
    }
  });

  it("with only one entry asked for, the others wait", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      await stage(note("two.md"), itemId(2), 0);
      const result = await pushUnlocked(cache(), deps(), [itemId(2)]);
      expect(result.pushed.map((p) => p.id)).toEqual([itemId(2)]);
      expect(cache().state().outbox.map((e) => e.id)).toEqual([itemId(1)]);
    } finally {
      await stop();
    }
  });

  it("pushVault runs under the lock of the vault folder", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      const me = { pid: process.pid, alive: () => true };
      const result = await pushVault(VAULT_1, me, deps());
      expect(result.pushed).toHaveLength(1);
      expect(readdirSync(vaultDir(VAULT_1)).filter((name) => name.startsWith("lock."))).toEqual([]);
      await stage(note("two.md"), itemId(2), 0);
      mkdirSync(vaultDir(VAULT_1), { recursive: true });
      writeFileSync(join(vaultDir(VAULT_1), "lock.other"), JSON.stringify({ pid: 4242, started_at: "2026-12-17T10:00:00Z" }));
      await expect(pushVault(VAULT_1, { pid: process.pid, alive: (pid) => pid === 4242 }, deps())).rejects.toBeInstanceOf(LockHeldError);
      expect(readdirSync(vaultDir(VAULT_1)).filter((name) => name.startsWith("lock."))).toEqual(["lock.other"]);
    } finally {
      await stop();
    }
  });

  it("a pull that fails on the network stops the push and the entry stays", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      api.setOverride((req) => (req.path.endsWith("/changes") ? { status: 502, json: { detail: "Bad gateway" } } : undefined));
      const result = await pushUnlocked(cache(), deps()).catch((error: unknown) => error);
      expect(result).toMatchObject({ kind: "other", status: 502 });
      expect(cache().state().outbox.map((e) => e.id)).toEqual([itemId(1)]);
      expect(api.state.log.some((r) => r.method === "PUT")).toBe(false);
    } finally {
      await stop();
    }
  });

  it("a push with nothing to send asks for no key and sends one request: the pull", async () => {
    await start();
    try {
      let unlocks = 0;
      const result = await pushUnlocked(cache(), deps({ unlock: async () => (unlocks++, account), keyAtHand: false }));
      expect(summary(result)).toEqual({ pushed: [], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(unlocks).toBe(0);
      expect(api.state.log.map((r) => r.method)).toEqual(["GET"]);
    } finally {
      await stop();
    }
  });
});

describe("the conflict path", () => {
  it("(a) a live 409: the server kept the other version, the local text becomes a conflict copy, and the server's item is not touched", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      // Another device saves between our pull and our push.
      let raced = false;
      api.setOverride(async (req) => {
        if (req.method !== "PUT" || raced) return undefined;
        raced = true;
        await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
        return undefined;
      });
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [], copies: [{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), path: `a (conflict copy ${STAMP}).md`, because: "changed" }], same: 0, waiting: 0, failure: undefined });
      const copy = result.conflictCopies[0];
      expect(copy!.id).not.toBe(itemId(1));
      expect(liveIds().sort()).toEqual([itemId(1), copy!.id].sort());
      expect(serverItem(itemId(1))).toMatchObject({ revision: 2 });
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited there.", 2));
      expect(await serverText(copy!.id)).toBe(`---\npath: a (conflict copy ${STAMP}).md\ndx-save-count: 1\ndx-conflict-copy-of: ${itemId(1)}\n---\nEdited here.\n`);
      expect(local.state().outbox).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("(b) the same divergence seen first at pull: the entry is marked a conflict and becomes a copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [], copies: [{ id: expect.any(String), path: `a (conflict copy ${STAMP}).md`, because: "changed" }], same: 0, waiting: 0, failure: undefined });
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited there.", 2));
      expect(await serverText(result.conflictCopies[0]!.id)).toContain("Edited here.");
      // No PUT was ever sent for the original item.
      expect(api.state.log.filter((r) => r.method === "PUT").map((r) => r.path)).toEqual([`/api/vaults/${VAULT_1}/items/${result.conflictCopies[0]!.id}`]);
    } finally {
      await stop();
    }
  });

  it("(c) the same text on both sides: the entry is dropped and no copy is made", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      const same = note("a.md", "Edited the same way.");
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: same });
      await api.replace(VAULT_1, itemId(1), same);
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [], copies: [], same: 1, waiting: 0, failure: undefined });
      expect(liveIds()).toEqual([itemId(1)]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited the same way.", 2));
      expect(local.state().outbox).toEqual([]);
      expect(api.state.log.some((r) => r.method === "PUT")).toBe(false);
    } finally {
      await stop();
    }
  });

  it("(d) the copy's own push fails: the entry stays in the outbox as the copy, the push stops, and a later push sends it", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
      // Storage fills up before the push: only the copy's create is refused (the original is never sent).
      api.state.limits.storageUsedBytes = 1000;
      const used = 1000 + 512 + containerLength(itemId(1));
      api.state.limits.storageLimitBytes = used;
      const failed = await pushUnlocked(local, deps());
      expect(failed.failure).toBe(`Storage is full: ${used} of ${used} bytes used. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
      expect(failed.conflictCopies).toEqual([]);
      expect(failed.waiting).toBe(1);
      const left = local.state().outbox;
      expect(left).toHaveLength(1);
      expect(left[0]).toMatchObject({ base_revision: 0, state: "pending", sealed_at: NOW.toISOString() });
      expect(left[0]!.id).not.toBe(itemId(1));
      expect(liveIds()).toEqual([itemId(1)]);
      expect(api.state.log.filter((r) => r.method === "PUT")).toHaveLength(1);

      api.state.limits.storageLimitBytes = 1024 * 1024 * 1024;
      const later = await pushUnlocked(local, deps({ now: () => new Date("2026-12-17T18:00:00Z") }));
      expect(summary(later)).toEqual({ pushed: [{ id: left[0]!.id, revision: 1 }], copies: [], same: 0, waiting: 0, failure: undefined });
      // The entry carries the flag of a copy, and the result of the push that sends it says so.
      expect([left[0]!.is_copy, later.pushedCopies]).toEqual([true, [left[0]!.id]]);
      expect(liveIds().sort()).toEqual([itemId(1), left[0]!.id].sort());
      expect(await serverText(left[0]!.id)).toBe(`---\npath: a (conflict copy ${STAMP}).md\ndx-save-count: 1\ndx-conflict-copy-of: ${itemId(1)}\n---\nEdited here.\n`);
    } finally {
      await stop();
    }
  });

  it("(rule 5) a conflict copy whose container would be over the limit is never sent: it is kept on this machine, and the push says it is too large to sync, with no promise of a later push", async () => {
    await start();
    try {
      const path = "ideas/plan.md";
      await api.seal(VAULT_1, note(path, "First line.\nSecond line.\n"), { id: itemId(1) });
      const local = await pulled();
      // The local edit fills its container to the limit exactly. The copy adds a longer path, in the text and in the meta, and its own key: it is over.
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: atItemLimit(note(path, "Edited here.\nSecond line.\n", 2), path) });
      await api.replace(VAULT_1, itemId(1), note(path, "Edited elsewhere.\nSecond line.\n"));
      const result = await pushUnlocked(local, deps());
      expect(result.pushed).toEqual([]);
      expect(result.conflictCopies).toEqual([]);
      expect(result.kept.map((kept) => kept.path)).toEqual([`ideas/plan (conflict copy ${STAMP}).md`]);
      expect(result.failure).toContain("too large to sync");
      expect(result.failure).toContain("kept on this machine");
      expect(result.failure).not.toContain("later");
      // The pull saw the divergence, so the local edit was never sent and no copy was either: the server saw no PUT, and its item is as the other device left it.
      expect(pushes()).toEqual([]);
      expect(liveIds()).toEqual([itemId(1)]);
      expect(await serverText(itemId(1))).toBe(note(path, "Edited elsewhere.\nSecond line.\n", 2));
      const kept = local.state().outbox;
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ state: "kept", base_revision: 0, save_count: 1, kept_because: "too-large" });
      expect(kept[0]!.id).not.toBe(itemId(1));
      const copy = await openEntry(kept[0]!, account);
      expect([copy.path, copy.conflictCopyOf, copy.body.slice(0, 13)]).toEqual([`ideas/plan (conflict copy ${STAMP}).md`, itemId(1), "Edited here.\n"]);
      // A later push sends nothing for it.
      const later = await pushUnlocked(local, deps());
      expect([later.failure, later.pushed]).toEqual([undefined, []]);
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  }, 60_000);

  it("(e) the server has a tombstone for the note: the local edit puts the note back under its own id and path, and no copy is made", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [{ id: itemId(1), revision: 3 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(result.restored).toEqual([{ id: itemId(1), revision: 3 }]);
      expect(liveIds()).toEqual([itemId(1)]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 2));
      expect(local.item(itemId(1))).toMatchObject({ kind: "live", item: { revision: 3 } });
      expect(local.state().outbox).toEqual([]);
      // One PUT, and it named the tombstone's revision.
      expect(pushes()).toEqual(["2"]);
    } finally {
      await stop();
    }
  });

  it("(e) a tombstone first learned from the 409 body: the same rule, and the note is put back in the same push", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      // The other device deletes the note after this push pulled and before its PUT is answered.
      onFirstPut(() => api.tombstone(VAULT_1, itemId(1)));
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [{ id: itemId(1), revision: 3 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(result.restored).toEqual([{ id: itemId(1), revision: 3 }]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 2));
      expect(local.state().outbox).toEqual([]);
      // The first PUT named the revision the edit was based on; the second, the tombstone's.
      expect(pushes()).toEqual(["1", "2"]);
    } finally {
      await stop();
    }
  });

  it("(e) an edit over a tombstone whose path another live note has goes out at the next free path: ` 2` before `.md`", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      // After the delete, another note was made at that path, and this device pulls it with the tombstone.
      await api.seal(VAULT_1, note("a.md", "New at the path."), { id: itemId(2) });
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [{ id: itemId(1), revision: 3 }], copies: [], same: 0, waiting: 0, failure: undefined });
      // The result names the path the note got, since it is not the one the edit had.
      expect(result.restored).toEqual([{ id: itemId(1), revision: 3, path: "a 2.md" }]);
      expect(await serverText(itemId(1))).toBe("---\npath: a 2.md\ndx-save-count: 2\n---\nEdited here.\n");
      expect(await serverText(itemId(2))).toBe(note("a.md", "New at the path."));
      expect(pushes()).toEqual(["2"]);
    } finally {
      await stop();
    }
  });

  it("(e) a tombstone first learned from the 409 body, and another live note has the path: the note is put back at the next free path, in the same push", async () => {
    await start();
    try {
      // Two notes claim one path: the later one is the note of the path here.
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      await api.seal(VAULT_1, note("a.md", "Second note at the path."), { id: itemId(2) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      onFirstPut(() => api.tombstone(VAULT_1, itemId(1)));
      const result = await pushUnlocked(local, deps());
      expect(result.restored).toEqual([{ id: itemId(1), revision: 3, path: "a 2.md" }]);
      expect(await serverText(itemId(1))).toBe("---\npath: a 2.md\ndx-save-count: 2\n---\nEdited here.\n");
      expect(await serverText(itemId(2))).toBe(note("a.md", "Second note at the path."));
      expect(pushes()).toEqual(["1", "2"]);
    } finally {
      await stop();
    }
  });

  it("(e) without a key, an edit over a tombstone goes out as it was sealed, at the path the edit had, though another live note has it", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      await api.seal(VAULT_1, note("a.md", "New at the path."), { id: itemId(2) });
      // No passphrase source at all: a path is inside the sealed container, so none can be seen, and the entry is sent as it is.
      const keyless: PushDependencies = { now: () => NOW, wait: async () => undefined };
      const result = await pushUnlocked(local, keyless);
      expect(result.restored).toEqual([{ id: itemId(1), revision: 3 }]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 2));
      expect(await serverText(itemId(2))).toBe(note("a.md", "New at the path."));
      expect(pushes()).toEqual(["2"]);
    } finally {
      await stop();
    }
  });

  it("(e) a 409 on the restore, the note being live again: it is any other change now, so the local text is a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      // Another device puts the note back after this push saw the tombstone.
      onFirstPut(async () => {
        await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
      });
      const result = await pushUnlocked(local, deps());
      const copy = result.conflictCopies[0]!;
      expect(summary(result)).toEqual({ pushed: [], copies: [{ id: copy.id, path: `a (conflict copy ${STAMP}).md`, because: "changed" }], same: 0, waiting: 0, failure: undefined });
      expect(result.restored).toEqual([]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Back elsewhere.", 2));
      expect(serverItem(itemId(1))).toMatchObject({ deleted: false, revision: 3 });
      expect(await serverText(copy.id)).toContain("Edited here.");
      expect(liveIds().sort()).toEqual([itemId(1), copy.id].sort());
      expect(local.state().outbox).toEqual([]);
      // The restore attempt named the tombstone's revision; the copy was created under its own id.
      expect(pushes()).toEqual(["2", "0"]);
    } finally {
      await stop();
    }
  });

  it("(e) a 409 on the restore, the note being deleted again: it is put back on the new tombstone's revision", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      onFirstPut(async () => {
        await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
        api.tombstone(VAULT_1, itemId(1));
      });
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [{ id: itemId(1), revision: 5 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(result.restored).toEqual([{ id: itemId(1), revision: 5 }]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 2));
      expect(pushes()).toEqual(["2", "4"]);
    } finally {
      await stop();
    }
  });

  it("(e) a delete the server reports without a revision to put the note back from: nothing is sent and the entry stays", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      // An answer outside the contract: a tombstone at revision 0.
      serverItem(itemId(1))!.revision = 0;
      const result = await pushUnlocked(local, deps());
      expect(result.failure).toBe(`The server says the note was deleted but gives no revision to put it back from. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
      expect(result.waiting).toBe(1);
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 0 })]);
      expect(pushes()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("(e) a 409 on the restore that does not say how the note changed: the push stops and the entry stays", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      // The conflict answer without the item as it is now.
      api.setOverride((request) => (request.method === "PUT" ? { status: 409, json: { detail: { code: "revision_conflict", current_revision: 3 } } } : undefined));
      const result = await pushUnlocked(local, deps());
      expect(result.failure).toBe(`The note changed again on the server while it was being put back; nothing was overwritten. ${KEPT_NOTE_SENTENCE}`);
      expect(result.waiting).toBe(1);
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 2 })]);
      // One attempt: the same request would get the same answer.
      expect(pushes()).toEqual(["2"]);
    } finally {
      await stop();
    }
  });

  it("rule 19: one item gets at most three requests in one run across 409s; a 429 ends the run at once and holds writes until Retry-After", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      let answered = 0;
      api.setOverride(async (request) => {
        if (request.method !== "PUT") return undefined;
        answered += 1;
        if (answered === 3) return { status: 429, json: { detail: { code: "rate_limited" } }, headers: { "Retry-After": "1" } };
        await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
        api.tombstone(VAULT_1, itemId(1));
        return undefined;
      });
      const result = await pushUnlocked(local, deps());
      expect(pushes()).toEqual(["2", "4", "6"]);
      expect(result.pushed).toEqual([]);
      expect(result.failure).toBe(`The server limits writes: wait 1 seconds, then run \`dropitx vault push\`. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 6 })]);
      expect(local.state().marks[itemId(1)]).toContain("rate-limited");
    } finally {
      await stop();
    }
  });

  it("rule 19: when the third request meets a changed version again, that 409 body is left for the next run, and the note is marked so", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      let met = 0;
      api.setOverride(async (request) => {
        if (request.method !== "PUT" || met >= 3) return undefined;
        met += 1;
        await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
        api.tombstone(VAULT_1, itemId(1));
        return undefined;
      });
      const result = await pushUnlocked(local, deps());
      expect(result.failure).toBe(`The note changed again on the server while it was being put back; nothing was overwritten. ${KEPT_NOTE_SENTENCE}`);
      expect(pushes()).toEqual(["2", "4", "6"]);
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 8 })]);
      expect(local.state().marks[itemId(1)]).toContain("left-for-next-run");
      // The next run settles it: the third 409 body gave the revision the entry is sent on.
      const next = await pushUnlocked(local, deps());
      expect(summary(next)).toEqual({ pushed: [{ id: itemId(1), revision: 9 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(pushes()).toEqual(["2", "4", "6", "8"]);
      // The next run settled it, and put the note back by an edit made here: the mark of the wait is gone, and the note carries the mark of that.
      expect(local.state().marks).toEqual({ [itemId(1)]: ["edited-here-after-delete-elsewhere"] });
    } finally {
      await stop();
    }
  });

  it("a replace that gets 404 item_not_found keeps what it holds, and the next run sends the version as a create", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      // The server holds no row for the id any more.
      api.state.vaults.get(VAULT_1)!.items.delete(itemId(1));
      const first = await pushUnlocked(local, deps());
      expect(first.pushed).toEqual([]);
      expect(first.failure).toBeUndefined();
      expect(first.recreate).toEqual([{ id: itemId(1) }]);
      expect(pushes()).toEqual(["1"]);
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "pending", base_revision: 0 })]);
      // The next run: the version goes out as a create, and the rule for a create holds from there.
      const next = await pushUnlocked(local, deps());
      expect(summary(next)).toEqual({ pushed: [{ id: itemId(1), revision: 1 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(pushes()).toEqual(["1", "0"]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here.", 2));
    } finally {
      await stop();
    }
  });

  it("the user saves the same note again before that next run: the save continues the create that waits, and the note is created (L284)", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      // The server holds no row for the id any more, and the run that finds out keeps the version as a create.
      api.state.vaults.get(VAULT_1)!.items.delete(itemId(1));
      const first = await pushUnlocked(local, deps());
      expect(first.recreate).toEqual([{ id: itemId(1) }]);
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "pending", base_revision: 0 })]);
      // The user saves the note again before that run: the save is the note at the path, and it continues the create that waits. The server did not change, so no conflict copy is made.
      const plan = await planSave(local, await buildIndex(local, account), account, "a.md");
      expect(plan).toEqual({ id: itemId(1), baseRevision: 0, saveCount: 2 });
      await stageWrite(local, account, { id: plan.id, baseRevision: plan.baseRevision, content: note("a.md", "Edited here again.", 2) });
      expect(local.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "pending", base_revision: 0 })]);
      const next = await pushUnlocked(local, deps());
      expect(summary(next)).toEqual({ pushed: [{ id: itemId(1), revision: 1 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(pushes()).toEqual(["1", "0"]);
      expect(await serverText(itemId(1))).toBe(note("a.md", "Edited here again.", 2));
    } finally {
      await stop();
    }
  });

  it("a note edited again after its delete was pulled is staged on the same item, not as a second note at the path", async () => {
    await start();
    try {
      await api.seal(VAULT_1, "---\npath: a.md\ndx-save-count: 4\n---\nFirst.\n", { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: "---\npath: a.md\ndx-save-count: 5\n---\nEdited once.\n" });
      api.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(local);
      expect(local.state().outbox[0]).toMatchObject({ state: "restore", base_revision: 2 });
      // The second save finds no live note at the path: it goes to the entry that waits to put it back.
      const plan = await planSave(local, await buildIndex(local, account), account, "a.md");
      expect(plan).toEqual({ id: itemId(1), baseRevision: 2, saveCount: 5 });
      const entry = await stageWrite(local, account, { id: plan.id, baseRevision: plan.baseRevision, content: "---\npath: a.md\ndx-save-count: 5\n---\nEdited twice.\n" });
      expect(entry).toMatchObject({ id: itemId(1), state: "restore", base_revision: 2 });
      expect(local.state().outbox).toHaveLength(1);
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [{ id: itemId(1), revision: 3 }], copies: [], same: 0, waiting: 0, failure: undefined });
      expect(liveIds()).toEqual([itemId(1)]);
      expect(await serverText(itemId(1))).toBe("---\npath: a.md\ndx-save-count: 5\n---\nEdited twice.\n");
    } finally {
      await stop();
    }
  });

  it("(f) another item took the path of a pending create: the local text is a conflict copy and that item is not touched", async () => {
    await start();
    try {
      const local = cache();
      await stageWrite(local, account, { id: itemId(5), baseRevision: 0, content: note("ideas/new.md", "Written offline.") }, { now: () => new Date("2026-12-17T14:00:00.000Z") });
      // Another device created the same path meanwhile.
      await api.seal(VAULT_1, note("ideas/new.md", "Created elsewhere."), { id: itemId(6) });
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [], copies: [{ id: expect.any(String), path: "ideas/new (conflict copy " + STAMP + ").md", because: "path-taken" }], same: 0, waiting: 0, failure: undefined });
      expect(serverItem(itemId(5))).toBeUndefined();
      expect(await serverText(itemId(6))).toBe(note("ideas/new.md", "Created elsewhere."));
      const copyText = await serverText(result.conflictCopies[0]!.id);
      expect(copyText).toBe(`---\npath: ideas/new (conflict copy ${STAMP}).md\ndx-save-count: 1\ndx-conflict-copy-of: ${itemId(5)}\n---\nWritten offline.\n`);
      expect(local.state().outbox).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("(f, same text) a pending create whose path now holds the same text is dropped", async () => {
    await start();
    try {
      const local = cache();
      const same = note("ideas/new.md", "Same words.");
      await stageWrite(local, account, { id: itemId(5), baseRevision: 0, content: same });
      await api.seal(VAULT_1, same, { id: itemId(6) });
      const result = await pushUnlocked(local, deps());
      expect(summary(result)).toEqual({ pushed: [], copies: [], same: 1, waiting: 0, failure: undefined });
      expect(liveIds()).toEqual([itemId(6)]);
    } finally {
      await stop();
    }
  });

  it("the same path in another case or Unicode form is the same path", async () => {
    await start();
    try {
      const local = cache();
      await stageWrite(local, account, { id: itemId(5), baseRevision: 0, content: note("ideas/Plan.md", "Written offline.") });
      await api.seal(VAULT_1, note("ideas/plan.md", "Created elsewhere."), { id: itemId(6) });
      const result = await pushUnlocked(local, deps());
      expect(result.conflictCopies.map((copy) => copy.path)).toEqual([`ideas/Plan (conflict copy ${STAMP}).md`]);
    } finally {
      await stop();
    }
  });

  it("a pending create whose path no live note has is sent as a create: the key is asked for to tell", async () => {
    await start();
    try {
      let unlocks = 0;
      await stage(note("fresh.md"), itemId(5), 0);
      const result = await pushUnlocked(cache(), deps({ unlock: async () => (unlocks++, account) }));
      expect(result.pushed).toEqual([{ id: itemId(5), revision: 1 }]);
      expect(unlocks).toBe(1);
    } finally {
      await stop();
    }
  });

  it("two entries that both become copies of notes with one name get different paths", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a/plan.md", "one"), { id: itemId(1) });
      await api.seal(VAULT_1, note("b/plan.md", "two"), { id: itemId(2) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a/plan.md", "edited one") });
      await stageWrite(local, account, { id: itemId(2), baseRevision: 1, content: note("b/plan.md", "edited two") });
      await api.replace(VAULT_1, itemId(1), note("a/plan.md", "other one"));
      await api.replace(VAULT_1, itemId(2), note("b/plan.md", "other two"));
      const result = await pushUnlocked(local, deps());
      expect(result.conflictCopies.map((copy) => copy.path)).toEqual([`a/plan (conflict copy ${STAMP}).md`, `b/plan (conflict copy ${STAMP}).md`]);
      expect(await serverText(itemId(1))).toBe(note("a/plan.md", "other one", 2));
      expect(await serverText(itemId(2))).toBe(note("b/plan.md", "other two", 2));
      await api.replace(VAULT_1, itemId(1), note("a/plan.md", "third one"));
      await stageWrite(local, account, { id: itemId(1), baseRevision: 2, content: note("a/plan.md", "edited again") });
      await api.replace(VAULT_1, itemId(1), note("a/plan.md", "fourth one"));
      const again = await pushUnlocked(local, deps());
      // The first copy is live now, so the second copy of the same note in the same second takes ` 2` after UTC.
      expect(again.conflictCopies.map((copy) => copy.path)).toEqual([`a/plan (conflict copy ${STAMP} 2).md`]);
    } finally {
      await stop();
    }
  });
});

describe("the marks of section 9 that the push sets", () => {
  it("an edit that puts a deleted note back marks it: edited here after it was deleted on another device", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      expect(local.state().marks).toEqual({});
      api.tombstone(VAULT_1, itemId(1));
      const result = await pushUnlocked(local, deps());
      expect(result.restored).toEqual([{ id: itemId(1), revision: 3 }]);
      // "It pushes its version again with the tombstone's revision ..., and it marks the note: edited here after it was deleted on another device."
      expect(local.state().marks).toEqual({ [itemId(1)]: ["edited-here-after-delete-elsewhere"] });
      expect((await buildIndex(local, account)).noteAt("a.md")?.marks).toEqual(["edited-here-after-delete-elsewhere"]);
    } finally {
      await stop();
    }
  });

  it("a delete the server reports without a revision to put the note back from: nothing is sent, the entry stays, and the note is marked", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      api.tombstone(VAULT_1, itemId(1));
      serverItem(itemId(1))!.revision = 0;
      await pushUnlocked(local, deps());
      expect(pushes()).toEqual([]);
      // "A client sends one only when the revision the server reports is 1 or more; with 0 or no revision it sends nothing and marks the note."
      expect(local.state().marks).toEqual({ [itemId(1)]: ["no-revision-to-replace"] });
    } finally {
      await stop();
    }
  });

  it("when our edit becomes a conflict copy, the note is marked: your edit is a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      // The server holds a newer version: it keeps the item, and our edit becomes a conflict copy.
      await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere.", 2), { saveCount: 2 });
      const result = await pushUnlocked(local, deps());
      expect(result.conflictCopies).toEqual([expect.objectContaining({ path: `a (conflict copy ${STAMP}).md`, because: "changed" })]);
      // The note is the server's text now; it says where our edit went, and that the text the note had is in the trash.
      expect(local.state().marks).toEqual({ [itemId(1)]: ["earlier-text-in-trash", "your-edit-is-a-conflict-copy"] });
      expect((await buildIndex(local, account)).noteAt("a.md")).toMatchObject({ body: "Edited elsewhere.\n", marks: ["earlier-text-in-trash", "your-edit-is-a-conflict-copy"] });
      expect((await buildIndex(local, account)).noteAt(`a (conflict copy ${STAMP}).md`)).toMatchObject({ body: "Edited here.\n", marks: [] });
    } finally {
      await stop();
    }
  });

  it("a new note whose path a live note has becomes a conflict copy, and no note is marked: there is no note of that id on this machine", async () => {
    await start();
    try {
      const local = cache();
      await stageWrite(local, account, { id: itemId(5), baseRevision: 0, content: note("ideas/new.md", "Written offline.") }, { now: () => new Date("2026-12-17T14:00:00.000Z") });
      await api.seal(VAULT_1, note("ideas/new.md", "Created elsewhere."), { id: itemId(6) });
      const result = await pushUnlocked(local, deps());
      expect(result.conflictCopies.map((copy) => copy.because)).toEqual(["path-taken"]);
      expect(local.state().marks).toEqual({});
    } finally {
      await stop();
    }
  });
});

describe("the limit answers", () => {
  const cases: { name: string; turn: () => void; sentence: RegExp }[] = [
    {
      name: "storage_limit",
      turn: () => {
        api.state.limits.storageUsedBytes = 1000;
        api.state.limits.storageLimitBytes = 1200;
      },
      sentence: /^Storage is full: 1000 of 1200 bytes used\. Nothing was sent\. /,
    },
    {
      name: "item_too_large",
      turn: () => {
        api.state.limits.itemMaxBytes = 100;
      },
      sentence: /^The note is over the limit of 100 bytes for one item\. Nothing was sent\. /,
    },
    {
      name: "item_limit",
      turn: () => {
        api.state.limits.itemLimit = 0;
      },
      sentence: /^The vault is full: 0 of 0 items\. Nothing was sent\. /,
    },
  ];

  it.each(cases)("$name: the push stops with the sentence and its numbers, the entry stays, and no other request is sent", async ({ turn, sentence }) => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      turn();
      const putCount = api.state.log.filter((r) => r.method === "PUT").length;
      const result = await pushUnlocked(cache(), deps());
      expect(result.pushed).toEqual([]);
      expect(result.failure).toMatch(sentence);
      expect(result.failure).toContain(KEPT_NOTE_SENTENCE);
      expect(cache().state().outbox.map((e) => e.id)).toEqual([itemId(1)]);
      expect(api.state.log.filter((r) => r.method === "PUT")).toHaveLength(putCount + 1);
      expect(api.state.log.at(-1)).toMatchObject({ method: "PUT", path: `/api/vaults/${VAULT_1}/items/${itemId(1)}` });
      expect(liveIds()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("429: ends the run immediately with no retry, marks the note rate-limited, holds writes until Retry-After, and a later run after Retry-After pushes the entry", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      let puts = 0;
      api.setOverride((req) => {
        if (req.method !== "PUT") return undefined;
        puts += 1;
        return puts === 1 ? { status: 429, json: { detail: { code: "rate_limited" } }, headers: { "Retry-After": "3" } } : undefined;
      });
      const first = await pushUnlocked(cache(), deps());
      expect(first.pushed).toEqual([]);
      expect(first.failure).toBe(`The server limits writes: wait 3 seconds, then run \`dropitx vault push\`. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
      expect(puts).toBe(1);
      expect(cache().state().marks).toEqual({ [itemId(1)]: ["rate-limited"] });
      // Next run after Retry-After passes: pushes the same entry and clears the mark.
      const second = await pushUnlocked(cache(), deps({ now: () => new Date(NOW.getTime() + 3_000) }));
      expect(second.pushed).toEqual([{ id: itemId(1), revision: 1 }]);
      expect(second.failure).toBeUndefined();
      expect(puts).toBe(2);
      expect(cache().state().marks).toEqual({});
    } finally {
      await stop();
    }
  });

  it("429 with a long Retry-After (600 s) holds writes across runs until the full 600 seconds have elapsed", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      api.setOverride((req) => (req.method === "PUT" ? { status: 429, json: { detail: { code: "rate_limited" } }, headers: { "Retry-After": "600" } } : undefined));
      const first = await pushUnlocked(cache(), deps());
      expect(first.pushed).toEqual([]);
      expect(first.failure).toContain("wait 600 seconds");
      // 60 seconds later: still held, no PUT sent.
      const putsBefore = api.state.log.filter((r) => r.method === "PUT").length;
      api.setOverride(() => undefined);
      const stillHeld = await pushUnlocked(cache(), deps({ now: () => new Date(NOW.getTime() + 60_000) }));
      expect(stillHeld.pushed).toEqual([]);
      expect(stillHeld.failure).toContain("540 seconds");
      expect(api.state.log.filter((r) => r.method === "PUT")).toHaveLength(putsBefore);
    } finally {
      await stop();
    }
  });

  it("429 when the server stays limited: the push stops after one PUT with the seconds to wait, marks the note, and sends no other request", async () => {
    await start();
    try {
      await stage(note("one.md"), itemId(1), 0);
      api.state.limits.writesLeft = 0;
      api.state.limits.retryAfter = 7;
      const result = await pushUnlocked(cache(), deps());
      expect(result.pushed).toEqual([]);
      expect(result.failure).toBe(`The server limits writes: wait 7 seconds, then run \`dropitx vault push\`. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
      expect(cache().state().outbox.map((e) => e.id)).toEqual([itemId(1)]);
      expect(cache().state().marks).toEqual({ [itemId(1)]: ["rate-limited"] });
      expect(api.state.log.map((r) => r.method)).toEqual(["GET", "PUT"]);
      expect(liveIds()).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("the vault limit is answered on create only, with both numbers, and creates nothing", async () => {
    await start();
    try {
      const error = (await createVault(null).catch((e: unknown) => e)) as VaultClientError;
      expect(error.kind).toBe("vault_limit");
      expect(error.message).toBe("The account has 1 of 1 vaults, so no new vault was created.");
      expect(api.state.vaults.size).toBe(1);
    } finally {
      await stop();
    }
  });
});

/**
 * A conflict always makes a copy (format document, section 9, "Conflicts"). No line merge
 * is made: a save count cannot prove which text a save started from, since a version of
 * another lineage can carry a higher count. When an edit of ours meets another valid live
 * version, the server's version keeps the item and our text becomes a conflict copy.
 */
describe("a conflict always makes a copy", () => {
  const BASE = note("a.md", "one\ntwo\nthree\n");
  const COPY = `a (conflict copy ${STAMP}).md`;
  /** A note pulled and checked, edited here, and then changed on another device. */
  async function diverged(theirs: string): Promise<VaultCache> {
    await api.seal(VAULT_1, BASE, { id: itemId(1) });
    const local = await pulled();
    await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "ONE\ntwo\nthree\n") });
    await api.replace(VAULT_1, itemId(1), theirs);
    return local;
  }
  /** What a conflict ends in: nothing is pushed for the item, the server's version is the note on this machine too, and our text is a conflict copy, sent once. */
  async function expectTwoNotes(local: VaultCache, result: PushResult, theirs: string, theirBody: string, ours: string): Promise<void> {
    const copy = result.conflictCopies[0];
    expect(result.conflictCopies).toEqual([expect.objectContaining({ path: COPY, because: "changed" })]);
    expect(result.pushed).toEqual([]);
    expect(result.failure).toBeUndefined();
    expect(await serverText(itemId(1))).toBe(theirs);
    expect((await buildIndex(local, account)).notes.map((entry) => [entry.path, entry.body]).sort()).toEqual(
      [
        [COPY, ours],
        ["a.md", theirBody],
      ].sort(),
    );
    // The item itself was not written to: the only PUT is the copy's create.
    expect(pushes()).toEqual(["0"]);
    expect(liveIds().sort()).toEqual([itemId(1), copy!.id].sort());
    expect(local.state().outbox).toEqual([]);
  }

  it("an entry keeps the version its edit started from: the accepted one at the revision it is based on", async () => {
    await start();
    try {
      await api.seal(VAULT_1, BASE, { id: itemId(1) });
      const local = await pulled();
      const accepted = local.accepted(itemId(1))!;
      // A new note has no base, nor has a first write based on a revision that is not the accepted one.
      expect(await stageWrite(local, account, { id: itemId(7), baseRevision: 0, content: note("new.md") })).not.toHaveProperty("base_blob");
      expect(await stageWrite(local, account, { id: itemId(1), baseRevision: 5, content: note("a.md", "ONE\ntwo\nthree\n") })).not.toHaveProperty("base_blob");
      // A second write continues the first only when the first kept a base. This one kept none, so the entry takes the accepted version at the revision it is based on.
      const entry = await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "ONE\ntwo\nthree\n") });
      expect(entry).toMatchObject({ base_blob: accepted.blob, base_dek_wrapped: accepted.dek_wrapped });
      expect(local.state().outbox.find((waiting) => waiting.id === itemId(1))).toMatchObject({ base_blob: accepted.blob });
    } finally {
      await stop();
    }
  });

  it("a save that replaces a write still waiting continues that edit: the push never writes over a change that edit never saw, so the saved text becomes a conflict copy", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "one\ntwo\n"), { id: itemId(1) });
      const local = await pulled();
      // A first save waits. Then another device changes the note, and this machine pulls that.
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "one\ntwo\nthree\n", 2) });
      await api.replace(VAULT_1, itemId(1), note("a.md", "FIRST\ntwo\n", 2), { saveCount: 2 });
      await pullUnlocked(local, { now: () => NOW });
      await verifyUnlocked(local, account, { now: () => NOW });
      // The same text is saved again, from what the user still has, with one line more.
      await stageWrite(local, account, { id: itemId(1), baseRevision: 2, content: note("a.md", "one\ntwo\nthree\nfour\n", 3) });
      const result = await pushUnlocked(local, deps());
      // The other device's change stays the note. The edit never saw it, so it is not written over.
      await expectTwoNotes(local, result, note("a.md", "FIRST\ntwo\n", 2), "FIRST\ntwo\n\n", "one\ntwo\nthree\nfour\n\n");
    } finally {
      await stop();
    }
  });

  it("changes on different lines give two notes: the server's version keeps the item, and the local text becomes a conflict copy", async () => {
    await start();
    try {
      const theirs = note("a.md", "one\ntwo\nTHREE\n", 2);
      const local = await diverged(theirs);
      const result = await pushUnlocked(local, deps());
      await expectTwoNotes(local, result, theirs, "one\ntwo\nTHREE\n\n", "ONE\ntwo\nthree\n\n");
    } finally {
      await stop();
    }
  });

  it("the same line changed differently gives two notes the same way", async () => {
    await start();
    try {
      const theirs = note("a.md", "1\ntwo\nthree\n", 2);
      const local = await diverged(theirs);
      const result = await pushUnlocked(local, deps());
      await expectTwoNotes(local, result, theirs, "1\ntwo\nthree\n\n", "ONE\ntwo\nthree\n\n");
    } finally {
      await stop();
    }
  });

  it("an entry without a base gives two notes the same way: no version is needed to make a copy", async () => {
    await start();
    try {
      const theirs = note("a.md", "one\ntwo\nTHREE\n", 2);
      const local = await diverged(theirs);
      const held = local.state();
      const { base_blob: _blob, base_dek_wrapped: _dek, ...bare } = held.outbox[0]!;
      local.saveState({ ...held, outbox: [bare] });
      const result = await pushUnlocked(local, deps());
      await expectTwoNotes(local, result, theirs, "one\ntwo\nTHREE\n\n", "ONE\ntwo\nthree\n\n");
    } finally {
      await stop();
    }
  });

  it("(i) a conflict copy is made once: when its create gets a 409 for another text, the copy is kept on this machine and never pushed again", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
      // Another device holds the item id the copy gets: the create of the copy is a 409, with that other note.
      api.setOverride(async (request) => {
        if (request.method !== "PUT" || request.path.endsWith(itemId(1))) return undefined;
        await api.seal(VAULT_1, note("elsewhere.md", "Someone else's note."), { id: request.path.split("/").at(-1)! });
        return undefined;
      });
      const result = await pushUnlocked(local, deps());
      expect(result.failure).toContain("kept on this machine");
      expect(result.conflictCopies).toEqual([]);
      expect(result.kept).toHaveLength(1);
      const kept = local.state().outbox[0]!;
      expect(kept).toMatchObject({ state: "kept", base_revision: 0 });
      expect(kept.id).not.toBe(itemId(1));
      expect(liveIds().sort()).toEqual([itemId(1), kept.id].sort());
      expect(await serverText(kept.id)).toBe(note("elsewhere.md", "Someone else's note."));
      // A later push sends nothing for it.
      api.setOverride(() => undefined);
      const later = await pushUnlocked(local, deps());
      expect(later.failure).toBeUndefined();
      expect(later.pushed).toEqual([]);
      expect(later.conflictCopies).toEqual([]);
      expect(local.state().outbox).toEqual([kept]);
      expect(pushes()).toEqual(["0"]);
      // The kept copy is a note on this machine: in the index, marked, and readable.
      const shown = (await buildIndex(local, account)).noteAt(result.kept[0]!.path)!;
      expect([shown.id === kept.id, shown.marks, shown.body, shown.revision]).toEqual([true, ["kept-not-pushed"], "Edited here.\n", 0]);
    } finally {
      await stop();
    }
  });

  it("(i) a copy whose push went through but whose answer was lost: the next push adopts the item on the server and keeps nothing else", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
      const local = await pulled();
      await stageWrite(local, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
      await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
      const first = await pushUnlocked(local, deps());
      const copyId = first.conflictCopies[0]!.id;
      // The same local state as on a machine that holds the copy in its outbox and does not know the item yet.
      const onServer = serverItem(copyId)!;
      unlinkSync(join(vaultDir(VAULT_1), "items", `${copyId}.json`));
      unlinkSync(join(vaultDir(VAULT_1), "accepted", `${copyId}.json`));
      // The change log was read up to the copy's creation, so the pull brings nothing.
      local.saveState({
        ...local.state(),
        cursor: api.state.vaults.get(VAULT_1)!.cursor,
        counts: { [itemId(1)]: 2 },
        // A machine that never got the answer does not remember the copy's container either.
        containers: Object.fromEntries(Object.entries(local.state().containers).filter(([id]) => id !== copyId)),
        outbox: [{ id: copyId, base_revision: 0, dek_wrapped: onServer.dekWrapped!, blob: onServer.container!.toString("base64"), sealed_at: NOW.toISOString(), state: "pending", save_count: 1 }],
      });
      // The create is a 409 that carries the item, and it holds the same text: nothing is copied again.
      const again = await pushUnlocked(local, deps());
      expect(again.failure).toBeUndefined();
      expect(again.sameText).toBe(1);
      expect(again.conflictCopies).toEqual([]);
      expect(again.kept).toEqual([]);
      expect(local.state().outbox).toEqual([]);
      expect(local.accepted(copyId)).toMatchObject({ revision: 1 });
      expect(pushes()).toEqual(["0", "0"]);
      expect(liveIds().sort()).toEqual([itemId(1), copyId].sort());
    } finally {
      await stop();
    }
  });
});

describe("the index push reads", () => {
  it("holds the live notes the account key opens, the one with the higher seq as the note of a path, and counts what it could not open", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "A one"), { id: itemId(1) });
      await api.seal(VAULT_1, note("b.md", "B"), { id: itemId(2) });
      await api.seal(VAULT_1, note("A.md", "A two, same path in capitals"), { id: itemId(3) });
      await api.seal(VAULT_1, "# No front matter\n", { id: itemId(4), metaName: "Unsorted/x.md" });
      // One item is damaged on the server: its wrapped key does not open.
      serverItem(itemId(2))!.dekWrapped = "A".repeat(80);
      const local = await pulled();
      const index = await buildIndex(local, account);
      expect(index.notes.map((n) => [n.id, n.path, n.title, n.body, n.revision])).toEqual([
        [itemId(1), "a.md", "a", "A one\n", 1],
        [itemId(3), "A.md", "A", "A two, same path in capitals\n", 1],
        [itemId(4), `Unsorted/${itemId(4)}.md`, itemId(4), "# No front matter\n", 1],
      ]);
      expect(index.unreadable).toBe(1);
      // `A.md` is the same path as `a.md` (section 5), and the item with the higher seq is its note.
      expect(index.noteAt("a.md")!.id).toBe(itemId(3));
      expect(index.noteAt("A.MD")!.id).toBe(itemId(3));
      expect(index.noteAt(`unsorted/${itemId(4)}.md`.toUpperCase())!.id).toBe(itemId(4));
      expect(index.noteAt("missing.md")).toBeNull();
      expect(index.hasPath("a.md")).toBe(true);
      expect(index.hasPath("missing.md")).toBe(false);
      expect(index.duplicates().map((n) => n.id)).toEqual([itemId(1)]);
      expect(index.byId.get(itemId(1))!.duplicate).toBe(true);
    } finally {
      await stop();
    }
  });

  it("two live items with one path: the one with the higher seq is the note and the other is a duplicate", async () => {
    await start();
    try {
      await api.seal(VAULT_1, note("a.md", "older"), { id: itemId(1) });
      await api.seal(VAULT_1, note("a.md", "newer"), { id: itemId(2) });
      const index = await buildIndex(await pulled(), account);
      expect(index.noteAt("a.md")).toMatchObject({ id: itemId(2), title: "a" });
      expect(index.duplicates().map((n) => n.id)).toEqual([itemId(1)]);
      expect(index.notes.filter((n) => n.duplicate).map((n) => n.id)).toEqual([itemId(1)]);
      expect(index.byId.get(itemId(1))!.duplicate).toBe(true);
      expect(index.byId.get(itemId(2))!.duplicate).toBe(false);
      expect(index.byId.get(itemId(2))!.title).toBe("a");
    } finally {
      await stop();
    }
  });
});

function containerLength(id: string): number {
  return api.state.vaults.get(VAULT_1)!.items.get(id)!.container!.length;
}
