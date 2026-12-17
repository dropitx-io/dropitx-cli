/**
 * The local cache of a vault (src/vault/cache.ts): ciphertext only, one file per item
 * named by the item id, `state.json` with the outbox, every write through a temp file
 * and a rename, new files 0600 and new folders 0700.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CacheError, type PendingChange, VaultCache, vaultDir, vaultsRoot } from "../../src/vault/cache.js";
import { itemId, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();

const pending = (n: number, state: PendingChange["state"] = "pending"): PendingChange => ({
  id: itemId(n),
  base_revision: 0,
  dek_wrapped: "A".repeat(80),
  blob: "QUJD",
  sealed_at: "2026-12-17T15:00:00.000Z",
  state,
});

let cache: VaultCache;
beforeEach(() => {
  cache = new VaultCache(VAULT_1);
});

describe("where the cache lives", () => {
  it("under the home folder, resolved on every call, one folder per vault", () => {
    expect(vaultsRoot()).toBe(join(env.home(), ".dropitx", "vaults"));
    expect(vaultDir(VAULT_1)).toBe(join(env.home(), ".dropitx", "vaults", VAULT_1));
    const other = mkdtemp();
    process.env.HOME = other;
    expect(vaultsRoot()).toBe(join(other, ".dropitx", "vaults"));
  });

  it("nothing but a vault id becomes a folder name", () => {
    for (const bad of ["../../config", "VAULT_1", "", "00000000-0000-4000-8000-00000000000a\n", "..", "state.json"]) {
      expect(() => vaultDir(bad), JSON.stringify(bad)).toThrow(CacheError);
    }
    expect(existsSync(join(env.home(), ".dropitx"))).toBe(false);
  });
});

describe("state", () => {
  it("is read before it exists: cursor 0, no pull time, an empty outbox, and nothing is written for a read", () => {
    expect(cache.state()).toEqual({ v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [] });
    expect(existsSync(vaultsRoot())).toBe(false);
  });

  it("round-trips through state.json, which holds exactly the five keys and the sealed outbox entries", () => {
    const back: PendingChange = { ...pending(3, "restore"), base_revision: 2 };
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 12, pulled_at: "2026-12-17T15:00:00.000Z", outbox: [pending(1), pending(2, "conflict"), back] });
    const saved = JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8"));
    expect(Object.keys(saved)).toEqual(["v", "vault_id", "cursor", "pulled_at", "outbox"]);
    expect(saved.outbox[0]).toEqual({ id: itemId(1), base_revision: 0, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", state: "pending" });
    // An entry that waits to put a deleted note back keeps the tombstone's revision as the one it is based on.
    expect(saved.outbox[2]).toEqual({ id: itemId(3), base_revision: 2, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", state: "restore" });
    expect(cache.state()).toEqual({ v: 1, vault_id: VAULT_1, cursor: 12, pulled_at: "2026-12-17T15:00:00.000Z", outbox: [pending(1), pending(2, "conflict"), back] });
  });

  it("a state file that cannot be read is an error that says where it is, never a silent empty state", () => {
    cache.saveState(cache.state());
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), "{not json");
    expect(() => cache.state()).toThrow(/state\.json/);
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ v: 1, vault_id: VAULT_1, cursor: 1, pulled_at: null, outbox: [{ id: "../../x" }] }));
    expect(() => cache.state()).toThrow(CacheError);
  });
});

describe("items", () => {
  it("a live item is stored as the API's Item JSON, in a file named by the item id alone", async () => {
    const api = await startFakeApi();
    try {
      const stored = await api.seal(VAULT_1, "---\npath: secret/plan.md\n---\nsecret body\n", { id: itemId(7) });
      const live = { id: stored.id, revision: 1, seq: 1, deleted: false as const, enc_version: 1, size_bytes: stored.sizeBytes, created_at: "2026-12-17T15:00:00.000Z", updated_at: "2026-12-17T15:00:00.000Z", dek_wrapped: stored.dekWrapped!, blob: stored.container!.toString("base64") };
      cache.saveItem(live);
      const file = join(vaultDir(VAULT_1), itemId(7));
      expect(existsSync(file)).toBe(true);
      expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual(["blob", "created_at", "dek_wrapped", "deleted", "enc_version", "id", "revision", "seq", "size_bytes", "updated_at"]);
      expect(cache.item(itemId(7))).toEqual({
        kind: "live",
        item: live,
      });
      expect(readdirSync(vaultDir(VAULT_1)).sort()).toEqual([itemId(7)].sort());
    } finally {
      await api.close();
    }
  });

  it("a tombstone leaves a small record with its id, revision and seq, and replaces the live item", () => {
    cache.saveItem(liveItem(itemId(7)));
    cache.saveItem({ id: itemId(7), revision: 2, seq: 5, deleted: true, enc_version: 1, size_bytes: 0, created_at: "c", updated_at: "u", dek_wrapped: null, blob: null });
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), itemId(7)), "utf8"))).toEqual({ id: itemId(7), revision: 2, seq: 5, deleted: true });
    expect(cache.item(itemId(7))).toEqual({ kind: "deleted", id: itemId(7), revision: 2, seq: 5 });
    expect(cache.item(itemId(8))).toBeNull();
    expect(cache.itemIds()).toEqual([itemId(7)]);
  });

  it("an item whose id is not an id is refused before any file is made", () => {
    expect(() => cache.saveItem({ id: "../config.json", revision: 1, seq: 1, deleted: true, enc_version: 1, size_bytes: 0, created_at: "c", updated_at: "u", dek_wrapped: null, blob: null })).toThrow(CacheError);
    expect(() => cache.item("../../etc/passwd")).toThrow(CacheError);
    expect(existsSync(vaultsRoot())).toBe(false);
  });

  it("an item file that cannot be read is an error that names the file", () => {
    cache.saveState(cache.state());
    writeFileSync(join(vaultDir(VAULT_1), itemId(7)), "not json");
    expect(() => cache.item(itemId(7))).toThrow(/cannot be read/);
    expect(() => cache.item(itemId(7))).toThrow(itemId(7));
    expect(cache.itemIds()).toEqual([itemId(7)]);
  });

  it("an id that is not an item id is refused", () => {
    cache.saveState(cache.state());
    writeFileSync(join(vaultDir(VAULT_1), "notes.txt"), "x");
    expect(cache.itemIds()).toEqual([]);
  });
});

describe("files on disk", () => {
  it("new folders are 0700 and new files 0600, and a write leaves no temp file behind", () => {
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 1, pulled_at: null, outbox: [pending(3)] });
    cache.saveItem(liveItem(itemId(3)));
    expect(mode(vaultsRoot())).toBe(0o700);
    expect(mode(vaultDir(VAULT_1))).toBe(0o700);
    expect(mode(join(vaultDir(VAULT_1), "state.json"))).toBe(0o600);
    expect(mode(join(vaultDir(VAULT_1), itemId(3)))).toBe(0o600);
    expect(readdirSync(vaultDir(VAULT_1)).sort()).toEqual(["state.json", itemId(3)].sort());
  });

  it("a file that was already there with wider permissions is replaced by a 0600 one", () => {
    mkdirSync(vaultDir(VAULT_1), { recursive: true, mode: 0o700 });
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), "{}", { mode: 0o644 });
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [] });
    expect(mode(join(vaultDir(VAULT_1), "state.json"))).toBe(0o600);
  });

  it("a write that fails leaves the old file as it was", () => {
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 5, pulled_at: null, outbox: [] });
    const before = readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8");
    expect(() => cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 6, pulled_at: null, outbox: [{ ...pending(1), blob: 7 as unknown as string }] })).toThrow(CacheError);
    expect(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).toBe(before);
    expect(readdirSync(vaultDir(VAULT_1)).filter((name) => name.includes("tmp"))).toEqual([]);
  });
});

function liveItem(id: string) {
  return { id, revision: 1, seq: 1, deleted: false as const, enc_version: 1, size_bytes: 300, created_at: "c", updated_at: "u", dek_wrapped: "A".repeat(80), blob: "QUJD" };
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function mkdtemp(): string {
  return `${env.home()}/elsewhere`;
}
