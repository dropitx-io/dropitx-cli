/**
 * The fake API's vault routes, checked against dropitx-api docs/API.md at 39ffc39
 * ("Encrypted vaults and sync"): cursor and seq, compare-and-set, tombstones, the
 * 413, 403 and 429 answers, and the request log the plain-text tests read.
 */
import { describe, expect, it } from "vitest";
import { b64urlEncode } from "../../src/crypto/index.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";

const BASE_HEADERS = { Authorization: "Bearer shk_test" };
const auth = (extra: Record<string, string> = {}) => ({ ...BASE_HEADERS, ...extra });

async function json(resp: Response): Promise<Record<string, unknown>> {
  return (await resp.json()) as Record<string, unknown>;
}

/** A container the API would accept: the DXE1 header and the length the header declares. */
function container(plainLen: number): Buffer {
  const count = Math.max(1, Math.ceil(plainLen / 1048576));
  const out = Buffer.alloc(16 + 32 * count + plainLen);
  out.write("DXE1", 0, "latin1");
  out.writeUInt32BE(1048576, 4);
  out.writeBigUInt64BE(BigInt(plainLen), 8);
  return out;
}

const WRAP = b64urlEncode(new Uint8Array(60).fill(9));

async function putItem(
  api: FakeApi,
  vault: string,
  id: string,
  opts: { expectedRevision?: number; dekWrapped?: string; file?: Buffer } = {},
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(opts.file ?? container(300))], { type: "application/octet-stream" }), "container.dxe");
  form.append("dek_wrapped", opts.dekWrapped ?? WRAP);
  if (opts.expectedRevision !== undefined) form.append("expected_revision", String(opts.expectedRevision));
  return fetch(`${api.stub.url}/api/vaults/${vault}/items/${id}`, { method: "PUT", headers: auth(), body: form });
}

async function changes(api: FakeApi, vault: string, since = 0, limit?: number): Promise<Response> {
  const query = new URLSearchParams({ since: String(since), ...(limit === undefined ? {} : { limit: String(limit) }) });
  return fetch(`${api.stub.url}/api/vaults/${vault}/changes?${query}`, { headers: auth() });
}

const detail = (body: Record<string, unknown>) => body.detail as Record<string, unknown>;

describe("vaults", () => {
  it("creates a vault, lists the vaults oldest first with the limit, and refuses one more than the limit with both numbers", async () => {
    const api = await startFakeApi({ vault: false });
    try {
      const created = await fetch(`${api.stub.url}/api/vaults`, { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(created.status).toBe(201);
      const vault = await json(created);
      expect(Object.keys(vault).sort()).toEqual(["created_at", "cursor", "id", "name", "name_dek_wrapped", "updated_at"]);
      expect(vault.cursor).toBe(0);
      expect(vault.name).toBeNull();

      const listed = await json(await fetch(`${api.stub.url}/api/vaults`, { headers: auth() }));
      expect(listed.vault_limit).toBe(1);
      expect((listed.vaults as { id: string }[]).map((v) => v.id)).toEqual([vault.id]);

      const second = await fetch(`${api.stub.url}/api/vaults`, { method: "POST", headers: auth(), body: JSON.stringify({}) });
      expect(second.status).toBe(403);
      expect(detail(await json(second))).toMatchObject({ code: "vault_limit_reached", vault_limit: 1, vault_count: 1 });
    } finally {
      await api.close();
    }
  });

  it("a push with expected_revision 0 creates the item at revision 1, and the vault's cursor moves to its seq", async () => {
    const api = await startFakeApi();
    try {
      const first = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      expect(first.status).toBe(201);
      const meta = await json(first);
      expect(Object.keys(meta).sort()).toEqual(["created_at", "deleted", "enc_version", "id", "revision", "seq", "size_bytes", "updated_at"]);
      expect(meta).toMatchObject({ id: itemId(1), revision: 1, seq: 1, deleted: false, enc_version: 1, size_bytes: 300 + 32 + 16 });

      const replaced = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 1 });
      expect(replaced.status).toBe(200);
      expect(await json(replaced)).toMatchObject({ id: itemId(1), revision: 2, seq: 2 });
      expect((await json(await fetch(`${api.stub.url}/api/vaults/${VAULT_1}`, { headers: auth() }))).cursor).toBe(2);
    } finally {
      await api.close();
    }
  });

  it("of two pushes that name the same revision exactly one wins; the other gets 409 and the item as it is now", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      const mine = container(400);
      const theirs = container(500);
      const [a, b] = [await putItem(api, VAULT_1, itemId(1), { expectedRevision: 1, file: mine }), await putItem(api, VAULT_1, itemId(1), { expectedRevision: 1, file: theirs })];
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      const winnerBytes = a.status === 200 ? mine : theirs;
      const body = detail(await json(loser));
      expect(body.code).toBe("revision_conflict");
      expect(body.current_revision).toBe(2);
      expect((body.current as { revision: number }).revision).toBe(2);
      // The loser's bytes were never written.
      const page = await json(await changes(api, VAULT_1));
      expect((page.items as { blob: string }[])[0].blob).toBe(winnerBytes.toString("base64"));
    } finally {
      await api.close();
    }
  });

  it("a push with expected_revision 0 on an id the vault already holds is a 409 with that item", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      const again = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      expect(again.status).toBe(409);
      expect(detail(await json(again))).toMatchObject({ code: "revision_conflict", current_revision: 1 });
    } finally {
      await api.close();
    }
  });

  it("a push that names a revision the item does not have, an unknown vault or an unknown id is refused with nothing written", async () => {
    const api = await startFakeApi();
    try {
      const stale = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 3 });
      expect(stale.status).toBe(404);
      expect(detail(await json(stale))).toMatchObject({ code: "item_not_found" });
      const noVault = await putItem(api, VAULT_2, itemId(1), { expectedRevision: 0 });
      expect(noVault.status).toBe(404);
      expect(detail(await json(noVault))).toMatchObject({ code: "vault_not_found" });
      expect((await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 })).status).toBe(201);
      const staleReplace = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 2 });
      expect(staleReplace.status).toBe(409);
    } finally {
      await api.close();
    }
  });

  it("refuses a container that is not DXE1 and a wrapped key that is not 60 bytes", async () => {
    const api = await startFakeApi();
    try {
      const bad = Buffer.alloc(300);
      const notDxe = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0, file: bad });
      expect(notDxe.status).toBe(400);
      expect(detail(await json(notDxe))).toMatchObject({ code: "bad_container" });
      const wrongLength = detail(await json(await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0, dekWrapped: b64urlEncode(new Uint8Array(32)) })));
      expect(wrongLength).toMatchObject({ code: "invalid_length" });
    } finally {
      await api.close();
    }
  });
});

describe("changes", () => {
  it("answers oldest first, an item once at its latest revision, tombstones included, and pages by limit with has_more and the cursor", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 }); // seq 1
      await putItem(api, VAULT_1, itemId(2), { expectedRevision: 0 }); // seq 2
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 1 }); // seq 3
      const del = await fetch(`${api.stub.url}/api/vaults/${VAULT_1}/items/${itemId(2)}?expected_revision=1`, { method: "DELETE", headers: auth() });
      expect(del.status).toBe(200);
      expect(await json(del)).toMatchObject({ id: itemId(2), deleted: true, revision: 2, seq: 4 });

      const all = await json(await changes(api, VAULT_1));
      const items = all.items as Record<string, unknown>[];
      expect(items.map((i) => [i.id, i.seq])).toEqual([
        [itemId(1), 3],
        [itemId(2), 4],
      ]);
      expect(all).toMatchObject({ cursor: 4, has_more: false });
      const [live, tomb] = items as { dek_wrapped: string | null; blob: string | null; deleted: boolean; size_bytes: number }[];
      expect(live).toMatchObject({ deleted: false, size_bytes: 300 + 48 });
      expect(live.blob).toBe(container(300).toString("base64"));
      expect(live.dek_wrapped).toBe(WRAP);
      expect(tomb).toMatchObject({ deleted: true, size_bytes: 0, dek_wrapped: null, blob: null });

      const first = await json(await changes(api, VAULT_1, 0, 1));
      expect((first.items as unknown[]).map((i) => (i as { seq: number }).seq)).toEqual([3]);
      expect(first).toMatchObject({ cursor: 3, has_more: true });
      const rest = await json(await changes(api, VAULT_1, first.cursor as number, 1));
      expect((rest.items as unknown[]).map((i) => (i as { seq: number }).seq)).toEqual([4]);
      expect(rest).toMatchObject({ cursor: 4, has_more: false });
    } finally {
      await api.close();
    }
  });

  it("an empty page keeps cursor = since", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      const page = await json(await changes(api, VAULT_1, 1));
      expect(page).toEqual({ items: [], cursor: 1, has_more: false });
    } finally {
      await api.close();
    }
  });

  it("a page stops near its byte cap, but always returns the first item", async () => {
    const api = await startFakeApi();
    try {
      api.state.limits.pageBytes = 1000;
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0, file: container(600) });
      await putItem(api, VAULT_1, itemId(2), { expectedRevision: 0, file: container(600) });
      await putItem(api, VAULT_1, itemId(3), { expectedRevision: 0, file: container(600) });
      const page = await json(await changes(api, VAULT_1, 0, 100));
      expect((page.items as unknown[]).length).toBe(1);
      expect(page.has_more).toBe(true);
    } finally {
      await api.close();
    }
  });

  it("a push at a tombstone's revision restores the item", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      await fetch(`${api.stub.url}/api/vaults/${VAULT_1}/items/${itemId(1)}?expected_revision=1`, { method: "DELETE", headers: auth() });
      const restored = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 2 });
      expect(restored.status).toBe(200);
      expect(await json(restored)).toMatchObject({ id: itemId(1), deleted: false, revision: 3, seq: 3 });
    } finally {
      await api.close();
    }
  });
});

describe("limits", () => {
  it("413 storage_limit with used_bytes and limit_bytes: nothing is written", async () => {
    const api = await startFakeApi();
    try {
      api.state.limits.storageUsedBytes = 1000;
      api.state.limits.storageLimitBytes = 1200;
      const resp = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      expect(resp.status).toBe(413);
      const body = detail(await json(resp));
      expect(body.code).toBe("storage_limit");
      expect(body.used_bytes).toBe(1000);
      expect(body.limit_bytes).toBe(1200);
      expect((await json(await changes(api, VAULT_1))).items).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it("a replace that does not grow the account is allowed at the limit, and one at the limit exactly is allowed", async () => {
    const api = await startFakeApi();
    try {
      api.state.limits.storageUsedBytes = 1000;
      api.state.limits.storageLimitBytes = 1000 + 512 + 348; // exactly one row of a 300-byte container
      expect((await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 })).status).toBe(201);
      expect((await putItem(api, VAULT_1, itemId(1), { expectedRevision: 1, file: container(300) })).status).toBe(200);
      expect((await putItem(api, VAULT_1, itemId(2), { expectedRevision: 0 })).status).toBe(413);
    } finally {
      await api.close();
    }
  });

  it("413 item_too_large with max_bytes", async () => {
    const api = await startFakeApi();
    try {
      api.state.limits.itemMaxBytes = 400;
      const resp = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0, file: container(500) });
      expect(resp.status).toBe(413);
      expect(detail(await json(resp))).toMatchObject({ code: "item_too_large", max_bytes: 400 });
    } finally {
      await api.close();
    }
  });

  it("403 item_limit_reached with item_limit and item_count on a new item only", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      api.state.limits.itemLimit = 1;
      const full = await putItem(api, VAULT_1, itemId(2), { expectedRevision: 0 });
      expect(full.status).toBe(403);
      expect(detail(await json(full))).toMatchObject({ code: "item_limit_reached", item_limit: 1, item_count: 1 });
      expect((await putItem(api, VAULT_1, itemId(1), { expectedRevision: 1 })).status).toBe(200);
    } finally {
      await api.close();
    }
  });

  it("429 with Retry-After once the writes of the minute are used, in seconds or as an HTTP date", async () => {
    const api = await startFakeApi();
    try {
      api.state.limits.writesLeft = 1;
      api.state.limits.retryAfter = 7;
      expect((await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 })).status).toBe(201);
      const limited = await putItem(api, VAULT_1, itemId(2), { expectedRevision: 0 });
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("7");

      api.state.limits.retryAfter = "Thu, 17 Dec 2026 15:00:07 GMT";
      const dated = await putItem(api, VAULT_1, itemId(2), { expectedRevision: 0 });
      expect(dated.headers.get("retry-after")).toBe("Thu, 17 Dec 2026 15:00:07 GMT");
      expect(detail(await json(dated)).code).toBe("rate_limited");
    } finally {
      await api.close();
    }
  });

  it("GET /api/account answers the plan and the storage numbers", async () => {
    const api = await startFakeApi();
    try {
      api.state.limits.storageUsedBytes = 1234;
      api.state.limits.storageLimitBytes = 5000;
      const account = await json(await fetch(`${api.stub.url}/api/account`, { headers: auth() }));
      expect(account).toMatchObject({ plan: "free", plan_name: "Free", storage_used_bytes: 1234, storage_limit_bytes: 5000 });
      expect(account.caps).toEqual({ publish_bytes_max: expect.any(Number), upload_text_bytes_max: expect.any(Number), upload_binary_bytes_max: expect.any(Number), multi_file_member_bytes_max: expect.any(Number), encrypted_container_bytes_max: expect.any(Number), image_bytes_max: expect.any(Number) });
    } finally {
      await api.close();
    }
  });
});

describe("authentication", () => {
  it("the vault routes answer 401 without a key, 403 team_key_not_allowed for a team key and 403 insufficient_scope for a read-only key on a write", async () => {
    const api = await startFakeApi();
    try {
      const none = await fetch(`${api.stub.url}/api/vaults`);
      expect(none.status).toBe(401);
      const team = await fetch(`${api.stub.url}/api/vaults`, { headers: { Authorization: "Bearer sht_test" } });
      expect(team.status).toBe(403);
      expect(detail(await json(team))).toMatchObject({ code: "team_key_not_allowed" });
      const readOnly = await putItem(api, VAULT_1, itemId(1), { expectedRevision: 0 });
      void readOnly;
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(container(300))]), "c.dxe");
      form.append("dek_wrapped", WRAP);
      const scoped = await fetch(`${api.stub.url}/api/vaults/${VAULT_1}/items/${itemId(1)}`, { method: "PUT", headers: { Authorization: "Bearer shk_readonly" }, body: form });
      expect(scoped.status).toBe(403);
      expect(detail(await json(scoped))).toMatchObject({ code: "insufficient_scope", required: "write" });
    } finally {
      await api.close();
    }
  });
});

describe("the request log", () => {
  it("holds every request with its method, path, query, headers and every multipart part, the file part with its name and bytes", async () => {
    const api = await startFakeApi();
    try {
      await putItem(api, VAULT_1, itemId(1), { expectedRevision: 3 });
      await changes(api, VAULT_1, 5, 100);
      const [put, get] = api.state.log.slice(-2);
      expect(put.method).toBe("PUT");
      expect(put.path).toBe(`/api/vaults/${VAULT_1}/items/${itemId(1)}`);
      expect(put.search).toBe("");
      expect(put.headers.authorization).toBe("Bearer shk_test");
      expect(put.parts).toEqual([
        { name: "file", fileName: "container.dxe", type: "application/octet-stream", bytes: container(300) },
        { name: "dek_wrapped", value: WRAP },
        { name: "expected_revision", value: "3" },
      ]);
      expect(get).toMatchObject({ method: "GET", path: `/api/vaults/${VAULT_1}/changes`, search: `?since=5&limit=100` });
    } finally {
      await api.close();
    }
  });

  it("holds a JSON body as text", async () => {
    const api = await startFakeApi({ vault: false });
    try {
      await fetch(`${api.stub.url}/api/vaults`, { method: "POST", headers: auth(), body: JSON.stringify({ name: "abc", name_dek_wrapped: "xyz" }) });
      const post = api.state.log.at(-1)!;
      expect(post.body.toString("utf8")).toBe(JSON.stringify({ name: "abc", name_dek_wrapped: "xyz" }));
      expect(post.parts).toEqual([]);
    } finally {
      await api.close();
    }
  });
});

describe("helpers for the vault tests", () => {
  it("seal() stores a note the account key can open, wrapped for the fake account, and tombstone() deletes it on the server", async () => {
    const api = await startFakeApi();
    try {
      const vault = await api.addVault({ id: VAULT_2, name: "Work notes" });
      expect(vault.name).not.toBeNull();
      const stored = await api.seal(VAULT_2, "---\npath: a.md\n---\nhello\n", { id: itemId(7) });
      expect(stored).toMatchObject({ id: itemId(7), revision: 1, deleted: false });
      expect(stored.container!.subarray(0, 4).toString("latin1")).toBe("DXE1");
      // The passphrase PASSPHRASE unlocks the account that the wrap is made for.
      const { unlockAccountKey, openOwnerItem } = await import("../../src/account-key.js");
      const { b64urlDecode, utf8Decode } = await import("../../src/crypto/index.js");
      const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
      try {
        const opened = await openOwnerItem(new Uint8Array(stored.container!), b64urlDecode(stored.dekWrapped!), account);
        // A note with a front matter is sealed with the count a device that follows the format writes.
        expect(utf8Decode(opened.plaintext)).toBe("---\npath: a.md\ndx-save-count: 1\n---\nhello\n");
        expect(opened.meta).toEqual({ v: 1, id: itemId(7), name: "a.md", mime: "text/markdown", kind: "text" });
      } finally {
        account.wipe();
      }
      api.tombstone(VAULT_2, itemId(7));
      const page = (await json(await changes(api, VAULT_2))).items as { id: string; deleted: boolean }[];
      expect(page.find((i) => i.id === itemId(7))).toMatchObject({ deleted: true });
    } finally {
      await api.close();
    }
  });

  it("seal(), replace() and restore() write dx-save-count as a device that follows the format does; a count the test names is written as it is, and null leaves the text alone", async () => {
    const api = await startFakeApi();
    try {
      await api.addVault({ id: VAULT_2 });
      const { unlockAccountKey, openOwnerItem } = await import("../../src/account-key.js");
      const { b64urlDecode, utf8Decode } = await import("../../src/crypto/index.js");
      const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
      /** The text of the item as the server holds it. */
      const text = async (): Promise<string> => {
        const item = api.state.vaults.get(VAULT_2)!.items.get(itemId(7))!;
        return utf8Decode((await openOwnerItem(new Uint8Array(item.container!), b64urlDecode(item.dekWrapped!), account)).plaintext);
      };
      const withCount = (body: string, count: number | null): string => (count === null ? `---\npath: a.md\n---\n${body}\n` : `---\npath: a.md\ndx-save-count: ${count}\n---\n${body}\n`);
      try {
        await api.seal(VAULT_2, withCount("one", null), { id: itemId(7) });
        expect(await text()).toBe(withCount("one", 1));
        // Each save is one count over the version it replaces.
        await api.replace(VAULT_2, itemId(7), withCount("two", null));
        expect(await text()).toBe(withCount("two", 2));
        // A higher count the text names is kept.
        await api.replace(VAULT_2, itemId(7), withCount("nine", 9));
        expect(await text()).toBe(withCount("nine", 9));
        // A count the test names is written as it is, even a lower one; null leaves the text alone.
        await api.replace(VAULT_2, itemId(7), withCount("low", 4), { saveCount: 4 });
        expect(await text()).toBe(withCount("low", 4));
        await api.replace(VAULT_2, itemId(7), withCount("bare", 9), { saveCount: null });
        expect(await text()).toBe(withCount("bare", 9));
      } finally {
        account.wipe();
      }
      // A loose text without a front matter is sealed as it is.
      const loose = await api.seal(VAULT_2, "# Loose\n", { id: itemId(8), metaName: "loose.md" });
      expect(loose.revision).toBe(1);
    } finally {
      await api.close();
    }
  });
});
