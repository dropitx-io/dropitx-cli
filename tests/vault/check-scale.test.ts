/**
 * The check on a first pull of many notes (src/vault/sync.ts, `verifyUnlocked`). It
 * accepts every note, and it saves the state at most once per 100 accepted items and once
 * at the end of the pass: a vault of 2,000 notes does not rewrite a `state.json` that grows
 * 2,000 times. The time of the pull and of the check is printed with the test, so one build
 * can be compared with another on the same machine.
 */
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type UnlockedAccount, unlockAccountKey } from "../../src/account-key.js";
import { VaultCache } from "../../src/vault/cache.js";
import { buildIndex } from "../../src/vault/index.js";
import { pullUnlocked, verifyUnlocked } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

useIsolatedHome();

const NOTES = 2_000;
const NOW = new Date("2026-12-18T00:00:00Z");

let api: FakeApi;
let account: UnlockedAccount;

beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
});
afterEach(async () => {
  account?.wipe();
  await api?.close();
});

/** Puts `count` notes on the server, each a device's first version of its own note. */
async function seed(count: number): Promise<void> {
  for (let at = 0; at < count; at += 200) {
    await Promise.all(Array.from({ length: Math.min(200, count - at) }, (_, n) => api.seal(VAULT_1, `---\npath: notes/${at + n}.md\ndx-save-count: 1\n---\nNote ${at + n}.\n`, { id: itemId(at + n + 1) })));
  }
}

describe("the check on a first pull of 2,000 notes", () => {
  it("saves the state at most once per 100 accepted items and once at the end: at most 21 saves", async () => {
    await seed(NOTES);
    const cache = new VaultCache(VAULT_1);
    let started = performance.now();
    await pullUnlocked(cache, { now: () => NOW });
    const pullMs = performance.now() - started;
    const saves = vi.spyOn(VaultCache.prototype, "saveState");
    started = performance.now();
    const found = await verifyUnlocked(cache, account, { now: () => NOW });
    const checkMs = performance.now() - started;
    const stateSaves = saves.mock.calls.length;
    saves.mockRestore();
    started = performance.now();
    const index = await buildIndex(cache, account);
    const indexMs = performance.now() - started;
    console.log(`[check-scale] ${NOTES} notes on a first pull: pull ${pullMs.toFixed(0)} ms, check ${checkMs.toFixed(0)} ms with ${stateSaves} saves of the state, index ${indexMs.toFixed(0)} ms`);
    expect(found).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
    expect([cache.acceptedIds().length, Object.keys(cache.state().counts).length, index.notes.length, index.unreadable]).toEqual([NOTES, NOTES, NOTES, 0]);
    // Every count is on disk after the pass, and the next pass has nothing to do and saves nothing.
    expect(Object.values(cache.state().counts).every((count) => count === 1)).toBe(true);
    const again = vi.spyOn(VaultCache.prototype, "saveState");
    expect(await verifyUnlocked(cache, account, { now: () => NOW })).toEqual({ refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] });
    expect(again.mock.calls.length).toBe(0);
    again.mockRestore();
    expect(stateSaves).toBeLessThanOrEqual(Math.floor(NOTES / 100) + 1);
  }, 180_000);
});
