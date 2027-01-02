/**
 * NEX-140 part 2 (PR 2): W11 (a full trash also stops a tombstone delete, unreadable local
 * accepted containers are not trashed, and `vault trash remove` removes trash copies for
 * good) and W12 (a change that could not be taken is read again from the server, at most 100
 * items in one run, oldest waiting first), per docs/vault-item-format.md section 9 ("Deletes").
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type UnlockedAccount, unlockAccountKey } from "../../src/account-key.js";
import { VaultCache, vaultDir } from "../../src/vault/cache.js";
import { getItem } from "../../src/vault/client.js";
import { buildIndex } from "../../src/vault/index.js";
import { pullUnlocked, pushUnlocked, verifyUnlocked } from "../../src/vault/sync.js";
import { run } from "../../src/program.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";
import { fakeIO, useIsolatedHome } from "../helpers.js";

useIsolatedHome();

const NOW = new Date("2027-01-03T00:00:00.000Z");
const WRAP = "A".repeat(80);
/** Root ignores chmod 0o500 on directories. */
const asRoot = process.getuid?.() === 0;

let api: FakeApi | null = null;
let account: UnlockedAccount | null = null;

async function start(): Promise<void> {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
}

async function stop(): Promise<void> {
  account?.wipe();
  account = null;
  await api?.close();
  api = null;
}

const note = (path: string, body = "Body.", count = 1): string => `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;
const cache = (): VaultCache => new VaultCache(VAULT_1);
const itemGets = (): string[] => api!.state.log.filter((r) => r.method === "GET" && /\/items\/[^/]+$/.test(r.path)).map((r) => r.path.split("/").at(-1)!);

function dxe1Container(plainLen: number): Uint8Array {
  const count = Math.max(1, Math.ceil(plainLen / 1048576));
  const out = Buffer.alloc(16 + 32 * count + plainLen);
  out.write("DXE1", 0, "latin1");
  out.writeUInt32BE(1048576, 4);
  out.writeBigUInt64BE(BigInt(plainLen), 8);
  return new Uint8Array(out);
}

async function pulled(items: { id: string; path: string; body?: string }[], target = new VaultCache(VAULT_1)): Promise<VaultCache> {
  for (const item of items) await api!.seal(VAULT_1, note(item.path, item.body ?? "First."), { id: item.id });
  await pullUnlocked(target, { now: () => NOW });
  await verifyUnlocked(target, account!, { now: () => NOW });
  return target;
}

async function vault(args: string[]): Promise<{ code: number; out: string; err: string }> {
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  const io = await fakeIO();
  const code = await run(["vault", ...args], io);
  return { code, out: io.stdout(), err: io.stderr() };
}

afterEach(async () => {
  await stop();
});

describe("W11: full trash stops deletes from the server, unreadable container guard, and vault trash remove", () => {
  it("a full trash stops a tombstone delete from the server: keeps the live note, marks trash-full, and takes the delete once room exists", async () => {
    await start();
    try {
      const bounded = new VaultCache(VAULT_1, undefined, { copies: 1, bytes: 1024 * 1024 });
      const local = await pulled(
        [
          { id: itemId(1), path: "a.md", body: "Keep me." },
          { id: itemId(2), path: "b.md", body: "Filler." },
        ],
        bounded,
      );
      // Fill the 1-copy trash with item 2.
      expect(local.addTrashCopy(local.accepted(itemId(2))!, "delete", NOW)).toBe("written");

      // Server deletes item 1 while trash is full.
      api!.tombstone(VAULT_1, itemId(1));
      await pullUnlocked(local, { now: () => NOW });
      await verifyUnlocked(local, account!, { now: () => NOW });

      // Delete is NOT carried out: accepted note stays, trash-full mark is set, item 1 is queued for re-read.
      expect(local.accepted(itemId(1))).not.toBeNull();
      expect((await buildIndex(local, account!)).noteAt("a.md")).toMatchObject({ body: "Keep me.\n", marks: ["trash-full"] });
      expect(local.trashCopies(itemId(1))).toEqual([]);
      const stateWithRefetch = local.state();
      expect("refetch" in stateWithRefetch ? stateWithRefetch.refetch : undefined).toEqual({ [itemId(1)]: NOW.toISOString() });

      // Running push/pull while trash is STILL full re-reads item 1 from the server and still does not drop the note.
      const beforeGets = itemGets().length;
      const pushed = await pushUnlocked(local, { unlock: async () => account!, keyAtHand: true, now: () => new Date(NOW.getTime() + 5_000) });
      expect(itemGets().length).toBeGreaterThan(beforeGets);
      expect(pushed.behind).toEqual([{ id: itemId(1), path: "a.md" }]);
      expect(local.accepted(itemId(1))).not.toBeNull();
      expect(local.state().marks[itemId(1)]).toEqual(["trash-full"]);

      // Free room in the trash: next pull re-reads item 1, writes the trash copy, removes the live note, and clears trash-full & refetch.
      local.removeTrash(itemId(2));
      await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 10_000) });
      await verifyUnlocked(local, account!, { now: () => new Date(NOW.getTime() + 10_000) });
      expect(local.accepted(itemId(1))).toBeNull();
      expect(local.trashCopies(itemId(1))).toHaveLength(1);
      expect(local.trashCopies(itemId(1))[0]!.why).toBe("delete");
      expect(local.state().marks).toEqual({});
      const stateAfter = local.state();
      expect("refetch" in stateAfter ? stateAfter.refetch : undefined).toBeUndefined();
    } finally {
      await stop();
    }
  });

  it("a read-only trash folder (failed write) stops a tombstone delete without throwing and keeps the note marked trash-full", async () => {
    if (asRoot) return;
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md", body: "Safe." }]);
      mkdirSync(join(vaultDir(VAULT_1), "trash"), { recursive: true });
      chmodSync(join(vaultDir(VAULT_1), "trash"), 0o500);
      try {
        api!.tombstone(VAULT_1, itemId(1));
        await pullUnlocked(local, { now: () => NOW });
        expect(local.accepted(itemId(1))).not.toBeNull();
        expect(local.state().marks[itemId(1)]).toContain("trash-full");
      } finally {
        chmodSync(join(vaultDir(VAULT_1), "trash"), 0o700);
      }
    } finally {
      await stop();
    }
  });

  it("getItem fetches GET /api/vaults/{vault}/items/{item} and validates the item shape and id", async () => {
    await start();
    try {
      await api!.seal(VAULT_1, note("x.md", "Hello."), { id: itemId(1) });
      const got = await getItem(VAULT_1, itemId(1));
      expect(got).toMatchObject({ id: itemId(1), revision: 1, deleted: false });
      api!.tombstone(VAULT_1, itemId(1));
      const tomb = await getItem(VAULT_1, itemId(1));
      expect(tomb).toMatchObject({ id: itemId(1), revision: 2, deleted: true, blob: null });
      // Wrong id returned by server is refused as bad_answer.
      api!.setOverride((req) => (req.method === "GET" && req.path.endsWith(itemId(1)) ? { status: 200, json: { ...got, id: itemId(9) } } : undefined));
      await expect(getItem(VAULT_1, itemId(1))).rejects.toMatchObject({ kind: "bad_answer" });
      // Missing vault / item errors map cleanly.
      api!.setOverride(() => undefined);
      await expect(getItem(VAULT_2, itemId(1))).rejects.toMatchObject({ kind: "vault_not_found" });
      await expect(getItem(VAULT_1, itemId(9))).rejects.toMatchObject({ kind: "item_not_found" });
    } finally {
      await stop();
    }
  });

  it("vault trash remove deletes trash copies for good (all copies of an item, or one copy with --copy) and frees room", async () => {
    await start();
    try {
      const local = await pulled([
        { id: itemId(1), path: "a.md", body: "One v1." },
        { id: itemId(2), path: "b.md", body: "Two." },
      ]);
      api!.replace(VAULT_1, itemId(1), note("a.md", "One v2.", 2), { saveCount: 2 });
      await pullUnlocked(local, { now: () => NOW });
      await verifyUnlocked(local, account!, { now: () => NOW });
      api!.replace(VAULT_1, itemId(1), note("a.md", "One v3.", 3), { saveCount: 3 });
      await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 1000) });
      await verifyUnlocked(local, account!, { now: () => new Date(NOW.getTime() + 1000) });
      api!.tombstone(VAULT_1, itemId(2));
      await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 2000) });
      expect(local.trashCopies(itemId(1))).toHaveLength(2);
      expect(local.trashCopies(itemId(2))).toHaveLength(1);

      // Remove one copy of item 1 by timestamp (--copy).
      const firstCameAt = local.trashCopies(itemId(1))[0]!.cameAt;
      const oneRemoved = await vault(["trash", "remove", VAULT_1, itemId(1), "--copy", firstCameAt]);
      expect(oneRemoved.code, oneRemoved.err).toBe(0);
      expect(oneRemoved.out).toContain("Removed 1 trash copy");
      expect(local.trashCopies(itemId(1))).toHaveLength(1);
      expect(local.trashCopies(itemId(2))).toHaveLength(1);

      // Remove all remaining copies of item 1.
      const allRemoved = await vault(["trash", "remove", VAULT_1, itemId(1)]);
      expect(allRemoved.code, allRemoved.err).toBe(0);
      expect(allRemoved.out).toContain("Removed 1 trash copy");
      expect(local.trashCopies(itemId(1))).toEqual([]);

      // Removing an item with no trash copies exits 1.
      const missing = await vault(["trash", "remove", VAULT_1, itemId(1)]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("not in the trash");

      // Remove item 2.
      const removedTwo = await vault(["trash", "remove", VAULT_1, itemId(2)]);
      expect(removedTwo.code, removedTwo.err).toBe(0);
      expect(local.trashCopies(itemId(2))).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a container over 10 MiB is refused by the trash bounds", async () => {
    await start();
    try {
      const local = cache();
      // Fake container claiming > 10 MiB via base64 length (10 MiB + 16 bytes).
      const over = Buffer.alloc(10 * 1024 * 1024 + 16);
      const item = {
        id: itemId(1),
        revision: 1,
        seq: 1,
        deleted: false as const,
        enc_version: 1,
        size_bytes: over.length,
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
        dek_wrapped: WRAP,
        blob: over.toString("base64"),
      };
      expect(local.addTrashCopy(item, "replaced", NOW)).toBe("failed");
    } finally {
      await stop();
    }
  });
});

describe("W12: re-read of items whose server change could not be taken (max 100 per run, oldest waiting first)", () => {
  it("re-reads at most 100 items in one run, oldest waiting first, and picks up the rest in the next run", async () => {
    await start();
    try {
      const total = 105;
      const local = cache();
      const baseState = local.state();
      const refetch: Record<string, string> = {};
      const seeded: { id: string; path: string }[] = [];
      for (let i = 1; i <= total; i += 1) {
        const id = itemId(i);
        seeded.push({ id, path: `n${i}.md` });
        // Waiting time increases with i, so item 1 waited longest and item 105 waited shortest.
        refetch[id] = new Date(NOW.getTime() + i * 1000).toISOString();
        await api!.seal(VAULT_1, note(`n${i}.md`, `Body ${i}.`), { id });
      }
      // Advance cursor past all 105 items so ONLY refetchItems can bring them in!
      local.saveState({ ...baseState, cursor: api!.state.vaults.get(VAULT_1)!.cursor, refetch });
      const getsBeforeRun1 = itemGets().length;
      const run1 = await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 200_000) });
      const run1Gets = itemGets().slice(getsBeforeRun1);
      expect(run1Gets).toHaveLength(100);
      // Oldest waiting first: item 1 first, item 100 last; item 1 came through as added.
      expect(run1Gets[0]).toBe(itemId(1));
      expect(run1Gets[99]).toBe(itemId(100));
      expect(run1.added).toBe(100);
      const afterRun1 = local.state();
      const leftAfterRun1 = "refetch" in afterRun1 && afterRun1.refetch ? Object.keys(afterRun1.refetch) : [];
      expect(leftAfterRun1).toHaveLength(5);

      // Next run picks up the remaining 5 items (101..105).
      const getsBeforeRun2 = itemGets().length;
      const run2 = await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 300_000) });
      const run2Gets = itemGets().slice(getsBeforeRun2);
      expect(run2Gets).toEqual([itemId(101), itemId(102), itemId(103), itemId(104), itemId(105)]);
      expect(run2.added).toBe(5);
      const afterRun2 = local.state();
      expect("refetch" in afterRun2 ? afterRun2.refetch : undefined).toBeUndefined();
    } finally {
      await stop();
    }
  }, 60_000);

  it("a failed re-read (500 or 404) changes nothing for that item and keeps it waiting for the next run", async () => {
    await start();
    try {
      const local = cache();
      await api!.seal(VAULT_1, note("a.md", "A."), { id: itemId(1) });
      await api!.seal(VAULT_1, note("b.md", "B."), { id: itemId(2) });
      // Advance cursor past both items so only refetchItems reads them via GET /items/{id}.
      const waiting = { [itemId(1)]: NOW.toISOString(), [itemId(2)]: new Date(NOW.getTime() + 1000).toISOString() };
      local.saveState({ ...local.state(), cursor: api!.state.vaults.get(VAULT_1)!.cursor, refetch: waiting });

      api!.setOverride((req) => {
        if (req.method === "GET" && req.path.endsWith(`/items/${itemId(1)}`)) return { status: 500, json: { detail: "boom" } };
        if (req.method === "GET" && req.path.endsWith(`/items/${itemId(2)}`)) return { status: 404, json: { detail: { code: "item_not_found" } } };
        return undefined;
      });

      const first = await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 5_000) });
      expect(first.added).toBe(0);
      expect(local.item(itemId(1))).toBeNull();
      expect(local.item(itemId(2))).toBeNull();
      const mid = local.state();
      expect("refetch" in mid ? mid.refetch : undefined).toEqual(waiting);

      // Server recovers for item 1, item 2 stays missing (404): next run succeeds for item 1 and keeps item 2 waiting.
      api!.setOverride(() => undefined);
      api!.state.vaults.get(VAULT_1)!.items.delete(itemId(2));
      await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 10_000) });
      expect(local.item(itemId(1))).toMatchObject({ kind: "live", item: { revision: 1 } });
      expect(local.item(itemId(2))).toBeNull();
      const afterSecond = local.state();
      expect("refetch" in afterSecond ? afterSecond.refetch : undefined).toEqual({ [itemId(2)]: waiting[itemId(2)] });
    } finally {
      await stop();
    }
  });

  it("an unreadable local accepted container never goes to the trash: the server change does not take the note and marks it unreadable-local", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md", body: "Original." }]);
      // Corrupt the local accepted container so it cannot open.
      const accepted = local.accepted(itemId(1))!;
      local.saveAccepted({ ...accepted, blob: Buffer.from("not-a-dxe1-container").toString("base64") });
      api!.replace(VAULT_1, itemId(1), note("a.md", "Server edit.", 2), { saveCount: 2 });
      await pullUnlocked(local, { now: () => NOW });
      await verifyUnlocked(local, account!, { now: () => NOW });

      // Local accepted file was not trashed, no trash copy was created, and the note is marked unreadable-local.
      expect(local.trashCopies(itemId(1))).toEqual([]);
      expect(local.state().marks[itemId(1)]).toContain("unreadable-local");
    } finally {
      await stop();
    }
  });
});
