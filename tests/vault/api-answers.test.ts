/**
 * NEX-140 part 2 (PR 1): W7 (429 Retry-After hold across runs) and W8 (marks and stop rules
 * for 400, 401, 403, 404, 413 and 5xx), per docs/vault-item-format.md section 9 ("Other
 * answers to a write" and "Other answers of the API").
 */
import { afterEach, describe, expect, it } from "vitest";
import { type UnlockedAccount, unlockAccountKey } from "../../src/account-key.js";
import { VaultCache } from "../../src/vault/cache.js";
import { VaultClientError, getChanges, putItem } from "../../src/vault/client.js";
import { buildIndex } from "../../src/vault/index.js";
import { pullUnlocked, pushPulled, pushUnlocked, restoreTrashed, stageWrite, verifyUnlocked, type PushDependencies } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

useIsolatedHome();

const NOW = new Date("2027-01-03T00:00:00.000Z");
const WRAP = "A".repeat(80);

let api: FakeApi | null = null;
let account: UnlockedAccount | null = null;

async function start(): Promise<void> {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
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
const deps = (now: () => Date = () => NOW): PushDependencies => ({ unlock: async () => account!, keyAtHand: true, now });

function dxe1Container(plainLen: number): Uint8Array {
  const count = Math.max(1, Math.ceil(plainLen / 1048576));
  const out = Buffer.alloc(16 + 32 * count + plainLen);
  out.write("DXE1", 0, "latin1");
  out.writeUInt32BE(1048576, 4);
  out.writeBigUInt64BE(BigInt(plainLen), 8);
  return new Uint8Array(out);
}

const puts = (): number => api!.state.log.filter((r) => r.method === "PUT").length;

async function pulled(items: { id: string; path: string; body?: string }[]): Promise<VaultCache> {
  for (const item of items) await api!.seal(VAULT_1, note(item.path, item.body ?? "First."), { id: item.id });
  const local = cache();
  await pullUnlocked(local, { now: () => NOW });
  await verifyUnlocked(local, account!, { now: () => NOW });
  return local;
}

afterEach(async () => {
  process.env.DROPITX_API_KEY = "shk_test";
  await stop();
});

describe("W7: 429 Retry-After hold across runs", () => {
  it("429 ends the run with no sleep or retry, persists Retry-After in state, marks unpushed notes, blocks writes in later runs until the time passes, then pushes and clears the mark", async () => {
    await start();
    try {
      const local = await pulled([
        { id: itemId(1), path: "a.md" },
        { id: itemId(2), path: "b.md" },
      ]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edit 1.", 2) }, { now: () => NOW });
      await stageWrite(local, account!, { id: itemId(2), baseRevision: 1, content: note("b.md", "Edit 2.", 2) }, { now: () => NOW });
      const beforePuts = puts();
      let injected = false;
      api!.setOverride((req) => {
        if (req.method !== "PUT" || injected) return undefined;
        injected = true;
        return { status: 429, json: { detail: { code: "rate_limit_exceeded" } }, headers: { "Retry-After": "30" } };
      });

      const first = await pushPulled(local, deps());
      // Section 9: no sleep, no retry; run ends right away; only one PUT attempted.
      expect(puts()).toBe(beforePuts + 1);
      expect(first.pushed).toEqual([]);
      expect(first.waiting).toBe(2);
      expect(first.failure).toContain("wait 30 seconds");
      // Both unpushed notes are marked and the hold is saved in state.
      expect(local.state().marks).toEqual({
        [itemId(1)]: ["rate-limited"],
        [itemId(2)]: ["rate-limited"],
      });
      const held = local.state();
      expect("writeHoldUntil" in held ? held.writeHoldUntil : undefined).toBe(new Date(NOW.getTime() + 30_000).toISOString());
      expect((await buildIndex(local, account!)).noteAt("a.md")?.marks).toContain("rate-limited");
      expect((await buildIndex(local, account!)).noteAt("b.md")?.marks).toContain("rate-limited");

      // A later run 10 seconds later (before Retry-After) sends NO write at all and changes nothing.
      const beforeHoldPuts = puts();
      const duringHold = await pushUnlocked(local, deps(() => new Date(NOW.getTime() + 10_000)));
      expect(puts()).toBe(beforeHoldPuts);
      expect(duringHold.pushed).toEqual([]);
      expect(duringHold.waiting).toBe(2);
      expect(duringHold.failure).toContain("20 seconds");
      expect(local.state().outbox).toHaveLength(2);

      // Exactly at Retry-After (t + 30s): the hold has passed, both entries push, and the marks clear.
      const afterHold = await pushUnlocked(local, deps(() => new Date(NOW.getTime() + 30_000)));
      expect(afterHold.failure).toBeUndefined();
      expect(afterHold.pushed).toEqual([
        { id: itemId(1), revision: 2 },
        { id: itemId(2), revision: 2 },
      ]);
      expect(afterHold.waiting).toBe(0);
      expect(local.state().outbox).toEqual([]);
      expect(local.state().marks).toEqual({});
      const cleared = local.state();
      expect("writeHoldUntil" in cleared ? cleared.writeHoldUntil : undefined).toBeUndefined();
    } finally {
      await stop();
    }
  });

  it("429 on a new note keeps the note in outbox marked rate-limited, blocks restore while held, and pushes after Retry-After", async () => {
    await start();
    try {
      await api!.seal(VAULT_1, note("del.md", "Gone."), { id: itemId(2) });
      const local = await pulled([{ id: itemId(2), path: "del.md", body: "Gone." }]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 0, content: note("new.md", "Fresh.", 1) }, { now: () => NOW });
      api!.state.limits.writesLeft = 0;
      api!.state.limits.retryAfter = 15;

      const first = await pushPulled(local, deps());
      expect(first.pushed).toEqual([]);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["rate-limited"] });
      // The new note (not yet accepted) is visible in the index with its rate-limited mark.
      expect((await buildIndex(local, account!)).noteAt("new.md")?.marks).toContain("rate-limited");

      // Delete item 2 on the server and pull while hold is still active (reads are allowed; tombstone copy is in trash).
      api!.tombstone(VAULT_1, itemId(2));
      await pullUnlocked(local, { now: () => new Date(NOW.getTime() + 2_000) });
      // Before Retry-After (t + 5s): restore refuses to send a write.
      const beforeRestorePuts = puts();
      const restored = await restoreTrashed(local, account!, itemId(2), deps(() => new Date(NOW.getTime() + 5_000)));
      expect(puts()).toBe(beforeRestorePuts);
      expect(restored.kind).toBe("failed");

      // After Retry-After (t + 15s): push succeeds and clears the mark.
      api!.state.limits.writesLeft = 10;
      const second = await pushUnlocked(local, deps(() => new Date(NOW.getTime() + 15_000)));
      expect(second.failure).toBeUndefined();
      expect(second.pushed).toEqual([{ id: itemId(1), revision: 1 }]);
      expect(local.state().marks).toEqual({});
    } finally {
      await stop();
    }
  });
});

describe("W8: answers that leave a note not pushed", () => {
  it("client distinguishes HTTP 400 bad_request from local bad_request, and 404 vault_not_found / item_not_found / codeless vault route 404", async () => {
    await start();
    try {
      // Local invalid id stays bad_request_local.
      await expect(getChanges("../bad", 0)).rejects.toMatchObject({ kind: "bad_request_local" });
      // Server 400 on PUT is bad_request with status 400.
      api!.setOverride((req) => (req.method === "PUT" ? { status: 400, json: { detail: { code: "bad_container" } } } : undefined));
      await expect(putItem(VAULT_1, itemId(1), { container: dxe1Container(10), dekWrapped: Buffer.from(WRAP, "base64url"), expectedRevision: 0 })).rejects.toMatchObject({
        kind: "bad_request",
        status: 400,
        code: "bad_container",
      });
      // 404 vault_not_found -> vault_not_found.
      api!.setOverride(() => undefined);
      await expect(getChanges(VAULT_2, 0)).rejects.toMatchObject({ kind: "vault_not_found", code: "vault_not_found" });
      // 404 with no code on a vault route -> vault_not_found (section 9).
      api!.setOverride((req) => (req.path.includes("/changes") ? { status: 404, json: { detail: "Not found" } } : undefined));
      const noCode = (await getChanges(VAULT_1, 0).catch((e: unknown) => e)) as VaultClientError;
      expect(noCode.kind).toBe("vault_not_found");
      // 404 item_not_found -> item_not_found.
      api!.setOverride((req) => (req.method === "PUT" ? { status: 404, json: { detail: { code: "item_not_found" } } } : undefined));
      await expect(putItem(VAULT_1, itemId(1), { container: dxe1Container(10), dekWrapped: Buffer.from(WRAP, "base64url"), expectedRevision: 1 })).rejects.toMatchObject({
        kind: "item_not_found",
        code: "item_not_found",
      });
    } finally {
      await stop();
    }
  });

  it("400 on write marks the entry server-refused, stops further writes in the run, and later push does not resend it automatically", async () => {
    await start();
    try {
      const local = cache();
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 0, content: note("a.md", "One.", 1) }, { now: () => NOW });
      await stageWrite(local, account!, { id: itemId(2), baseRevision: 0, content: note("b.md", "Two.", 1) }, { now: () => NOW });
      api!.setOverride((req) => (req.method === "PUT" && req.path.includes(itemId(1)) ? { status: 400, json: { detail: { code: "bad_container" } } } : undefined));

      const first = await pushPulled(local, deps());
      expect(first.pushed).toEqual([]);
      expect(puts()).toBe(1);
      expect(first.failure).toContain("refused the request");
      expect(local.state().marks).toEqual({ [itemId(1)]: ["server-refused"] });
      expect((await buildIndex(local, account!)).notes.find((n) => n.id === itemId(1))?.marks).toContain("server-refused");

      // Later push skips the 400-refused entry and sends item 2 instead.
      api!.setOverride(() => undefined);
      const beforeSecond = puts();
      const second = await pushPulled(local, deps());
      expect(second.pushed).toEqual([{ id: itemId(2), revision: 1 }]);
      expect(puts()).toBe(beforeSecond + 1);
      expect(local.state().outbox.map((e) => e.id)).toEqual([itemId(1)]);
    } finally {
      await stop();
    }
  });

  it("400 on pull ends the pull, leaves cursor unchanged, and marks waiting notes server-refused", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md" }]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edit.", 2) }, { now: () => NOW });
      const cursorBefore = local.state().cursor;
      api!.setOverride((req) => (req.path.includes("/changes") ? { status: 400, json: { detail: { code: "invalid_cursor" } } } : undefined));

      const res = await pushUnlocked(local, deps());
      expect(puts()).toBe(0);
      expect(local.state().cursor).toBe(cursorBefore);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["server-refused"] });
      expect(res.failure).toBeDefined();
    } finally {
      await stop();
    }
  });

  it("401 on write or pull ends the run, changes nothing held, marks unpushed notes auth-required, and retries cleanly once fixed", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md" }]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edit.", 2) }, { now: () => NOW });
      process.env.DROPITX_API_KEY = "shk_wrong";

      const failed = await pushUnlocked(local, deps());
      expect(failed.pushed).toEqual([]);
      expect(local.state().outbox).toHaveLength(1);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["auth-required"] });

      // Once signed in again, push succeeds and clears the mark.
      process.env.DROPITX_API_KEY = "shk_test";
      const ok = await pushUnlocked(local, deps());
      expect(ok.failure).toBeUndefined();
      expect(ok.pushed).toEqual([{ id: itemId(1), revision: 2 }]);
      expect(local.state().marks).toEqual({});
    } finally {
      await stop();
    }
  });

  it("403 team_key_not_allowed and insufficient_scope end the run, change nothing, and mark unpushed notes key-not-allowed", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md" }]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edit.", 2) }, { now: () => NOW });

      process.env.DROPITX_API_KEY = "sht_test";
      const team = await pushUnlocked(local, deps());
      expect(team.pushed).toEqual([]);
      expect(local.state().outbox).toHaveLength(1);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["key-not-allowed"] });

      process.env.DROPITX_API_KEY = "shk_readonly";
      const scope = await pushUnlocked(local, deps());
      expect(scope.pushed).toEqual([]);
      expect(local.state().outbox).toHaveLength(1);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["key-not-allowed"] });

      // With a write key, push succeeds and clears the mark.
      process.env.DROPITX_API_KEY = "shk_test";
      const ok = await pushUnlocked(local, deps());
      expect(ok.pushed).toEqual([{ id: itemId(1), revision: 2 }]);
      expect(local.state().marks).toEqual({});
    } finally {
      await stop();
    }
  });

  it("404 vault_not_found ends the run, keeps vault and outbox untouched, and marks unpushed notes vault-not-found", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md" }]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edit.", 2) }, { now: () => NOW });
      api!.state.vaults.delete(VAULT_1);

      const res = await pushUnlocked(local, deps());
      expect(res.pushed).toEqual([]);
      expect(puts()).toBe(0);
      expect(local.state().outbox).toHaveLength(1);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["vault-not-found"] });
      expect(local.accepted(itemId(1))).not.toBeNull();
    } finally {
      await stop();
    }
  });

  it("413 storage_limit marks the note storage-limit and makes no more pushes in that run", async () => {
    await start();
    try {
      const local = cache();
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 0, content: note("a.md", "One.", 1) }, { now: () => NOW });
      await stageWrite(local, account!, { id: itemId(2), baseRevision: 0, content: note("b.md", "Two.", 1) }, { now: () => NOW });
      api!.state.limits.storageUsedBytes = 1000;
      api!.state.limits.storageLimitBytes = 1200;

      const res = await pushPulled(local, deps());
      expect(res.pushed).toEqual([]);
      expect(puts()).toBe(1);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["storage-limit"] });
      expect(local.state().outbox).toHaveLength(2);
    } finally {
      await stop();
    }
  });

  it("413 item_too_large marks the note item-too-large and sends nothing more for it in that run", async () => {
    await start();
    try {
      const local = cache();
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 0, content: note("a.md", "One.", 1) }, { now: () => NOW });
      api!.state.limits.itemMaxBytes = 100;

      const res = await pushPulled(local, deps());
      expect(res.pushed).toEqual([]);
      expect(puts()).toBe(1);
      expect(local.state().marks).toEqual({ [itemId(1)]: ["item-too-large"] });
      expect(local.state().outbox).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  it("403 item_limit_reached marks the create vault-full and makes no more creates in that run (replaces still go)", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md" }]);
      // Replace of item 1 + two creates (item 2 and item 3).
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited.", 2) }, { now: () => new Date(NOW.getTime() + 1000) });
      await stageWrite(local, account!, { id: itemId(2), baseRevision: 0, content: note("b.md", "New B.", 1) }, { now: () => new Date(NOW.getTime() + 2000) });
      await stageWrite(local, account!, { id: itemId(3), baseRevision: 0, content: note("c.md", "New C.", 1) }, { now: () => new Date(NOW.getTime() + 3000) });
      api!.state.limits.itemLimit = 1;

      const res = await pushPulled(local, deps());
      // Replace of item 1 succeeded; create of item 2 got 403 item_limit_reached; create of item 3 was NOT attempted in this run.
      expect(res.pushed).toEqual([{ id: itemId(1), revision: 2 }]);
      expect(puts()).toBe(2);
      expect(local.state().marks).toEqual({ [itemId(2)]: ["vault-full"] });
      expect(res.failure).toContain("vault is full");
    } finally {
      await stop();
    }
  });

  it("5xx on write ends the run, changes nothing held, and a later run sends the same again", async () => {
    await start();
    try {
      const local = await pulled([{ id: itemId(1), path: "a.md" }]);
      await stageWrite(local, account!, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edit.", 2) }, { now: () => NOW });
      api!.setOverride((req) => (req.method === "PUT" ? { status: 503, json: { detail: "unavailable" } } : undefined));

      const failed = await pushUnlocked(local, deps());
      expect(failed.pushed).toEqual([]);
      expect(failed.failure).toContain("503");
      expect(local.state().outbox).toHaveLength(1);
      expect(local.state().marks).toEqual({});

      api!.setOverride(() => undefined);
      const ok = await pushUnlocked(local, deps());
      expect(ok.failure).toBeUndefined();
      expect(ok.pushed).toEqual([{ id: itemId(1), revision: 2 }]);
    } finally {
      await stop();
    }
  });
});
