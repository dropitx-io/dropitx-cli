/**
 * src/vault/client.ts against the fake API: the routes, the multipart body of a push,
 * and how each answer becomes an error with a sentence that carries its numbers.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sealItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlEncode, utf8Encode, wipe } from "../../src/crypto/index.js";
import {
  KEPT_NOTE_SENTENCE,
  VaultClientError,
  createVault,
  getAccount,
  getChanges,
  listVaults,
  putItem,
  toItemMeta,
  type VaultItem,
} from "../../src/vault/client.js";
import { VAULT_NAME_META } from "../../src/vault/format.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";
import { closedPortUrl, startStub, type StubReply, useIsolatedHome } from "../helpers.js";

useIsolatedHome();

let api: FakeApi;
beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
});
afterEach(async () => {
  await api.close();
});

const WRAP = new Uint8Array(60).fill(3);
/** A container the fake accepts: the DXE1 header and the length the header declares. */
function container(plainLen: number): Uint8Array {
  const out = new Uint8Array(16 + 32 + plainLen);
  out.set(new TextEncoder().encode("DXE1"), 0);
  new DataView(out.buffer).setUint32(4, 1048576);
  new DataView(out.buffer).setBigUint64(8, BigInt(plainLen));
  return out;
}

const lastRequest = () => api.state.log.at(-1)!;
const kind = (error: unknown): string => (error instanceof VaultClientError ? error.kind : `not a VaultClientError: ${String(error)}`);

describe("listVaults", () => {
  it("answers the vaults and the limit", async () => {
    await api.addVault({ id: VAULT_2, name: "Second" });
    const { vaults, vault_limit } = await listVaults();
    expect(vault_limit).toBe(1);
    expect(vaults.map((v) => v.id)).toEqual([VAULT_1, VAULT_2]);
    expect(vaults[0]).toEqual({ id: VAULT_1, name: null, name_dek_wrapped: null, cursor: 0, created_at: expect.any(String), updated_at: expect.any(String) });
    expect(vaults[1].name).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(lastRequest()).toMatchObject({ method: "GET", path: "/api/vaults" });
  });

  it("fails before any request when no API key is set", async () => {
    delete process.env.DROPITX_API_KEY;
    await expect(listVaults()).rejects.toMatchObject({ kind: "no_key" });
    expect(api.state.log).toEqual([]);
  });

  it("a 401 says how to set a key, a team key and a key without read access are refused by code", async () => {
    process.env.DROPITX_API_KEY = "shk_wrong";
    const wrong = await listVaults().catch((error: unknown) => error);
    expect(kind(wrong)).toBe("auth");
    expect((wrong as Error).message).toContain("dropitx config set-key");
    process.env.DROPITX_API_KEY = "sht_test";
    await expect(listVaults()).rejects.toMatchObject({ kind: "team_key" });
    process.env.DROPITX_API_KEY = "shk_readonly";
    expect((await listVaults()).vaults).toHaveLength(1);
  });
});

describe("a key that can read but not write", () => {
  it("is refused on a write in words: the sentence never shows the server's raw detail", async () => {
    process.env.DROPITX_API_KEY = "shk_readonly";
    expect((await listVaults()).vaults).toHaveLength(1);
    const refused = await putItem(VAULT_1, itemId(1), { container: container(3), dekWrapped: WRAP, expectedRevision: 0 }).catch((error: unknown) => error);
    expect(kind(refused)).toBe("scope");
    expect((refused as Error).message).toBe("This API key can read but not write: a key with write access is needed for that.");
  });
});

describe("createVault", () => {
  it("posts the sealed name and answers the vault", async () => {
    api.state.limits.vaultLimit = 2;
    const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
    try {
      const sealed = await sealItem(utf8Encode("Second"), VAULT_NAME_META, account);
      try {
        const name = Buffer.from(sealed.container).toString("base64");
        const wrapped = b64urlEncode(sealed.dekWrapped);
        const created = await createVault({ name, name_dek_wrapped: wrapped });
        expect(created.id).toBe(VAULT_2);
        expect(created).toMatchObject({ name, name_dek_wrapped: wrapped, cursor: 0 });
        expect(JSON.parse(lastRequest().body.toString("utf8"))).toEqual({ name, name_dek_wrapped: wrapped });
        expect(lastRequest()).toMatchObject({ method: "POST", path: "/api/vaults" });
        expect(lastRequest().headers["content-type"]).toBe("application/json");
      } finally {
        wipe(sealed.dataKey);
      }
    } finally {
      account.wipe();
    }
  });

  it("sends null for a vault without a name", async () => {
    api.state.limits.vaultLimit = 2;
    const created = await createVault(null);
    expect(created).toMatchObject({ id: VAULT_2, name: null, name_dek_wrapped: null });
    expect(JSON.parse(lastRequest().body.toString("utf8"))).toEqual({});
  });

  it("over the vault limit: the error names both numbers and creates nothing", async () => {
    const error = await createVault(null).catch((e: unknown) => e);
    expect(kind(error)).toBe("vault_limit");
    expect((error as VaultClientError).message).toBe("The account has 1 of 1 vaults, so no new vault was created.");
    expect((error as VaultClientError).numbers).toEqual({ vault_count: 1, vault_limit: 1 });
    expect(api.state.vaults.size).toBe(1);
  });
});

describe("getChanges", () => {
  it("asks for the changes after a cursor with the page size on the query string", async () => {
    await api.seal(VAULT_1, "---\npath: a.md\n---\nA\n", { id: itemId(1) });
    const page = await getChanges(VAULT_1, 0, 100);
    expect(lastRequest()).toMatchObject({ method: "GET", path: `/api/vaults/${VAULT_1}/changes`, search: "?since=0&limit=100" });
    expect(page.cursor).toBe(1);
    expect(page.has_more).toBe(false);
    expect(page.items).toHaveLength(1);
    const item = page.items[0] as VaultItem;
    expect(item).toMatchObject({ id: itemId(1), revision: 1, seq: 1, deleted: false, enc_version: 1, size_bytes: item.size_bytes });
    expect(item.dek_wrapped).toMatch(/^[A-Za-z0-9_-]{80}$/);
    expect(item.blob).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(Object.keys(item).sort()).toEqual(["blob", "created_at", "dek_wrapped", "deleted", "enc_version", "id", "revision", "seq", "size_bytes", "updated_at"]);
  });

  it("refuses an id that is not a vault id before any request", async () => {
    for (const bad of ["../account", "VAULT_1", "", "00000000-0000-4000-8000-00000000000x"]) {
      await expect(getChanges(bad, 0)).rejects.toMatchObject({ kind: "bad_request_local" });
    }
    expect(api.state.log).toEqual([]);
  });

  it("a 404 vault_not_found is vault_not_found", async () => {
    await expect(getChanges(VAULT_2, 0)).rejects.toMatchObject({ kind: "vault_not_found", code: "vault_not_found" });
  });

  it("an answer over 16 MiB is refused as it arrives and not parsed", async () => {
    const stub = await startStub(() => ({ status: 200, text: "x".repeat(17 * 1024 * 1024) }));
    process.env.DROPITX_API_URL = stub.url;
    try {
      await expect(getChanges(VAULT_1, 0)).rejects.toMatchObject({ kind: "bad_answer", status: 200 });
    } finally {
      await stub.close();
    }
  });

  it("a 2xx answer that is not the route's JSON object is refused without quoting it", async () => {
    const stub = await startStub(() => ({ status: 200, text: "<html>secret</html>" }));
    process.env.DROPITX_API_URL = stub.url;
    try {
      const error = await getChanges(VAULT_1, 0).catch((e: unknown) => e);
      expect(kind(error)).toBe("bad_answer");
      expect((error as Error).message).not.toContain("secret");
    } finally {
      await stub.close();
    }
  });

  it("an item the API describes wrongly is refused, never written", async () => {
    const stub = await startStub(() => ({ status: 200, json: { items: [{ id: "../../etc/passwd", revision: 1, seq: 1, deleted: false }], cursor: 1, has_more: false } }));
    process.env.DROPITX_API_URL = stub.url;
    try {
      await expect(getChanges(VAULT_1, 0)).rejects.toMatchObject({ kind: "bad_answer" });
    } finally {
      await stub.close();
    }
  });
});

describe("putItem", () => {
  const body = (expectedRevision: number) => ({ container: container(300), dekWrapped: WRAP, expectedRevision });

  it("sends a multipart body: the container as `file` under the item id, the wrapped key, and the revision it is based on", async () => {
    const meta = await putItem(VAULT_1, itemId(5), body(0));
    expect(meta).toEqual({ id: itemId(5), revision: 1, seq: 1, deleted: false, enc_version: 1, size_bytes: 348, created_at: expect.any(String), updated_at: expect.any(String) });
    const request = lastRequest();
    expect(request).toMatchObject({ method: "PUT", path: `/api/vaults/${VAULT_1}/items/${itemId(5)}`, search: "" });
    expect(request.headers.authorization).toBe("Bearer shk_test");
    expect(request.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.parts).toEqual([
      { name: "file", fileName: itemId(5), type: "application/octet-stream", bytes: Buffer.from(container(300)) },
      { name: "dek_wrapped", value: b64urlEncode(WRAP) },
      { name: "expected_revision", value: "0" },
    ]);
  });

  it("a replace answers the new revision", async () => {
    await putItem(VAULT_1, itemId(5), body(0));
    const meta = await putItem(VAULT_1, itemId(5), body(1));
    expect(meta).toMatchObject({ revision: 2, seq: 2 });
    expect(lastRequest().parts[2]).toEqual({ name: "expected_revision", value: "1" });
  });

  it("a 409 carries the item as it is now and its revision", async () => {
    await putItem(VAULT_1, itemId(5), body(0));
    const error = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(kind(error)).toBe("conflict");
    expect(error.code).toBe("revision_conflict");
    expect(error.currentRevision).toBe(1);
    expect(error.current).toMatchObject({ id: itemId(5), revision: 1, seq: 1, deleted: false });
    expect(error.message).toBe("The note changed on the server (now revision 1).");
  });

  it("413 storage_limit: the used and limit bytes, in the sentence and as numbers", async () => {
    api.state.limits.storageUsedBytes = 1000;
    api.state.limits.storageLimitBytes = 1200;
    const error = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(kind(error)).toBe("storage_limit");
    expect(error.message).toBe(`Storage is full: 1000 of 1200 bytes used. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
    expect(error.numbers).toEqual({ used_bytes: 1000, limit_bytes: 1200 });
  });

  it("413 item_too_large: the most one item may hold", async () => {
    api.state.limits.itemMaxBytes = 300;
    const error = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(kind(error)).toBe("item_too_large");
    expect(error.message).toBe(`The note is over the limit of 300 bytes for one item. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
    expect(error.numbers).toEqual({ max_bytes: 300 });
  });

  it("403 item_limit_reached: the items the vault holds and its limit", async () => {
    await putItem(VAULT_1, itemId(1), body(0));
    api.state.limits.itemLimit = 1;
    const error = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(kind(error)).toBe("item_limit");
    expect(error.message).toBe(`The vault is full: 1 of 1 items. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
    expect(error.numbers).toEqual({ item_count: 1, item_limit: 1 });
  });

  it("429: the seconds Retry-After names, as a number or as an HTTP date", async () => {
    api.state.limits.writesLeft = 0;
    api.state.limits.retryAfter = 7;
    const seconds = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(kind(seconds)).toBe("rate_limited");
    expect(seconds.retryAfterSeconds).toBe(7);
    expect(seconds.message).toBe(`The server limits writes: wait 7 seconds. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);

    const at = new Date(Date.now() + 30_000).toUTCString();
    api.state.limits.retryAfter = at;
    const dated = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(dated.retryAfterSeconds).toBeGreaterThanOrEqual(28);
    expect(dated.retryAfterSeconds).toBeLessThanOrEqual(30);

    api.state.limits.retryAfter = "soon";
    const unreadable = (await putItem(VAULT_1, itemId(5), body(0)).catch((e: unknown) => e)) as VaultClientError;
    expect(unreadable.retryAfterSeconds).toBeNull();
    expect(unreadable.message).toBe(`The server limits writes. Nothing was sent. ${KEPT_NOTE_SENTENCE}`);
  });

  it("a 404 item_not_found for a revision on an id the vault does not hold", async () => {
    const error = (await putItem(VAULT_1, itemId(5), body(3)).catch((e: unknown) => e)) as VaultClientError;
    expect(kind(error)).toBe("item_not_found");
    expect(error.code).toBe("item_not_found");
  });

  it("the wrapped key is sent as 80 characters of base64url and the revision as ASCII digits", async () => {
    expect((await putItem(VAULT_1, itemId(5), body(0))).revision).toBe(1);
    await putItem(VAULT_1, itemId(5), body(1));
    expect(lastRequest().parts[1]).toEqual({ name: "dek_wrapped", value: b64urlEncode(WRAP) });
    expect(lastRequest().parts[2]).toEqual({ name: "expected_revision", value: "1" });
  });
});

describe("getAccount", () => {
  it("answers the plan and the storage numbers, and a failure is an error the caller may leave out", async () => {
    api.state.limits.storageUsedBytes = 1234;
    api.state.limits.storageLimitBytes = 5000;
    expect(await getAccount()).toEqual({ plan: "free", plan_name: "Free", storage_used_bytes: 1234, storage_limit_bytes: 5000 });
    expect(lastRequest()).toMatchObject({ method: "GET", path: "/api/account" });

    const stub = await startStub(() => ({ status: 500, json: { detail: "boom" } } satisfies StubReply));
    process.env.DROPITX_API_URL = stub.url;
    try {
      const error = await getAccount().catch((e: unknown) => e);
      expect(kind(error)).toBe("other");
      expect((error as VaultClientError).status).toBe(500);
    } finally {
      await stub.close();
    }
  });
});

describe("toItemMeta", () => {
  it("reads the seven fields of an ItemMeta and refuses anything else", () => {
    const meta = { id: itemId(1), revision: 2, seq: 3, deleted: false, enc_version: 1, size_bytes: 10, created_at: "a", updated_at: "b" };
    expect(toItemMeta(meta)).toEqual(meta);
    for (const bad of [null, {}, { ...meta, revision: "2" }, { ...meta, seq: -1 }, { ...meta, id: "x" }, { ...meta, deleted: "no" }, { ...meta, enc_version: 2 }]) {
      expect(() => toItemMeta(bad)).toThrow(VaultClientError);
    }
    // The field is dropped, never read as false.
    expect(() => toItemMeta({ ...meta, deleted: undefined })).toThrow(VaultClientError);
  });
});

describe("a transport failure", () => {
  it("is a VaultClientError with no status and the network sentence", async () => {
    process.env.DROPITX_API_URL = await closedPortUrl();
    const error = (await listVaults().catch((e: unknown) => e)) as VaultClientError;
    expect(kind(error)).toBe("network");
    expect(error.status).toBe(0);
    expect(error.message).toMatch(/^Network error: /);
  });
});
