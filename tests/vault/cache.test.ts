/**
 * The local cache of a vault (src/vault/cache.ts): ciphertext only. `items/` holds what
 * the server answered last, one file per item named by the item id; `accepted/` the
 * versions that passed the check; `refused/` the versions kept aside. `state.json` holds
 * the outbox, the counts, the last containers and the marks. Every write goes through a temp
 * file and a rename; new files are 0600 and new folders 0700.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CacheError, CONTAINERS_KEPT, containerSha256, type PendingChange, VaultCache, vaultDir, vaultsRoot, withContainer } from "../../src/vault/cache.js";
import { type VaultItem } from "../../src/vault/client.js";
import { ITEM_MAX_CONTAINER_BYTES, type Mark } from "../../src/vault/format.js";
import { itemId, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();
/** Root reads a file whatever its permissions: the tests that make a file unreadable mean nothing there. */
const asRoot = process.getuid?.() === 0;
/** What `fn` threw, or its answer when it did not. */
const caught = (fn: () => unknown): unknown => {
  try {
    return fn();
  } catch (error) {
    return error;
  }
};

const pending = (n: number, state: PendingChange["state"] = "pending"): PendingChange => ({
  id: itemId(n),
  base_revision: 0,
  dek_wrapped: "A".repeat(80),
  blob: "QUJD",
  sealed_at: "2026-12-17T15:00:00.000Z",
  state,
  save_count: 1,
});

/** A live item as the API answers it. */
const stored = (id: string, blob = "QUJD", revision = 1): VaultItem => ({
  id,
  revision,
  seq: revision,
  deleted: false,
  enc_version: 1,
  size_bytes: 300,
  created_at: "c",
  updated_at: "u",
  dek_wrapped: "A".repeat(80),
  blob,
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
  it("is read before it exists: cursor 0, no pull time, an empty outbox, no counts, and nothing is written for a read", () => {
    expect(cache.state()).toEqual({ v: 2, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} });
    expect(existsSync(vaultsRoot())).toBe(false);
  });

  it("the state file is written as version 2, which an older CLI refuses; versions 1 and 2 are both read", () => {
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 4, pulled_at: null, outbox: [pending(1)], counts: {}, containers: {}, marks: {} });
    const saved = JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8"));
    expect(saved.v).toBe(2);
    expect(cache.state().cursor).toBe(4);
    // What a CLI of main wrote, an older state of version 1, is read too: the machine can move to this version.
    mkdirSync(vaultDir(VAULT_1), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ v: 1, vault_id: VAULT_1, cursor: 7, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} }));
    expect(cache.state().cursor).toBe(7);
  });

  it("a state file of a version that is neither 1 nor 2 is not a state this version can read", () => {
    mkdirSync(vaultDir(VAULT_1), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ v: 3, vault_id: VAULT_1, cursor: 1, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} }));
    expect(() => cache.state()).toThrow(CacheError);
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).cursor).toBe(1);
  });

  it("round-trips through state.json, which holds exactly the eight keys and the sealed outbox entries", () => {
    const back: PendingChange = { ...pending(3, "restore"), base_revision: 2, save_count: 6, answers: ["a".repeat(64)] };
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 12, pulled_at: "2026-12-17T15:00:00.000Z", outbox: [pending(1), pending(2, "conflict"), back], counts: { [itemId(3)]: 5 }, containers: { [itemId(3)]: ["b".repeat(64)] }, marks: { [itemId(3)]: ["refused-version"] } });
    const saved = JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8"));
    expect(Object.keys(saved)).toEqual(["v", "vault_id", "cursor", "pulled_at", "outbox", "counts", "containers", "marks"]);
    expect(saved.outbox[0]).toEqual({ id: itemId(1), base_revision: 0, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", state: "pending", save_count: 1 });
    // An entry that waits to put a deleted note back keeps the tombstone's revision as the one it is based on,
    // the count of the version it holds, and the containers it answers.
    expect(saved.outbox[2]).toEqual({ id: itemId(3), base_revision: 2, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", state: "restore", save_count: 6, answers: ["a".repeat(64)] });
    expect(saved.counts).toEqual({ [itemId(3)]: 5 });
    expect(saved.containers).toEqual({ [itemId(3)]: ["b".repeat(64)] });
    expect(saved.marks).toEqual({ [itemId(3)]: ["refused-version"] });
    expect(cache.state()).toEqual({ v: 2, vault_id: VAULT_1, cursor: 12, pulled_at: "2026-12-17T15:00:00.000Z", outbox: [pending(1), pending(2, "conflict"), back], counts: { [itemId(3)]: 5 }, containers: { [itemId(3)]: ["b".repeat(64)] }, marks: { [itemId(3)]: ["refused-version"] } });
  });

  it("a state file without `counts`, `containers` and `marks` reads as empty ones", () => {
    mkdirSync(vaultDir(VAULT_1), { recursive: true });
    writeFileSync(
      join(vaultDir(VAULT_1), "state.json"),
      JSON.stringify({ v: 1, vault_id: VAULT_1, cursor: 3, pulled_at: null, outbox: [{ id: itemId(1), base_revision: 0, dek_wrapped: "A".repeat(80), blob: "QUJD", sealed_at: "2026-12-17T15:00:00.000Z", state: "pending", save_count: 1 }] }),
    );
    expect(cache.state()).toEqual({ v: 1, vault_id: VAULT_1, cursor: 3, pulled_at: null, outbox: [pending(1)], counts: {}, containers: {}, marks: {} });
  });

  it("a count that is not a whole number of 1 or more, a container hash that is not a SHA-256, and a mark that is not one of section 9's names are not a state: not to write, not to read", () => {
    const base = { v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    const bad: unknown[] = [
      { ...base, counts: { [itemId(1)]: 0 } },
      { ...base, counts: { [itemId(1)]: 1.5 } },
      { ...base, counts: { "../x": 1 } },
      { ...base, containers: { [itemId(1)]: ["abc"] } },
      { ...base, containers: { [itemId(1)]: "a".repeat(64) } },
      { ...base, marks: { [itemId(1)]: ["invented"] } },
      { ...base, marks: { [itemId(1)]: "refused-version" } },
      { ...base, marks: { "../x": ["refused-version"] } },
    ];
    mkdirSync(vaultDir(VAULT_1), { recursive: true });
    for (const state of bad) {
      expect(() => cache.saveState(state as never), JSON.stringify(state)).toThrow(CacheError);
      writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify(state));
      expect(() => cache.state(), JSON.stringify(state)).toThrow(CacheError);
    }
  });

  it("every mark of section 9 is a state: it is written and read back, each name as the format has it", () => {
    const marks: Record<string, Mark[]> = {
      [itemId(1)]: ["refused-version", "no-revision-to-replace", "refused-version-ignored", "left-for-next-run", "replayed-version", "back-after-delete", "concurrent-edit", "your-edit-is-a-conflict-copy", "edited-here-after-delete-elsewhere"],
    };
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks });
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).marks).toEqual(marks);
    expect(cache.state().marks).toEqual(marks);
  });

  it("`came_back`, the items a live version arrived for while this machine held them as tombstones: a state without it reads as none, one with it keeps the ids, and another shape is not a state", () => {
    const base = { v: 1 as const, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    // Nothing came back: the file does not say so, as one written before the field does not.
    cache.saveState(base);
    expect(Object.keys(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")))).toEqual(["v", "vault_id", "cursor", "pulled_at", "outbox", "counts", "containers", "marks"]);
    expect(cache.state().cameBack).toBeUndefined();
    // An item came back.
    cache.saveState({ ...base, cameBack: [itemId(3)] });
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).came_back).toEqual([itemId(3)]);
    expect(cache.state().cameBack).toEqual([itemId(3)]);
    for (const cameBack of [["../x"], "x", [itemId(3), itemId(3)]]) {
      expect(() => cache.saveState({ ...base, cameBack } as never), JSON.stringify(cameBack)).toThrow(CacheError);
      writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ ...base, came_back: cameBack }));
      expect(() => cache.state(), JSON.stringify(cameBack)).toThrow(CacheError);
    }
  });

  it("`refetch`: absent when none are waiting, keeps id->timestamp map, drops empty map, and refuses bad shapes", () => {
    const base = { v: 2 as const, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    const since = "2027-01-03T00:00:00.000Z";
    cache.saveState({ ...base, refetch: { [itemId(1)]: since } });
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).refetch).toEqual({ [itemId(1)]: since });
    expect(cache.state().refetch).toEqual({ [itemId(1)]: since });
    cache.saveState({ ...base, refetch: {} });
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).refetch).toBeUndefined();
    expect(cache.state().refetch).toBeUndefined();
    for (const bad of ["x", [itemId(1)], { "../x": since }, { [itemId(1)]: "not-a-date" }]) {
      expect(() => cache.saveState({ ...base, refetch: bad } as never), JSON.stringify(bad)).toThrow(CacheError);
      writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ ...base, refetch: bad }));
      expect(() => cache.state(), JSON.stringify(bad)).toThrow(CacheError);
    }
  });

  it("`write_hold_until`: absent when none is set, kept when valid ISO timestamp, and refused for bad shapes", () => {
    const base = { v: 2 as const, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    cache.saveState(base);
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).write_hold_until).toBeUndefined();
    expect(cache.state().writeHoldUntil).toBeUndefined();
    const until = "2027-01-03T00:01:00.000Z";
    cache.saveState({ ...base, writeHoldUntil: until });
    expect(JSON.parse(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).write_hold_until).toBe(until);
    expect(cache.state().writeHoldUntil).toBe(until);
    for (const bad of [123, "", "not-a-date", null]) {
      expect(() => cache.saveState({ ...base, writeHoldUntil: bad } as never), JSON.stringify(bad)).toThrow(CacheError);
      writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ ...base, write_hold_until: bad }));
      expect(() => cache.state(), JSON.stringify(bad)).toThrow(CacheError);
    }
  });

  it("a list of containers keeps the last 128 of an item: when it is full, the oldest goes", () => {
    const hash = (n: number): string => n.toString(16).padStart(64, "0");
    expect(CONTAINERS_KEPT).toBe(128);
    let list: string[] = [];
    for (let n = 0; n < 130; n += 1) list = withContainer(list, hash(n));
    expect(list).toHaveLength(CONTAINERS_KEPT);
    expect([list[0], list.at(-1)]).toEqual([hash(2), hash(129)]);
    // A container that is in the list is not put in twice.
    expect(withContainer(list, hash(129))).toEqual(list);
    // A state handed in with a longer list is stored with its last 128.
    const long = Array.from({ length: 130 }, (_, n) => hash(n));
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: { [itemId(1)]: long }, marks: {} });
    expect(cache.state().containers[itemId(1)]).toEqual(long.slice(2));
  });

  it("an outbox entry whose save count is missing, or whose answered containers are not SHA-256, is not an entry", () => {
    const base = { v: 1 as const, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    const entry = { ...pending(1) } as Record<string, unknown>;
    delete entry.save_count;
    expect(() => cache.saveState({ ...base, outbox: [entry as never] })).toThrow(CacheError);
    expect(() => cache.saveState({ ...base, outbox: [{ ...pending(1), answers: ["abc"] }] })).toThrow(CacheError);
    expect(() => cache.saveState({ ...base, outbox: [{ ...pending(1), save_count: null }] })).not.toThrow();
  });

  it("an entry may keep the version its edit started from, sealed: both of its fields together and well formed. A kept copy is a state of its own", () => {
    const base = { v: 1 as const, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    const withBase: PendingChange = { ...pending(1), base_blob: "QUJD", base_dek_wrapped: "B".repeat(80) };
    cache.saveState({ ...base, outbox: [withBase, pending(2, "kept")] });
    expect(cache.state().outbox).toEqual([withBase, pending(2, "kept")]);
    expect(() => cache.saveState({ ...base, outbox: [{ ...withBase, base_dek_wrapped: undefined } as never] })).toThrow(CacheError);
    expect(() => cache.saveState({ ...base, outbox: [{ ...withBase, base_dek_wrapped: "short" }] })).toThrow(CacheError);
    expect(() => cache.saveState({ ...base, outbox: [{ ...withBase, base_blob: "not base64!" }] })).toThrow(CacheError);
  });

  it("a kept entry may say why it is kept, and only as one known reason; an entry that is not kept says nothing of the kind", () => {
    const base = { v: 1 as const, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
    const tooLarge: PendingChange = { ...pending(1, "kept"), kept_because: "too-large" };
    cache.saveState({ ...base, outbox: [tooLarge] });
    expect(cache.state().outbox).toEqual([tooLarge]);
    expect(() => cache.saveState({ ...base, outbox: [{ ...pending(1), kept_because: "too-large" }] })).toThrow(CacheError);
    expect(() => cache.saveState({ ...base, outbox: [{ ...pending(1, "kept"), kept_because: "another reason" }] as never })).toThrow(CacheError);
  });

  it("a state file that cannot be read is an error that says where it is, never a silent empty state", () => {
    cache.saveState(cache.state());
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), "{not json");
    expect(() => cache.state()).toThrow(/state\.json/);
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), JSON.stringify({ v: 1, vault_id: VAULT_1, cursor: 1, pulled_at: null, outbox: [{ id: "../../x" }] }));
    expect(() => cache.state()).toThrow(CacheError);
  });

  it.skipIf(asRoot)("a state file that is there but cannot be read is an error that names it: never an empty state, and nothing is written over the staged writes", () => {
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 4, pulled_at: null, outbox: [pending(1)], counts: {}, containers: {}, marks: {} });
    const file = join(vaultDir(VAULT_1), "state.json");
    const before = readFileSync(file);
    chmodSync(file, 0o000);
    const error = caught(() => cache.state());
    chmodSync(file, 0o600);
    expect(error).toBeInstanceOf(CacheError);
    expect((error as Error).message).toContain(file);
    expect(readFileSync(file)).toEqual(before);
    expect(cache.state().outbox).toEqual([pending(1)]);
  });

  it("a folder in the place of the state file is an error of the same kind", () => {
    mkdirSync(join(vaultDir(VAULT_1), "state.json"), { recursive: true });
    expect(() => cache.state()).toThrow(CacheError);
    expect(() => cache.state()).toThrow(/state\.json/);
  });
});

describe("items: what the server answered last", () => {
  it("a live item is stored as the API's Item JSON, in items/<id>.json, and a tombstone as its record", async () => {
    const api = await startFakeApi();
    try {
      const kept = await api.seal(VAULT_1, "---\npath: secret/plan.md\n---\nsecret body\n", { id: itemId(7) });
      const item = { ...stored(itemId(7), kept.container!.toString("base64")), size_bytes: kept.sizeBytes, dek_wrapped: kept.dekWrapped! };
      cache.saveItem(item);
      const file = join(vaultDir(VAULT_1), "items", `${itemId(7)}.json`);
      expect(existsSync(file)).toBe(true);
      expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual(["blob", "created_at", "dek_wrapped", "deleted", "enc_version", "id", "revision", "seq", "size_bytes", "updated_at"]);
      expect(cache.item(itemId(7))).toEqual({ kind: "live", item });
      expect(cache.itemIds()).toEqual([itemId(7)]);
      cache.saveItem({ id: itemId(7), revision: 2, seq: 5, deleted: true, enc_version: 1, size_bytes: 0, created_at: "c", updated_at: "u", dek_wrapped: null, blob: null });
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ id: itemId(7), revision: 2, seq: 5, deleted: true });
      expect(cache.item(itemId(7))).toEqual({ kind: "deleted", id: itemId(7), revision: 2, seq: 5 });
    } finally {
      await api.close();
    }
  });

  it("an id that is not an item id is refused", () => {
    cache.saveState(cache.state());
    mkdirSync(join(vaultDir(VAULT_1), "items"), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "items", "notes.txt"), "x");
    expect(cache.itemIds()).toEqual([]);
    for (const method of [() => cache.item("../../etc/passwd"), () => cache.accepted("../x"), () => cache.saveRefused(stored("../x")), () => cache.removeRefused("not-an-id")]) {
      expect(method).toThrow(CacheError);
    }
  });

  it("an item file that cannot be read is an error that names the file", () => {
    mkdirSync(join(vaultDir(VAULT_1), "items"), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "items", `${itemId(7)}.json`), "not json");
    expect(() => cache.item(itemId(7))).toThrow(/cannot be read/);
    expect(() => cache.item(itemId(7))).toThrow(itemId(7));
    expect(cache.itemIds()).toEqual([itemId(7)]);
  });

  it.skipIf(asRoot)("a version file that is there but cannot be read is an error of the cache that names the file", () => {
    cache.saveAccepted(stored(itemId(7)));
    const file = join(vaultDir(VAULT_1), "accepted", `${itemId(7)}.json`);
    chmodSync(file, 0o000);
    const error = caught(() => cache.accepted(itemId(7)));
    chmodSync(file, 0o600);
    expect(error).toBeInstanceOf(CacheError);
    expect((error as Error).message).toContain(file);
    expect(cache.accepted(itemId(7))).toEqual(stored(itemId(7)));
  });

  it.skipIf(asRoot)("a folder of the cache that is there but cannot be read is an error that names it: never an empty list", () => {
    mkdirSync(join(vaultDir(VAULT_1), "accepted"), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "accepted", `${itemId(7)}.json`), "x");
    const folder = join(vaultDir(VAULT_1), "accepted");
    chmodSync(folder, 0o000);
    const error = caught(() => cache.acceptedIds());
    chmodSync(folder, 0o700);
    expect(error).toBeInstanceOf(CacheError);
    expect((error as Error).message).toContain(folder);
    expect(cache.acceptedIds()).toEqual([itemId(7)]);
  });
});

describe("accepted and refused versions", () => {
  it("accepted/<id>.json and refused/<id>.json each hold one version of an item, apart from items/, and are listed and removed by id", () => {
    const blobOf = (text: string): string => Buffer.from(text).toString("base64");
    const ours = stored(itemId(1), blobOf("ours"));
    const theirs = stored(itemId(1), blobOf("theirs"), 4);
    cache.saveItem(theirs);
    cache.saveAccepted(ours);
    cache.saveRefused(stored(itemId(2), blobOf("kept"), 3));
    expect(cache.accepted(itemId(1))).toEqual(ours);
    expect(cache.refused(itemId(1))).toBeNull();
    expect(cache.refused(itemId(2))).toMatchObject({ blob: blobOf("kept"), revision: 3 });
    expect(cache.accepted(itemId(2))).toBeNull();
    expect(cache.acceptedIds()).toEqual([itemId(1)]);
    expect(cache.refusedIds()).toEqual([itemId(2)]);
    // What the server answered last is its own file: the accepted version does not replace it.
    expect(cache.item(itemId(1))).toEqual({ kind: "live", item: theirs });
    cache.removeAccepted(itemId(1));
    cache.removeRefused(itemId(2));
    expect(cache.acceptedIds()).toEqual([]);
    expect(cache.refusedIds()).toEqual([]);
    expect(readdirSync(join(vaultDir(VAULT_1), "accepted")).sort()).toEqual([]);
  });

  it("a version file that is not an item cannot be read", () => {
    mkdirSync(join(vaultDir(VAULT_1), "accepted"), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "accepted", `${itemId(7)}.json`), JSON.stringify({ id: itemId(7) }));
    expect(() => cache.accepted(itemId(7))).toThrow(CacheError);
  });
});

describe("the trash", () => {
  const blobOf = (text: string): string => Buffer.from(text).toString("base64");
  const first = stored(itemId(1), blobOf("first"));
  const second = stored(itemId(1), blobOf("second"), 3);
  const hashOf = (item: VaultItem): string => containerSha256(item)!;
  const day = (hours: number): Date => new Date(Date.parse("2026-12-17T14:30:05Z") + hours * 3_600_000);
  const copy = (item: VaultItem, why: "delete" | "replaced", came: Date) => ({ item, cameAt: came.toISOString(), why });
  const trashDir = (of: VaultCache = cache): string => join(of.dir, "trash");
  /** Every file under a folder. */
  const filesUnder = (root: string): string[] => readdirSync(root, { recursive: true, encoding: "utf8" }).map((name) => join(root, name)).filter((path) => statSync(path).isFile());

  it("trash/<id>/<sha256>.json holds one copy per container, with the day it came and why; the folders are 0700 and a copy 0600", () => {
    expect(cache.addTrashCopy(first, "delete", day(0))).toBe("written");
    expect(cache.addTrashCopy(second, "replaced", day(1))).toBe("written");
    expect(cache.trashIds()).toEqual([itemId(1)]);
    expect(cache.trashCopies(itemId(1))).toEqual([copy(first, "delete", day(0)), copy(second, "replaced", day(1))]);
    const file = join(trashDir(), itemId(1), `${hashOf(first)}.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ item: first, came_at: day(0).toISOString(), why: "delete" });
    expect([mode(trashDir()), mode(join(trashDir(), itemId(1))), mode(file)]).toEqual([0o700, 0o700, 0o600]);
    // Ciphertext only: what the container holds is in no file of the trash.
    for (const path of filesUnder(trashDir())) expect(readFileSync(path).includes(Buffer.from("first")) || readFileSync(path).includes(Buffer.from("second")), path).toBe(false);
    expect(cache.accepted(itemId(1))).toBeNull();
  });

  it("`trash` answers the copy of the delete, the last that came; an id with only earlier texts has none", () => {
    cache.addTrashCopy(second, "replaced", day(0));
    expect(cache.trash(itemId(1))).toBeNull();
    cache.addTrashCopy(first, "delete", day(1));
    expect(cache.trash(itemId(1))).toEqual(copy(first, "delete", day(1)));
    expect(cache.trashCopies(itemId(9))).toEqual([]);
    expect(cache.trash(itemId(9))).toBeNull();
  });

  it("an entry of a trash made before copies were kept apart (trash/<id>.json) is still read: as the copy of a delete, with the day of the file", () => {
    mkdirSync(trashDir(), { recursive: true });
    const old = join(trashDir(), `${itemId(1)}.json`);
    writeFileSync(old, JSON.stringify({ item: first, deleted_at: "2026-11-01T10:00:00.000Z" }));
    // The server's time of the delete no longer decides: the day the copy came to this machine does. For such a file that is the day of the file.
    utimesSync(old, day(-48), day(-48));
    const ofOld = cache.trashCopies(itemId(1));
    expect(ofOld.map((one) => [one.item, one.why, Date.parse(one.cameAt)])).toEqual([[first, "delete", day(-48).getTime()]]);
    expect(cache.trash(itemId(1))).toEqual(ofOld[0]);
    expect(cache.trashIds()).toEqual([itemId(1)]);
    expect([cache.hasTrashCopy(itemId(1), hashOf(first)), cache.hasTrashCopy(itemId(1), hashOf(second))]).toEqual([true, false]);
    // A copy of another container is kept next to it, and the two are told apart.
    expect(cache.addTrashCopy(second, "replaced", day(1))).toBe("written");
    expect(cache.trashCopies(itemId(1))).toEqual([ofOld[0], copy(second, "replaced", day(1))]);
    expect(existsSync(old)).toBe(true);
    // One of them leaves by its container, the other with the item.
    cache.removeTrashCopy(itemId(1), hashOf(second));
    expect(cache.trashCopies(itemId(1))).toEqual([ofOld[0]]);
    expect(existsSync(join(trashDir(), itemId(1)))).toBe(false);
    cache.removeTrash(itemId(1));
    expect([cache.trashIds(), existsSync(old)]).toEqual([[], false]);
    // A file without a time is not a copy that can be read: it is skipped, with one warning line.
    writeFileSync(old, JSON.stringify({ item: first, deleted_at: "yesterday" }));
    expect(cache.trashCopies(itemId(1))).toEqual([]);
    const said = cache.takeSkippedFiles();
    expect(said).toEqual([`Skipped a copy of the trash that cannot be read: ${old}.`]);
    expect(cache.takeSkippedFiles()).toEqual([]);
  });

  it("a copy file that cannot be read is skipped with one warning line, and the copies that can be read stay", () => {
    cache.addTrashCopy(first, "delete", day(0));
    cache.addTrashCopy(second, "replaced", day(1));
    const file = join(trashDir(), itemId(1), `${hashOf(second)}.json`);
    for (const bad of [{ item: second, came_at: "yesterday", why: "delete" }, { item: second, came_at: day(0).toISOString(), why: "lost" }, { came_at: day(0).toISOString(), why: "delete" }]) {
      // Each command of the CLI opens the cache anew, so each finds the damaged file once.
      const fresh = new VaultCache(VAULT_1);
      writeFileSync(file, JSON.stringify(bad));
      expect(fresh.trashCopies(itemId(1)), JSON.stringify(bad)).toEqual([copy(first, "delete", day(0))]);
      expect(fresh.takeSkippedFiles()).toEqual([`Skipped a copy of the trash that cannot be read: ${file}.`]);
    }
    // Whole again, it is a copy again.
    writeFileSync(file, JSON.stringify({ item: second, came_at: day(1).toISOString(), why: "replaced" }));
    expect(cache.trashCopies(itemId(1))).toEqual([copy(first, "delete", day(0)), copy(second, "replaced", day(1))]);
    expect(cache.takeSkippedFiles()).toEqual([]);
  });

  it("a file of the trash that is not a copy (.DS_Store, a temp file) is skipped with one warning line, and takes no room in the bounds", () => {
    const bounded = new VaultCache(VAULT_1, join(env.home(), "skipping"), { copies: 1, bytes: 1_000_000 });
    mkdirSync(trashDir(bounded), { recursive: true });
    writeFileSync(join(trashDir(bounded), ".DS_Store"), "");
    writeFileSync(join(trashDir(bounded), `${itemId(1)}.json.0123456789abcdef.tmp`), "");
    // The trash takes its one copy: the two files take no room in the bounds.
    expect(bounded.addTrashCopy(first, "delete", day(0))).toBe("written");
    const third = stored(itemId(3), blobOf("third"));
    expect(bounded.addTrashCopy(third, "delete", day(2))).toBe("failed");
    const said = bounded.takeSkippedFiles();
    expect(said).toHaveLength(2);
    for (const line of said) expect(line).toMatch(/^Skipped a file of the trash that is not a copy: .+\.(DS_Store|tmp)\.$/);
    // Said once: the lines are taken.
    expect(bounded.takeSkippedFiles()).toEqual([]);
    // The copy itself is still there, read with no warning.
    expect(bounded.trashCopies(itemId(1))).toEqual([copy(first, "delete", day(0))]);
    expect(bounded.takeSkippedFiles()).toEqual([]);
  });

  it("addTrashCopy answers written, there or failed: a copy of that container already in the trash gets nothing, and the trash at its bound of copies takes no more", () => {
    const bounded = new VaultCache(VAULT_1, join(env.home(), "bounded"), { copies: 2, bytes: 1_000_000 });
    expect(bounded.addTrashCopy(first, "delete", day(0))).toBe("written");
    // "A rule sends nothing to the trash when a copy of that container is in the trash already."
    expect(bounded.addTrashCopy(first, "replaced", day(25))).toBe("there");
    expect(bounded.trashCopies(itemId(1))).toEqual([copy(first, "delete", day(0))]);
    expect(bounded.addTrashCopy(second, "replaced", day(1))).toBe("written");
    // Two copies is this trash's bound: the next is not written, and nothing changed.
    const third = stored(itemId(3), blobOf("third"));
    expect(bounded.addTrashCopy(third, "delete", day(2))).toBe("failed");
    expect(bounded.trashIds()).toEqual([itemId(1)]);
    expect(existsSync(join(trashDir(bounded), itemId(3)))).toBe(false);
    // Room again: it is written.
    bounded.removeTrashCopy(itemId(1), hashOf(first));
    expect(bounded.addTrashCopy(third, "delete", day(2))).toBe("written");
    // With the bounds not asked, a copy is written whatever the trash holds.
    const fourth = stored(itemId(4), blobOf("fourth"));
    expect(bounded.addTrashCopy(fourth, "delete", day(3))).toBe("failed");
    expect(bounded.addTrashCopy(fourth, "delete", day(3), { bounds: false })).toBe("written");
    expect(bounded.trashIds()).toEqual([itemId(1), itemId(3), itemId(4)]);
  });

  it("the bound of bytes counts the files of the trash", () => {
    cache.addTrashCopy(first, "delete", day(0));
    const oneFile = statSync(join(trashDir(), itemId(1), `${hashOf(first)}.json`)).size;
    const tight = new VaultCache(VAULT_1, join(env.home(), "tight"), { copies: 1_000, bytes: oneFile * 2 - 1 });
    expect(tight.addTrashCopy(first, "delete", day(0))).toBe("written");
    expect(tight.addTrashCopy(second, "replaced", day(1))).toBe("failed");
    // A copy that is there already is found before the bounds are asked.
    expect(tight.addTrashCopy(first, "replaced", day(1))).toBe("there");
    tight.removeTrash(itemId(1));
    expect(tight.addTrashCopy(second, "replaced", day(1))).toBe("written");
  });

  it("no container over the size limit of section 3 is kept in the trash: it is a copy that cannot be added", () => {
    // A container two bytes over the limit, as a base64 blob without padding.
    const over = stored(itemId(1), "A".repeat(Math.ceil((ITEM_MAX_CONTAINER_BYTES + 1) * 4 / 3 / 4) * 4));
    expect(containerSha256(over)).toHaveLength(64);
    expect(cache.addTrashCopy(over, "delete", day(0))).toBe("failed");
    expect(cache.trashIds()).toEqual([]);
    // The size limit is one of the bounds: with them not asked, a tombstone's copy is written as before this change.
    expect(cache.addTrashCopy(over, "delete", day(0), { bounds: false })).toBe("written");
  }, 60_000);

  it("a write that fails answers failed: the copy is not there, no temp file is left, and nothing that needed it may go on", () => {
    // Where the copy would go, something else is: its path is taken by a folder.
    mkdirSync(join(trashDir(), itemId(1), `${hashOf(first)}.json`), { recursive: true });
    writeFileSync(join(trashDir(), itemId(1), `${hashOf(first)}.json`, "taken"), "");
    expect(cache.addTrashCopy(first, "delete", day(0))).toBe("failed");
    expect(existsSync(join(trashDir(), itemId(1), `${hashOf(second)}.json`))).toBe(false);
    expect(readdirSync(trashDir(), { recursive: true, encoding: "utf8" }).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  describe("a link in the trash is refused, never followed", () => {
    let outside: string;
    beforeEach(() => {
      outside = join(cache.dir, "..", "outside-of-the-vault");
      mkdirSync(outside, { recursive: true });
    });

    it("a link at trash/<id> pointing out of the vault: nothing is written through it", () => {
      mkdirSync(join(trashDir()), { recursive: true });
      symlinkSync(outside, join(trashDir(), itemId(1)));
      expect(() => cache.addTrashCopy(first, "delete", day(0))).toThrow(CacheError);
      expect(() => cache.trashCopies(itemId(1))).toThrow(CacheError);
      expect(() => cache.trashIds()).toThrow(CacheError);
      // The folder the link points at holds nothing: nothing was read or written through the link.
      expect(filesUnder(outside)).toEqual([]);
    });

    it("a link at a copy's path pointing at a well-formed copy of another note: it is not taken for the copy, and the copy is not written over it", () => {
      cache.addTrashCopy(second, "delete", day(0));
      const ofAnother = join(trashDir(), itemId(1), `${hashOf(second)}.json`);
      mkdirSync(join(trashDir(), itemId(1)), { recursive: true });
      symlinkSync(ofAnother, join(trashDir(), itemId(1), `${hashOf(first)}.json`));
      expect(() => cache.hasTrashCopy(itemId(1), hashOf(first))).toThrow(CacheError);
      expect(() => cache.addTrashCopy(first, "replaced", day(1))).toThrow(CacheError);
      // The linked copy of the other note is untouched.
      expect(cache.hasTrashCopy(itemId(1), hashOf(second))).toBe(true);
    });

    it("a link at trash/ itself, and one at the old layout's trash/<id>.json: refused, and nothing is read through them", () => {
      mkdirSync(cache.dir, { recursive: true });
      symlinkSync(outside, join(cache.dir, "trash"));
      expect(() => cache.addTrashCopy(first, "delete", day(0))).toThrow(CacheError);
      expect(filesUnder(outside)).toEqual([]);
      // The other shape: a link where the old layout kept the copy of a delete. Every read refuses it; the listing of ids reads no bytes and names the id.
      rmSync(join(cache.dir, "trash"), { force: true });
      mkdirSync(trashDir(), { recursive: true });
      writeFileSync(join(outside, "old.json"), JSON.stringify({ item: first, deleted_at: day(-48).toISOString() }));
      symlinkSync(join(outside, "old.json"), join(trashDir(), `${itemId(1)}.json`));
      expect(cache.trashIds()).toEqual([itemId(1)]);
      expect(() => cache.trashCopies(itemId(1))).toThrow(CacheError);
      expect(() => cache.hasTrashCopy(itemId(1), hashOf(first))).toThrow(CacheError);
    });
  });
});

describe("the hash of a container", () => {
  it("is the SHA-256 of the container's bytes, and null for a blob that is not base64", () => {
    const bytes = Buffer.from("a container's bytes");
    expect(containerSha256({ blob: bytes.toString("base64") })).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(containerSha256({ blob: bytes.toString("base64") })).toHaveLength(64);
    expect(containerSha256({ blob: "not base64!" })).toBeNull();
  });
});

describe("files on disk", () => {
  it("new folders are 0700 and new files 0600, and a write leaves no temp file behind", () => {
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 1, pulled_at: null, outbox: [pending(3)], counts: {}, containers: {}, marks: {} });
    cache.saveItem(stored(itemId(3)));
    cache.saveAccepted(stored(itemId(3)));
    expect(mode(vaultsRoot())).toBe(0o700);
    expect(mode(vaultDir(VAULT_1))).toBe(0o700);
    expect(mode(join(vaultDir(VAULT_1), "state.json"))).toBe(0o600);
    expect(mode(join(vaultDir(VAULT_1), "items"))).toBe(0o700);
    expect(mode(join(vaultDir(VAULT_1), "items", `${itemId(3)}.json`))).toBe(0o600);
    expect(mode(join(vaultDir(VAULT_1), "accepted", `${itemId(3)}.json`))).toBe(0o600);
    expect(readdirSync(vaultDir(VAULT_1)).sort()).toEqual(["accepted", "items", "state.json"]);
  });

  it("a file that was already there with wider permissions is replaced by a 0600 one", () => {
    mkdirSync(vaultDir(VAULT_1), { recursive: true, mode: 0o700 });
    writeFileSync(join(vaultDir(VAULT_1), "state.json"), "{}", { mode: 0o644 });
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} });
    expect(mode(join(vaultDir(VAULT_1), "state.json"))).toBe(0o600);
  });

  it("a write that fails leaves the old file as it was", () => {
    cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 5, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} });
    const before = readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8");
    expect(() => cache.saveState({ v: 1, vault_id: VAULT_1, cursor: 6, pulled_at: null, outbox: [{ ...pending(1), blob: 7 as unknown as string }], counts: {}, containers: {}, marks: {} })).toThrow(CacheError);
    expect(readFileSync(join(vaultDir(VAULT_1), "state.json"), "utf8")).toBe(before);
    expect(readdirSync(vaultDir(VAULT_1)).filter((name) => name.includes("tmp"))).toEqual([]);
  });
});

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function mkdtemp(): string {
  return `${env.home()}/elsewhere`;
}
