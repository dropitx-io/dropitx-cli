/**
 * Pull (src/vault/sync.ts): pages of changes applied to the cache by seq, the cursor and
 * the pull time saved after each page, tombstones, and the outbox entries a pull finds
 * in conflict. A pull needs no account key.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheError, type VaultState, VaultCache, vaultDir } from "../../src/vault/cache.js";
import { VaultClientError } from "../../src/vault/client.js";
import { LockHeldError } from "../../src/vault/lock.js";
import { PULL_MAX_PAGES, pullUnlocked, pullVault, type PullResult } from "../../src/vault/sync.js";
import { type FakeApi, itemId, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();
/** Root reads a file whatever its permissions: the test that makes a file unreadable means nothing there. */
const asRoot = process.getuid?.() === 0;
let api: FakeApi;
beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
});
afterEach(async () => {
  await api.close();
});

const note = (path: string, text = "Body.") => `---\npath: ${path}\n---\n${text}\n`;
const state = () => new VaultCache(VAULT_1).state();
const counts = (result: PullResult) => [result.added, result.changed, result.deleted, result.cursor, result.conflicts];

describe("pullUnlocked", () => {
  it("an empty vault: nothing to count, the cursor stays, and the pull time is saved", async () => {
    const result = await pullUnlocked(new VaultCache(VAULT_1), { now: () => new Date("2026-12-17T15:04:05Z") });
    expect(counts(result)).toEqual([0, 0, 0, 0, 0]);
    expect(state()).toEqual({ v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: "2026-12-17T15:04:05.000Z", outbox: [], counts: {}, containers: {}, marks: {} });
    expect(api.state.log.map((r) => `${r.method} ${r.path}${r.search}`)).toEqual([`GET /api/vaults/${VAULT_1}/changes?since=0&limit=100`]);
  });

  it("brings the items of a vault in pages of 100 and ends at the vault's cursor", async () => {
    for (let n = 1; n <= 3; n++) await api.seal(VAULT_1, note(`notes/${n}.md`), { id: itemId(n) });
    api.state.limits.pageBytes = 1;
    const result = await pullUnlocked(new VaultCache(VAULT_1));
    expect(counts(result)).toEqual([3, 0, 0, 3, 0]);
    expect(new VaultCache(VAULT_1).itemIds()).toEqual([itemId(1), itemId(2), itemId(3)]);
    expect(api.state.log.map((r) => r.search)).toEqual(["?since=0&limit=100", "?since=1&limit=100", "?since=2&limit=100"]);
    expect(state().cursor).toBe(3);
  });

  it("counts new, changed and deleted, and a tombstone for an item never seen counts nothing but leaves its record", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md"), { id: itemId(2) });
    await api.seal(VAULT_1, note("gone.md"), { id: itemId(9) });
    api.tombstone(VAULT_1, itemId(9));
    expect(counts(await pullUnlocked(new VaultCache(VAULT_1)))).toEqual([2, 0, 0, 4, 0]);

    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere."));
    api.tombstone(VAULT_1, itemId(2));
    expect(counts(await pullUnlocked(new VaultCache(VAULT_1)))).toEqual([0, 1, 1, 6, 0]);
    const cache = new VaultCache(VAULT_1);
    expect(cache.item(itemId(1))).toMatchObject({ kind: "live", item: { revision: 2, seq: 5 } });
    expect(cache.item(itemId(2))).toMatchObject({ kind: "deleted", revision: 2, seq: 6 });
    expect(cache.item(itemId(9))).toMatchObject({ kind: "deleted" });
    expect(existsSync(join(vaultDir(VAULT_1), "items", `${itemId(2)}.json`))).toBe(true);
  });

  it("a second pull finds nothing and changes nothing", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    const before = readFileSync(join(vaultDir(VAULT_1), "items", `${itemId(1)}.json`), "utf8");
    expect(counts(await pullUnlocked(new VaultCache(VAULT_1)))).toEqual([0, 0, 0, 1, 0]);
    expect(readFileSync(join(vaultDir(VAULT_1), "items", `${itemId(1)}.json`), "utf8")).toBe(before);
    expect(api.state.log.at(-1)?.search).toBe("?since=1&limit=100");
  });

  it("an item is applied only when it is new or its seq is higher than the cached one", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    // A page that came back with an older change than the cache holds (a run that stopped before its cursor was saved).
    const cache = new VaultCache(VAULT_1);
    const cached = cache.item(itemId(1));
    if (cached?.kind !== "live") throw new Error("the cache should hold a live item");
    cache.saveItem({ ...cached.item, revision: 7, seq: 40 });
    const result = await pullUnlocked(cache);
    expect(counts(result)).toEqual([0, 0, 0, 1, 0]);
    expect(cache.item(itemId(1))).toMatchObject({ kind: "live", item: { revision: 7, seq: 40 } });
  });

  it("a pull cut off after its first page and run again ends in the state of one whole pull", async () => {
    for (let n = 1; n <= 3; n++) await api.seal(VAULT_1, note(`notes/${n}.md`, `Body ${n}.`), { id: itemId(n) });
    api.state.limits.pageBytes = 1;
    api.setOverride((req) => (req.search.startsWith("?since=1") ? { status: 502, json: { detail: "Bad gateway" } } : undefined));
    const cut = await pullUnlocked(new VaultCache(VAULT_1)).catch((error: unknown) => error);
    expect(cut).toMatchObject({ status: 502 });
    expect(state().cursor).toBe(1);
    expect(new VaultCache(VAULT_1).itemIds()).toEqual([itemId(1)]);
    api.setOverride(() => undefined);

    const rest = await pullUnlocked(new VaultCache(VAULT_1));
    expect(counts(rest)).toEqual([2, 0, 0, 3, 0]);

    const whole = join(env.home(), "whole");
    mkdirSync(whole, { recursive: true });
    await pullUnlocked(new VaultCache(VAULT_1, whole), { now: () => new Date("2026-12-17T15:04:05Z") });
    const cutDir = vaultDir(VAULT_1);
    const wholeDir = join(whole, VAULT_1);
    expect(readdirSync(cutDir).sort()).toEqual(["items", "state.json"]);
    expect(readdirSync(cutDir).sort()).toEqual(readdirSync(wholeDir).sort());
    const files = ["state.json", ...readdirSync(join(wholeDir, "items")).sort().map((name) => join("items", name))];
    expect(readdirSync(join(cutDir, "items")).sort()).toEqual(readdirSync(join(wholeDir, "items")).sort());
    for (const file of files) {
      const left = JSON.parse(readFileSync(join(cutDir, file), "utf8")) as VaultState;
      const right = JSON.parse(readFileSync(join(wholeDir, file), "utf8")) as VaultState;
      expect({ ...left, pulled_at: null }, file).toEqual({ ...right, pulled_at: null });
    }
    expect(state().pulled_at).not.toBeNull();
  });

  it("a pull with no changes to bring still records the time of the pull", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1), { now: () => new Date("2026-12-17T15:00:00Z") });
    await pullUnlocked(new VaultCache(VAULT_1), { now: () => new Date("2026-12-17T16:00:00Z") });
    expect(state().pulled_at).toBe("2026-12-17T16:00:00.000Z");
  });

  it("a page that says there is more but does not move its cursor stops the pull after that page, with a sentence to run pull again: the pull never asks for the same page again and again", async () => {
    let asked = 0;
    api.setOverride((req) => {
      if (!req.path.endsWith("/changes")) return undefined;
      asked += 1;
      // A stuck server, up to 199 times; then it lets go, so a pull that keeps asking ends by itself.
      return { status: 200, json: { items: [], cursor: 0, has_more: asked < 200 } };
    });
    const error = await pullUnlocked(new VaultCache(VAULT_1)).catch((e: unknown) => e);
    expect(asked).toBe(1);
    expect(error).toBeInstanceOf(VaultClientError);
    expect((error as Error).message).toBe("The server says there are more changes but its cursor does not move (after 0 it answers 0). The pull stopped after that page. Run `dropitx vault pull` again.");
    expect(state().cursor).toBe(0);
  });

  it("a cursor that moves backwards while the server says there is more stops the pull the same way", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    let asked = 0;
    api.setOverride((req) => {
      if (!req.path.endsWith("/changes")) return undefined;
      asked += 1;
      return { status: 200, json: { items: [], cursor: 0, has_more: asked < 200 } };
    });
    const error = await pullUnlocked(new VaultCache(VAULT_1)).catch((e: unknown) => e);
    expect(asked).toBe(1);
    expect((error as Error).message).toBe("The server says there are more changes but its cursor does not move (after 1 it answers 0). The pull stopped after that page. Run `dropitx vault pull` again.");
    // The cursor does not go backwards.
    expect(state().cursor).toBe(1);
  });

  it("a pull stops after its limit of pages, with a sentence to run pull again, and keeps what the pages brought", async () => {
    let asked = 0;
    api.setOverride((req) => {
      if (!req.path.endsWith("/changes")) return undefined;
      asked += 1;
      return { status: 200, json: { items: [], cursor: asked, has_more: true } };
    });
    const error = await pullUnlocked(new VaultCache(VAULT_1), { maxPages: 5 }).catch((e: unknown) => e);
    expect(asked).toBe(5);
    expect((error as Error).message).toBe("The pull stopped after 5 pages, and the server says there are more changes (cursor 5). Run `dropitx vault pull` again to bring the rest.");
    expect(state().cursor).toBe(5);
    // Without a limit given, it is 10,000 pages.
    expect(PULL_MAX_PAGES).toBe(10_000);
  });

  it.skipIf(asRoot)("a state file that cannot be read stops the pull before any request: nothing is written, and the staged write is still in the outbox", async () => {
    const cache = new VaultCache(VAULT_1);
    const waiting = { id: itemId(50), base_revision: 0, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", save_count: 1, state: "pending" as const };
    cache.saveState({ ...cache.state(), outbox: [waiting] });
    const file = join(vaultDir(VAULT_1), "state.json");
    chmodSync(file, 0o000);
    const error = await pullUnlocked(cache).catch((e: unknown) => e);
    chmodSync(file, 0o600);
    expect(error).toBeInstanceOf(CacheError);
    expect((error as Error).message).toContain(file);
    expect(api.state.log).toEqual([]);
    expect(cache.state().outbox).toEqual([waiting]);
  });
});

describe("the outbox after a pull", () => {
  it("an entry whose item the server moved to another revision is marked a conflict, and counted once", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    const cache = new VaultCache(VAULT_1);
    cache.saveState({ ...cache.state(), outbox: [{ id: itemId(1), base_revision: 1, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", save_count: 1, state: "pending" }] });
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere."));

    const result = await pullUnlocked(cache);
    expect(counts(result)).toEqual([0, 1, 0, 2, 1]);
    expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "conflict" })]);
    expect((await pullUnlocked(cache)).conflicts).toBe(0);
  });

  it("an entry whose item is at the revision it is based on stays pending, and a new note's entry too", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    const cache = new VaultCache(VAULT_1);
    const entry = { dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", save_count: 1, state: "pending" as const };
    cache.saveState({ ...cache.state(), outbox: [{ ...entry, id: itemId(1), base_revision: 1 }, { ...entry, id: itemId(50), base_revision: 0 }] });
    const result = await pullUnlocked(cache);
    expect(result.conflicts).toBe(0);
    expect(cache.state().outbox.map((e) => e.state)).toEqual(["pending", "pending"]);
  });

  it("a tombstone for the item of an entry is not a conflict: the entry is marked to put the note back, on the tombstone's revision", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    api.tombstone(VAULT_1, itemId(1));
    const cache = new VaultCache(VAULT_1);
    cache.saveState({ ...cache.state(), outbox: [{ id: itemId(1), base_revision: 1, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", save_count: 1, state: "pending" }] });
    const result = await pullUnlocked(cache);
    expect(counts(result)).toEqual([0, 0, 1, 2, 0]);
    expect(result.restores).toBe(1);
    expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 2 })]);
    // The next pull has nothing new to say about it.
    const again = await pullUnlocked(cache);
    expect([again.conflicts, again.restores]).toEqual([0, 0]);
    expect(cache.state().outbox[0]).toMatchObject({ state: "restore", base_revision: 2 });
  });

  it("an entry marked to put a note back is in conflict once the note is live again at another revision", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    api.tombstone(VAULT_1, itemId(1));
    const cache = new VaultCache(VAULT_1);
    cache.saveState({
      ...cache.state(),
      outbox: [{ id: itemId(1), base_revision: 2, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", save_count: 1, state: "restore" }],
    });
    await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
    const result = await pullUnlocked(cache);
    expect([result.conflicts, result.restores]).toEqual([1, 0]);
    expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "conflict", base_revision: 2 })]);
  });

  it("an entry in conflict whose note was deleted since is marked to put it back instead", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await pullUnlocked(new VaultCache(VAULT_1));
    api.tombstone(VAULT_1, itemId(1));
    const cache = new VaultCache(VAULT_1);
    cache.saveState({ ...cache.state(), outbox: [{ id: itemId(1), base_revision: 1, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", save_count: 1, state: "conflict" }] });
    const result = await pullUnlocked(cache);
    expect([result.conflicts, result.restores]).toEqual([0, 1]);
    expect(cache.state().outbox).toEqual([expect.objectContaining({ id: itemId(1), state: "restore", base_revision: 2 })]);
  });
});

describe("pullVault", () => {
  const me = { pid: process.pid, alive: () => true };
  /** The files of the lock in the vault's folder: one while a job of this process holds it, none when it is done. */
  const lockFiles = (): string[] => readdirSync(vaultDir(VAULT_1)).filter((name) => name.startsWith("lock."));

  it("runs under the lock of the vault folder and releases it", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    expect(counts(await pullVault(VAULT_1, me))).toEqual([1, 0, 0, 1, 0]);
    expect(lockFiles()).toEqual([]);
  });

  it("a lock held by a live process stops the pull before any request, with the pid and the lock file", async () => {
    mkdirSync(vaultDir(VAULT_1), { recursive: true });
    const { writeFileSync } = await import("node:fs");
    const held = join(vaultDir(VAULT_1), "lock.other");
    writeFileSync(held, JSON.stringify({ pid: 4242, started_at: "2026-12-17T10:00:00Z" }));
    const error = await pullVault(VAULT_1, { pid: process.pid, alive: (pid) => pid === 4242 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).pid).toBe(4242);
    expect((error as LockHeldError).lockFile).toBe(held);
    // The refused pull leaves the other's file alone, and none of its own.
    expect(lockFiles()).toEqual(["lock.other"]);
    expect(api.state.log).toEqual([]);
  });

  it("a second pull of this process while the first runs is refused", async () => {
    const gate: { release: (() => void) | null } = { release: null };
    // The override holds the first request until the test lets it go.
    api.setOverride(() => (gate.release === null ? new Promise<void>((resolve) => (gate.release = resolve)).then(() => undefined) : undefined));
    const one = pullVault(VAULT_1, me);
    // The request is held once the override has it.
    while (gate.release === null) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(lockFiles()).toHaveLength(1);
    const two = await pullVault(VAULT_1, me).catch((e: unknown) => e);
    expect(two).toBeInstanceOf(LockHeldError);
    expect((two as LockHeldError).sameProcess).toBe(true);
    gate.release();
    await one;
    expect(lockFiles()).toEqual([]);
  });
});
