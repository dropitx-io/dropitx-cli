import { b64urlDecode, b64urlEncode, createAccount, deriveItemWrapKey, utf8Decode, utf8Encode, wipe } from "../src/crypto/index.js";
import type { AccountKeyRecord } from "../src/e2ee-client.js";
import type { JsonObject } from "../src/v1-client.js";
import { type RecordedRequest, SAMPLE_DOC, startStub, type Stub, type StubReply } from "./helpers.js";
import { web } from "./interop/web.js";

/** The passphrase of the account key the fake API starts with. */
export const PASSPHRASE = "tangerine vault soda quilt";

/** Ids of the vaults and items the vault tests use: UUID version 4, lowercase with hyphens (the server refuses another shape). */
export const VAULT_1 = "00000000-0000-4000-8000-000000000001";
export const VAULT_2 = "00000000-0000-4000-8000-000000000002";
export const itemId = (n: number): string => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The account key of the fake API, as the CLI would hold it. */
export interface FakeAccount {
  record: AccountKeyRecord;
  masterKey: Uint8Array;
  itemWrapKey: Uint8Array;
  recoveryCode: string;
}

export interface FakeItem {
  container: Buffer;
  /** The owner wrap the CLI sent (base64url). */
  dekWrapped: string;
  burn: boolean;
  burned: boolean;
  oneTime: boolean;
  downloads: number;
  maxDownloads: number | null;
  password: boolean;
  isPrivate: boolean;
  expiresAt: string | null;
  updates: number;
}

export interface FakeUpload {
  name: string;
  type: string;
  bytes: Buffer;
  fields: Record<string, string>;
}

/** One row of a vault, as `vault_items` stores it (infra/init/10_vaults.sql): a container and its wrapped key, or a tombstone. */
export interface FakeVaultItem {
  id: string;
  revision: number;
  seq: number;
  deleted: boolean;
  encVersion: number;
  /** The container's length; 0 on a tombstone (its bytes are freed). */
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  /** The owner wrap the client sent (base64url); null on a tombstone. */
  dekWrapped: string | null;
  container: Buffer | null;
  /** The save count of the version the item holds, as the device that sealed it knows it: null when a push from the CLI replaced it unread, or when it has none. */
  saveCount: number | null;
}

export interface FakeVault {
  id: string;
  /** Standard base64 of a DXE1 container holding the name, or null for a vault without one. */
  name: string | null;
  nameDekWrapped: string | null;
  /** The vault's change cursor: the seq of its latest change. */
  cursor: number;
  createdAt: string;
  updatedAt: string;
  items: Map<string, FakeVaultItem>;
}

/** The limits and switches of the vault routes. A test turns one on to see how the CLI answers. */
export interface FakeLimits {
  /** Bytes the account uses outside its vaults; every vault row adds its container and 512 bytes. */
  storageUsedBytes: number;
  /** A push that grows the account past this answers 413 storage_limit. */
  storageLimitBytes: number;
  /** A container over this answers 413 item_too_large. */
  itemMaxBytes: number;
  /** A new item in a vault that already holds this many rows (tombstones included) answers 403 item_limit_reached. */
  itemLimit: number;
  /** A vault over this count answers 403 vault_limit_reached on create (Free 1, Pro 10). */
  vaultLimit: number;
  /** Writes left in the minute; the next one answers 429 with Retry-After. */
  writesLeft: number;
  /** What Retry-After says: a number of seconds, or an HTTP date. */
  retryAfter: number | string;
  /** A page of changes ends near this many bytes of ciphertext (the first item is always returned). */
  pageBytes: number;
}

/** One part of a logged multipart body: a file (its name, type and bytes) or a field (its value). */
export interface FakeLoggedPart {
  name: string;
  fileName?: string;
  type?: string;
  value?: string;
  bytes?: Buffer;
}

/** A request as the API saw it. The plain-text tests search every field of every entry. */
export interface FakeLoggedRequest {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string | string[] | undefined>;
  /** The body as it arrived. */
  body: Buffer;
  /** The parts of a multipart body, in order; empty for any other body. */
  parts: FakeLoggedPart[];
}

export interface FakeApiState {
  account: FakeAccount | null;
  items: Map<string, FakeItem>;
  /** Plain pages, as the v1 API stores them (for the MCP tools). */
  plain: Map<string, JsonObject>;
  puts: number;
  /** The body of the last PUT /api/account/key. */
  lastPut: JsonObject | null;
  lastUpload: FakeUpload | null;
  lastUpdate: FakeUpload | null;
  /** Requests that reached a public share route with an Authorization header (must stay 0). */
  publicAuth: number;
  /** Every request the API saw. */
  seen: string[];
  vaults: Map<string, FakeVault>;
  limits: FakeLimits;
  /** Every request in full, for the plain-text tests. */
  log: FakeLoggedRequest[];
}

export interface FakeApi {
  stub: Stub;
  state: FakeApiState;
  /** Stores a container as an encrypted page and returns its slug. */
  addItem: (slug: string, container: Uint8Array, item?: Partial<FakeItem>) => void;
  /** Adds a vault; with `name`, the name is sealed with the web app's own code. The first vault added is VAULT_1. */
  addVault: (opts?: { id?: string; name?: string | null }) => Promise<FakeVault>;
  /** Stores a note sealed with the web app's own code, wrapped for the fake account. `metaName` defaults to the note's front matter path; `meta` overrides the container meta (a version outside section 3); its `id` defaults to the item's own, another string seals another note's, and null leaves it out, as an older build did. `saveCount` left out: a note with a front matter is sealed as a device that follows the format seals it, with `dx-save-count` 1 when the block names none; a number writes that count; null leaves the text as it is. */
  seal: (vaultId: string, content: string, opts?: { id?: string; metaName?: string; meta?: { id?: string | null; name?: string; mime?: string; kind?: "text" | "binary" }; saveCount?: number | null }) => Promise<FakeVaultItem>;
  /** Another device saved the note: a new container at the next revision, with a save count one higher than the version it replaces (or the one the text names, when that is higher). `saveCount` given writes that count; null leaves the text as it is. */
  replace: (vaultId: string, id: string, content: string, opts?: { saveCount?: number | null; metaId?: string | null }) => Promise<FakeVaultItem>;
  /** Another device put a deleted item back: a new container on the tombstone's revision, so the item is live at the next one. The save count as for `replace`. */
  restore: (vaultId: string, id: string, content: string, opts?: { saveCount?: number | null; metaId?: string | null }) => Promise<FakeVaultItem>;
  /** The server hands a container back as the item's next revision: the one it holds, or an earlier one given. A server that repeats or loses versions does this. */
  handBack: (vaultId: string, id: string, earlier?: { container: Uint8Array; dekWrapped: string }) => void;
  /** Another device deleted the item: the server now holds a tombstone. */
  tombstone: (vaultId: string, id: string) => void;
  /** Answers one request first, when `override` returns a reply for it (at once, or later). */
  setOverride: (override: (req: RecordedRequest) => StubReply | Promise<StubReply | undefined> | undefined) => void;
  close: () => Promise<void>;
}

const json = (body: unknown, status = 200, headers?: Record<string, string>): StubReply => ({ status, json: body, headers });
const MIB = 1024 * 1024;

const defaultLimits = (): FakeLimits => ({
  storageUsedBytes: 0,
  storageLimitBytes: 1024 * MIB,
  itemMaxBytes: 10 * MIB,
  itemLimit: 50_000,
  vaultLimit: 1,
  writesLeft: Number.POSITIVE_INFINITY,
  retryAfter: 1,
  pageBytes: 8 * MIB,
});

/** The metadata answer of an encrypted row, as the API builds it (app/public/shares.py). */
function metaOf(slug: string, item: FakeItem): JsonObject {
  return {
    id: `id-${slug}`,
    slug,
    filename: `${slug}.dxe`,
    title: null,
    mime_type: "application/octet-stream",
    language: null,
    file_size: item.container.length,
    view_count: 0,
    created_at: "2026-12-17T00:00:00Z",
    expires_at: item.expiresAt,
    is_private: item.isPrivate,
    has_password: item.password,
    burn_after_reading: item.burn,
    burned: item.burned,
    one_time_download: item.oneTime,
    encrypted: true,
    enc_version: 1,
    dek_wrapped_owner: item.dekWrapped,
    is_owner: true,
    has_owner: true,
    group_id: null,
    group_files: [],
  };
}

function contentOf(slug: string, item: FakeItem): JsonObject {
  return {
    slug,
    filename: `${slug}.dxe`,
    title: null,
    content: item.password ? "" : item.container.toString("base64"),
    encoding: item.password ? "utf8" : "base64",
    encrypted: true,
    encryption_iv: null,
    encryption_salt: null,
    enc_version: 1,
    dek_wrapped_owner: item.dekWrapped,
    burn_after_reading: item.burn,
    burned: item.burned,
    is_private: item.isPrivate,
    password_protected: item.password,
    language: null,
  };
}

/** The v1 document answer for an encrypted row: the metadata, and no content (app/v1/documents.py). */
export function encryptedDocument(slug: string, item: FakeItem): JsonObject {
  return {
    id: `id-${slug}`,
    slug,
    filename: `${slug}.dxe`,
    title: null,
    content: "",
    is_private: item.isPrivate,
    view_count: 0,
    created_at: "2026-12-17T00:00:00Z",
    updated_at: "2026-12-17T00:00:00Z",
    expires_at: item.expiresAt,
    revision: 1,
    updated_by: { user_id: "u1", key_id: "k1", key_name: "test" },
    comment_count: 0,
    last_comment_at: null,
    encrypted: true,
    encryption_iv: null,
    encryption_salt: null,
    enc_version: 1,
    burn_after_reading: item.burn,
    one_time_download: item.oneTime,
  };
}

async function readForm(req: RecordedRequest): Promise<{ upload: FakeUpload }> {
  const form = await new Response(new Uint8Array(req.body), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new Error("no file part");
  const fields: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (k !== "file") fields[k] = String(v);
  return { upload: { name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()), fields } };
}

/** Records a request in full: method, path, query, headers, the body, and the parts of a multipart body. */
async function logRequest(state: FakeApiState, req: RecordedRequest): Promise<void> {
  const entry: FakeLoggedRequest = { method: req.method, path: req.path, search: req.search, headers: req.headers, body: req.body, parts: [] };
  const type = String(req.headers["content-type"] ?? "");
  if (type.startsWith("multipart/form-data")) {
    try {
      const form = await new Response(new Uint8Array(req.body), { headers: { "content-type": type } }).formData();
      for (const [name, value] of form.entries()) {
        if (value instanceof File) entry.parts.push({ name, fileName: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()) });
        else entry.parts.push({ name, value: String(value) });
      }
    } catch {
      // a body that is not a multipart form: the raw bytes are in `body`
    }
  }
  state.log.push(entry);
}

// The vault routes: app/internal/vaults.py at dropitx-api 39ffc39.

const vaultJson = (v: FakeVault) => ({
  id: v.id,
  name: v.name,
  name_dek_wrapped: v.nameDekWrapped,
  cursor: v.cursor,
  created_at: v.createdAt,
  updated_at: v.updatedAt,
});

const metaJson = (i: FakeVaultItem) => ({
  id: i.id,
  revision: i.revision,
  seq: i.seq,
  deleted: i.deleted,
  enc_version: i.encVersion,
  size_bytes: i.sizeBytes,
  created_at: i.createdAt,
  updated_at: i.updatedAt,
});

/** A full item; a tombstone carries `null` for its wrapped key and its blob. */
const itemJson = (i: FakeVaultItem): JsonObject => (i.deleted ? { ...metaJson(i), dek_wrapped: null, blob: null } : { ...metaJson(i), dek_wrapped: i.dekWrapped, blob: i.container!.toString("base64") });

/** True when a buffer is a DXE1 container of the length its header declares (docs/e2ee-dxe1.md, section 5). */
function isDxe1Container(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.subarray(0, 4).toString("latin1") !== "DXE1") return false;
  const chunkSize = bytes.readUInt32BE(4);
  if (chunkSize < 1024 || chunkSize > 1048576) return false;
  const plainLen = Number(bytes.readBigUInt64BE(8));
  if (!Number.isSafeInteger(plainLen)) return false;
  return bytes.length === 16 + 32 * Math.max(1, Math.ceil(plainLen / chunkSize)) + plainLen;
}

type Auth = "none" | "personal" | "team" | "readOnly";

function authOf(req: RecordedRequest): Auth {
  const header = req.headers.authorization;
  if (header === "Bearer shk_test") return "personal";
  if (header === "Bearer sht_test") return "team";
  if (header === "Bearer shk_readonly") return "readOnly";
  return "none";
}

/** The bytes the account uses: everything outside the vaults, plus each vault row's container and its fixed 512 bytes. */
function accountUsed(state: FakeApiState): number {
  let used = state.limits.storageUsedBytes;
  for (const vault of state.vaults.values()) for (const item of vault.items.values()) used += 512 + (item.container?.length ?? 0);
  return used;
}

const digits = (text: string | null, fallback: number): number | null => (text === null ? fallback : /^\d+$/.test(text) ? Number(text) : null);

/**
 * The vault routes and `GET /api/account`, or null when the request is not one of them.
 * A write is refused in this order: no key or the wrong key (401, 403), the write limit
 * (429), an unknown vault (404), a body that cannot be read (400), a container over the
 * cap (413), then the compare-and-set (409) and the storage limit (413).
 */
async function vaultRoute(state: FakeApiState, req: RecordedRequest): Promise<StubReply | null> {
  const method = req.method;
  const path = req.path;
  const url = new URL(`${path}${req.search}`, "http://stub");
  const auth = authOf(req);
  /** Every vault write that passes the key check counts against the limit of the minute, whether or not it is then refused. */
  const write = (): StubReply | null => {
    state.limits.writesLeft -= 1;
    return state.limits.writesLeft < 0 ? json({ detail: { code: "rate_limited" } }, 429, { "Retry-After": String(state.limits.retryAfter) }) : null;
  };
  const refused = (writing: boolean): StubReply | null => {
    if (auth === "none") return json({ detail: "Invalid API key" }, 401);
    if (auth === "team") return json({ detail: { code: "team_key_not_allowed" } }, 403);
    if (auth === "readOnly" && writing) return json({ detail: { code: "insufficient_scope", required: "write" } }, 403);
    return null;
  };

  if (path === "/api/account" && method === "GET") {
    const no = refused(false);
    if (no) return no;
    return json({
      plan: "free",
      plan_name: "Free",
      storage_limit_bytes: state.limits.storageLimitBytes,
      storage_used_bytes: accountUsed(state),
      caps: {
        publish_bytes_max: 5_000_000,
        upload_text_bytes_max: 5_000_000,
        upload_binary_bytes_max: 100 * MIB,
        multi_file_member_bytes_max: 100 * MIB,
        encrypted_container_bytes_max: 70 * MIB,
        image_bytes_max: 10 * MIB,
      },
    });
  }

  if (path === "/api/vaults" && method === "GET") {
    const no = refused(false);
    if (no) return no;
    return json({ vaults: [...state.vaults.values()].map(vaultJson), vault_limit: state.limits.vaultLimit });
  }

  if (path === "/api/vaults" && method === "POST") {
    const no = refused(true) ?? write();
    if (no) return no;
    let parsed: JsonObject;
    try {
      parsed = JSON.parse(req.body.toString("utf8")) as JsonObject;
    } catch {
      return json({ detail: { code: "invalid_body" } }, 400);
    }
    const hasName = typeof parsed.name === "string" && typeof parsed.name_dek_wrapped === "string";
    if ((parsed.name === undefined) !== (parsed.name_dek_wrapped === undefined) || (!hasName && parsed.name !== undefined)) {
      return json({ detail: { code: "invalid_body" } }, 400);
    }
    if (state.vaults.size >= state.limits.vaultLimit) {
      return json({ detail: { code: "vault_limit_reached", vault_limit: state.limits.vaultLimit, vault_count: state.vaults.size } }, 403);
    }
    let name: string | null = null;
    let nameDekWrapped: string | null = null;
    if (hasName) {
      const container = Buffer.from(parsed.name as string, "base64");
      if (container.length > 4096) return json({ detail: { code: "name_too_large" } }, 413);
      if (!isDxe1Container(container)) return json({ detail: { code: "bad_container" } }, 400);
      const wrapProblem = wrapProblemOf(parsed.name_dek_wrapped as string);
      if (wrapProblem) return json({ detail: { code: wrapProblem } }, 400);
      name = parsed.name as string;
      nameDekWrapped = parsed.name_dek_wrapped as string;
    }
    let serial = 0;
    let id = "";
    do {
      serial += 1;
      id = `00000000-0000-4000-8000-${String(serial).padStart(12, "0")}`;
    } while (state.vaults.has(id));
    const now = new Date().toISOString();
    const vault: FakeVault = { id, name, nameDekWrapped, cursor: 0, createdAt: now, updatedAt: now, items: new Map() };
    state.vaults.set(id, vault);
    return json(vaultJson(vault), 201);
  }

  const vaultPath = /^\/api\/vaults\/([^/]+)$/.exec(path);
  if (vaultPath && method === "GET") {
    const no = refused(false);
    if (no) return no;
    const vault = state.vaults.get(vaultPath[1]);
    return vault ? json(vaultJson(vault)) : json({ detail: { code: "vault_not_found" } }, 404);
  }

  const changes = /^\/api\/vaults\/([^/]+)\/changes$/.exec(path);
  if (changes && method === "GET") {
    const no = refused(false);
    if (no) return no;
    const vault = state.vaults.get(changes[1]);
    if (!vault) return json({ detail: { code: "vault_not_found" } }, 404);
    const query = url.searchParams;
    const since = digits(query.get("since"), 0);
    const limit = digits(query.get("limit"), 100);
    if (since === null) return json({ detail: { code: "invalid_cursor" } }, 400);
    if (limit === null || limit < 1 || limit > 200) return json({ detail: { code: "invalid_limit" } }, 400);
    const all = [...vault.items.values()].filter((item) => item.seq > since).sort((a, b) => a.seq - b.seq);
    const page: FakeVaultItem[] = [];
    let bytes = 0;
    for (const item of all) {
      const size = item.container?.length ?? 0;
      if (page.length >= limit) break;
      if (page.length > 0 && bytes + size > state.limits.pageBytes) break;
      page.push(item);
      bytes += size;
    }
    return json({ items: page.map(itemJson), cursor: page.at(-1)?.seq ?? since, has_more: all.length > page.length });
  }

  const itemPath = /^\/api\/vaults\/([^/]+)\/items\/([^/]+)$/.exec(path);
  if (itemPath && method === "GET") {
    const no = refused(false);
    if (no) return no;
    const vault = state.vaults.get(itemPath[1]);
    if (!vault) return json({ detail: { code: "vault_not_found" } }, 404);
    const item = vault.items.get(itemPath[2]);
    if (!item) return json({ detail: { code: "item_not_found" } }, 404);
    return json(itemJson(item));
  }

  if (itemPath && method === "PUT") {
    const no = refused(true) ?? write();
    if (no) return no;
    const vault = state.vaults.get(itemPath[1]);
    if (!vault) return json({ detail: { code: "vault_not_found" } }, 404);
    const id = itemPath[2];
    let upload: FakeUpload;
    try {
      ({ upload } = await readForm(req));
    } catch {
      return json({ detail: { code: "invalid_body" } }, 400);
    }
    if (upload.bytes.length > state.limits.itemMaxBytes) {
      return json({ detail: { code: "item_too_large", max_bytes: state.limits.itemMaxBytes } }, 413);
    }
    if (!isDxe1Container(upload.bytes)) return json({ detail: { code: "bad_container" } }, 400);
    const wrapProblem = wrapProblemOf(upload.fields.dek_wrapped);
    if (wrapProblem) return json({ detail: { code: wrapProblem } }, 400);
    const expectedText = upload.fields.expected_revision ?? "0";
    if (!/^\d+$/.test(expectedText)) return json({ detail: { code: "invalid_expected_revision" } }, 400);
    const expected = Number(expectedText);

    const existing = vault.items.get(id);
    const live = existing && !existing.deleted ? existing : null;
    /** The compare-and-set, in one step: a stale revision, or a create of an id that exists. */
    const conflict = (): StubReply => {
      const current = live ?? existing!;
      return json({ detail: { code: "revision_conflict", current_revision: current.revision, current: itemJson(current) } }, 409);
    };
    if (live) {
      if (expected !== live.revision) return conflict();
    } else if (existing) {
      // A tombstone is restored only by a push that names its revision.
      if (expected !== existing.revision) return conflict();
    } else if (expected > 0) return json({ detail: { code: "item_not_found" } }, 404);

    if (!existing && vault.items.size >= state.limits.itemLimit) {
      return json({ detail: { code: "item_limit_reached", message: "The vault holds too many items", item_limit: state.limits.itemLimit, item_count: vault.items.size } }, 403);
    }
    const used = accountUsed(state);
    const growth = existing ? upload.bytes.length - (existing.container?.length ?? 0) : upload.bytes.length + 512;
    if (growth > 0 && used + growth > state.limits.storageLimitBytes) {
      return json({ detail: { code: "storage_limit", message: "Storage is full", used_bytes: used, limit_bytes: state.limits.storageLimitBytes } }, 413);
    }

    const now = new Date().toISOString();
    vault.cursor += 1;
    vault.updatedAt = now;
    if (existing) {
      existing.revision += 1;
      existing.seq = vault.cursor;
      existing.deleted = false;
      existing.sizeBytes = upload.bytes.length;
      existing.updatedAt = now;
      existing.dekWrapped = upload.fields.dek_wrapped;
      existing.container = upload.bytes;
      existing.saveCount = null;
      return json(metaJson(existing), 200);
    }
    const created: FakeVaultItem = {
      id,
      revision: 1,
      seq: vault.cursor,
      deleted: false,
      encVersion: 1,
      sizeBytes: upload.bytes.length,
      createdAt: now,
      updatedAt: now,
      dekWrapped: upload.fields.dek_wrapped,
      container: upload.bytes,
      saveCount: null,
    };
    vault.items.set(id, created);
    return json(metaJson(created), 201);
  }

  if (itemPath && method === "DELETE") {
    const no = refused(true) ?? write();
    if (no) return no;
    const vault = state.vaults.get(itemPath[1]);
    if (!vault) return json({ detail: { code: "vault_not_found" } }, 404);
    const item = vault.items.get(itemPath[2]);
    if (!item) return json({ detail: { code: "item_not_found" } }, 404);
    const expected = digits(url.searchParams.get("expected_revision"), 0);
    if (expected === null || expected < 1) return json({ detail: { code: "invalid_expected_revision" } }, 400);
    if (expected !== item.revision) {
      return json({ detail: { code: "revision_conflict", current_revision: item.revision, current: itemJson(item) } }, 409);
    }
    // The same call on a tombstone at its revision answers 200 with no new change.
    if (item.deleted) return json(metaJson(item));
    vault.cursor += 1;
    vault.updatedAt = new Date().toISOString();
    item.revision += 1;
    item.seq = vault.cursor;
    item.deleted = true;
    item.sizeBytes = 0;
    item.container = null;
    item.dekWrapped = null;
    item.updatedAt = vault.updatedAt;
    return json(metaJson(item));
  }

  return null;
}

/** Why a wrapped key is not a 60-byte base64url string, or null when it is one. */
function wrapProblemOf(text: string | undefined): "invalid_length" | "non_canonical_base64url" | null {
  if (text === undefined || !/^[A-Za-z0-9_-]{80}$/.test(text)) return "invalid_length";
  try {
    b64urlDecode(text);
    return null;
  } catch {
    return "non_canonical_base64url";
  }
}

/** The container meta's name of a note the web would seal: its front matter path (docs/vault-item-format.md, section 3). */
const metaNameOf = (content: string): string => /^path: (.+)$/m.exec(content)?.[1] ?? "note.md";

/** The save count a note's front matter names, when it has the format's form (base 10, no sign, no leading zero, at most 2^53 - 1); null otherwise. */
function saveCountOf(content: string): number | null {
  const raw = /^dx-save-count: (.*)$/m.exec(content)?.[1] ?? null;
  return raw !== null && /^[1-9][0-9]*$/.test(raw) && Number(raw) <= 9007199254740991 ? Number(raw) : null;
}

/** The note with `dx-save-count` written into its front matter: in place of the one it names, else after `path`, else as the block's first key. */
function withSaveCount(content: string, count: number): string {
  if (/^dx-save-count: .*$/m.test(content)) return content.replace(/^dx-save-count: .*$/m, `dx-save-count: ${count}`);
  if (/^path: .+$/m.test(content)) return content.replace(/^(path: .+)$/m, `$1\ndx-save-count: ${count}`);
  return content.replace(/^---\n/m, `---\ndx-save-count: ${count}\n`);
}

/** What a device that follows the format writes for `content` over a version whose count was `previous`: the count the text names when that is higher, else one more. */
const nextCount = (content: string, previous: number | null): number => Math.max(saveCountOf(content) ?? 0, (previous ?? 0) + 1);

/** Opens a stored container with the web app's own code, as the device that sealed it can; null when it does not open. */
async function openWithWeb(item: FakeVaultItem, account: FakeAccount): Promise<string | null> {
  if (item.container === null || item.dekWrapped === null) return null;
  const container = new Uint8Array(item.container);
  try {
    const dataKey = await web.unwrapItemKey(container, b64urlDecode(item.dekWrapped), account.itemWrapKey);
    try {
      return utf8Decode((await web.decryptItem(container, dataKey)).plaintext);
    } finally {
      wipe(dataKey);
    }
  } catch {
    return null;
  }
}

/** The `id` of a note's meta: the item's own as a client that follows the format writes it, another when the test names one, none for null. */
const idOfMeta = (named: string | null | undefined, own: string): { id?: string } => (named === null ? {} : { id: named ?? own });

/** Seals and wraps with the web app's own code, so the fake holds what a browser would send. */
async function sealWithWeb(plaintext: Uint8Array, meta: { id?: string; name: string; mime: string; kind: "text" | "binary" }, account: FakeAccount): Promise<{ container: Buffer; dekWrapped: string }> {
  const sealed = await web.encryptItem(plaintext, { v: 1, ...meta });
  try {
    const wrapped = await web.wrapItemKey(sealed.container, sealed.dataKey, account.itemWrapKey);
    return { container: Buffer.from(sealed.container), dekWrapped: b64urlEncode(wrapped) };
  } finally {
    wipe(sealed.dataKey);
  }
}

/**
 * A local DropItX with the E2EE routes and the vault routes, in memory, standing in for
 * the API in tests. It never decrypts: it stores the container exactly and answers the
 * way app/internal/e2ee.py, app/public/shares.py, app/v1/documents.py and
 * app/internal/vaults.py do. It starts with one vault without a name (VAULT_1) unless
 * `vault` is false.
 */
export async function startFakeApi(opts: { account?: boolean; vault?: boolean } = {}): Promise<FakeApi> {
  const state: FakeApiState = {
    account: null,
    items: new Map(),
    plain: new Map(),
    puts: 0,
    lastPut: null,
    lastUpload: null,
    lastUpdate: null,
    publicAuth: 0,
    seen: [],
    vaults: new Map(),
    limits: defaultLimits(),
    log: [],
  };
  if (opts.account !== false) {
    const material = await createAccount(PASSPHRASE);
    state.account = {
      record: {
        v: 1,
        kdf: { id: "PBKDF2-SHA256", iterations: 600000 },
        salt: b64urlEncode(material.salt),
        mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
        mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
        updated_at: "2026-12-17T00:00:00Z",
      },
      masterKey: material.masterKey,
      itemWrapKey: await deriveItemWrapKey(material.masterKey, material.salt),
      recoveryCode: material.recoveryCode,
    };
  }
  if (opts.vault !== false) {
    const now = new Date().toISOString();
    state.vaults.set(VAULT_1, { id: VAULT_1, name: null, nameDekWrapped: null, cursor: 0, createdAt: now, updatedAt: now, items: new Map() });
  }
  let override: ((req: RecordedRequest) => StubReply | Promise<StubReply | undefined> | undefined) | null = null;
  const item = (slug: string): FakeItem | undefined => state.items.get(slug);

  const stub = await startStub(async (req) => {
    state.seen.push(`${req.method} ${req.path}`);
    await logRequest(state, req);
    const forced = await override?.(req);
    if (forced) return forced;
    const method = req.method;
    const path = req.path;
    const body = req.body.toString("utf8");
    const authed = req.headers.authorization === "Bearer shk_test";

    const vaults = await vaultRoute(state, req);
    if (vaults) return vaults;

    if (path === "/api/account/key") {
      if (!authed) return json({ detail: "Invalid API key" }, 401);
      if (method === "GET") {
        return state.account ? json(state.account.record) : json({ detail: { code: "account_key_missing" } }, 404);
      }
      if (method === "PUT") {
        const parsed = JSON.parse(body) as JsonObject;
        state.lastPut = parsed;
        state.puts += 1;
        if (state.account) return json({ detail: { code: "account_key_conflict" } }, 409);
        const salt = String(parsed.salt);
        state.account = {
          record: {
            v: 1,
            kdf: parsed.kdf as AccountKeyRecord["kdf"],
            salt,
            mk_wrapped_pass: String(parsed.mk_wrapped_pass),
            mk_wrapped_recovery: String(parsed.mk_wrapped_recovery),
            updated_at: "2026-12-17T00:00:00Z",
          },
          masterKey: new Uint8Array(32),
          itemWrapKey: new Uint8Array(32),
          recoveryCode: "",
        };
        return json(state.account.record, 201);
      }
    }

    if (path === "/api/encrypted" && method === "POST") {
      if (!authed) return json({ detail: "Invalid API key" }, 401);
      const { upload } = await readForm(req);
      state.lastUpload = upload;
      const slug = upload.fields.custom_slug || `enc${state.items.size + 1}`;
      state.items.set(slug, {
        container: upload.bytes,
        dekWrapped: upload.fields.dek_wrapped_owner,
        burn: upload.fields.burn_after_reading === "true",
        burned: false,
        oneTime: false,
        downloads: 0,
        maxDownloads: null,
        password: !!upload.fields.password,
        isPrivate: upload.fields.is_private === "true",
        expiresAt: "2027-01-16T00:00:00Z",
        updates: 0,
      });
      const created = item(slug)!;
      return json({
        slug,
        url: `https://dropitx.site/s/${slug}`,
        filename: `${slug}.dxe`,
        title: null,
        custom_slug: upload.fields.custom_slug ?? null,
        encrypted: true,
        enc_version: 1,
        encryption_iv: null,
        encryption_salt: null,
        burn_after_reading: created.burn,
        one_time_download: false,
        expires_at: created.expiresAt,
        password_protected: created.password,
        language: null,
      });
    }

    const update = /^\/api\/encrypted\/([^/]+)$/.exec(path);
    if (update && method === "PUT") {
      if (!authed) return json({ detail: "Invalid API key" }, 401);
      const existing = item(update[1]);
      if (!existing) return json({ detail: "Share not found" }, 404);
      const { upload } = await readForm(req);
      state.lastUpdate = upload;
      existing.container = upload.bytes;
      existing.dekWrapped = upload.fields.dek_wrapped_owner;
      existing.updates += 1;
      if (upload.fields.is_private !== undefined) existing.isPrivate = upload.fields.is_private === "true";
      return json({
        slug: update[1],
        url: `https://dropitx.site/s/${update[1]}`,
        filename: `${update[1]}.dxe`,
        title: null,
        custom_slug: null,
        encrypted: true,
        enc_version: 1,
        encryption_iv: null,
        encryption_salt: null,
        burn_after_reading: null,
        one_time_download: null,
        expires_at: existing.expiresAt,
        password_protected: null,
        language: null,
      });
    }

    const share = /^\/api\/shares\/([^/]+)(\/content)?$/.exec(path);
    if (share && method === "GET") {
      if (req.headers.authorization) state.publicAuth += 1;
      const found = item(share[1]);
      if (!found) return json({ detail: "Share not found" }, 404);
      if (!share[2]) return json(metaOf(share[1], found));
      if (found.burned || (found.oneTime && found.downloads >= 1)) return json({ detail: "Share has been burned" }, 410);
      if (found.password) return json(contentOf(share[1], found));
      if (found.burn) found.burned = true;
      if (found.oneTime) found.downloads += 1;
      return json(contentOf(share[1], found));
    }

      const v1 = /^\/api\/v1\/documents(?:\/([^/]+))?(.*)$/.exec(path);
    if (v1) {
      if (!authed) return json({ detail: "Invalid API key" }, 401);
      const slug = v1[1] ? decodeURIComponent(v1[1]) : "";
      const rest = v1[2];
      if (!slug && method === "POST") {
        const created = JSON.parse(body) as JsonObject;
        const newSlug = `plain${state.plain.size + 1}`;
        state.plain.set(newSlug, {
          ...SAMPLE_DOC,
          id: `doc-${newSlug}`,
          slug: newSlug,
          filename: created.filename ?? null,
          title: created.title ?? null,
          content: created.content,
          is_private: created.is_private === true,
          encrypted: false,
          enc_version: null,
        });
        return json(state.plain.get(newSlug), 201);
      }
      if (!slug && method === "GET") {
        // Every document of the key, plain ones and encrypted ones alike (the encrypted ones carry no content).
        return json([
          ...[...state.plain.values()].map((d) => ({ ...d, encrypted: false, enc_version: null })),
          ...[...state.items.keys()].map((s) => encryptedDocument(s, state.items.get(s)!)),
        ]);
      }
      const encrypted = item(slug);
      if (rest === "" && method === "GET") {
        if (encrypted) return json(encryptedDocument(slug, encrypted));
        return state.plain.has(slug) ? json({ ...state.plain.get(slug), encrypted: false, enc_version: null }) : json({ detail: "Document not found" }, 404);
      }
      if (rest === "" && method === "PATCH") {
        if (encrypted) return json({ detail: { code: "encrypted_conflict", message: "This document is end-to-end encrypted; the v1 content API cannot change it" } }, 409);
        const doc = state.plain.get(slug);
        if (!doc) return json({ detail: "Document not found" }, 404);
        const patch = JSON.parse(body) as JsonObject;
        for (const key of ["content", "filename", "title", "is_private"]) if (key in patch) doc[key] = patch[key];
        doc.revision = 2;
        return json({ ...doc, encrypted: false, enc_version: null });
      }
      if (rest === "" && method === "DELETE") {
        state.plain.delete(slug);
        state.items.delete(slug);
        return { status: 204 };
      }
      if (/^\/revisions/.test(rest)) {
        if (encrypted) return json({ detail: { code: "encrypted_conflict", message: "This document is end-to-end encrypted; the v1 content API cannot change it" } }, 409);
        return json({ detail: "Not found" }, 404);
      }
    }
    return json({ detail: "Not found" }, 404);
  });

  /** Another device's save of one item: of a live one (`replace`), or of a tombstone, which puts it back (`restore`). Either way a new container at the next revision. */
  const saveElsewhere = async (vaultId: string, id: string, content: string, wasDeleted: boolean, opts: { saveCount?: number | null; metaId?: string | null } = {}): Promise<FakeVaultItem> => {
    const vault = state.vaults.get(vaultId);
    const item = vault?.items.get(id);
    if (!vault || !item || item.deleted !== wasDeleted) throw new Error(wasDeleted ? `no tombstone for ${id} in vault ${vaultId}` : `no live item ${id} in vault ${vaultId}`);
    const account = state.account;
    if (!account) throw new Error("a note is wrapped for the account key: start the fake with an account");
    // The count of the version it replaces, read as the device that made it can: the next one is higher,
    // unless the test names one. A tombstone keeps no container, so its count is the one remembered.
    const previous = item.deleted ? item.saveCount : saveCountOf((await openWithWeb(item, account)) ?? "");
    const count = opts.saveCount === undefined ? nextCount(content, previous) : opts.saveCount;
    const text = count === null ? content : withSaveCount(content, count);
    const sealed = await sealWithWeb(utf8Encode(text), { ...idOfMeta(opts.metaId, id), name: metaNameOf(text), mime: "text/markdown", kind: "text" }, account);
    vault.cursor += 1;
    item.revision += 1;
    item.seq = vault.cursor;
    item.deleted = false;
    item.saveCount = count;
    item.sizeBytes = sealed.container.length;
    item.dekWrapped = sealed.dekWrapped;
    item.container = sealed.container;
    item.updatedAt = vault.updatedAt = new Date().toISOString();
    return item;
  };

  return {
    stub,
    state,
    addItem: (slug, container, extra = {}) => {
      state.items.set(slug, {
        container: Buffer.from(container),
        dekWrapped: b64urlEncode(new Uint8Array(60).fill(7)),
        burn: false,
        burned: false,
        oneTime: false,
        downloads: 0,
        maxDownloads: null,
        password: false,
        isPrivate: false,
        expiresAt: "2027-01-16T00:00:00Z",
        updates: 0,
        ...extra,
      });
    },
    addVault: async (opts = {}) => {
      let serial = 0;
      let auto = "";
      do {
        serial += 1;
        auto = `00000000-0000-4000-8000-${String(serial).padStart(12, "0")}`;
      } while (state.vaults.has(auto));
      const id = opts.id ?? auto;
      const now = new Date().toISOString();
      const vault: FakeVault = { id, name: null, nameDekWrapped: null, cursor: 0, createdAt: now, updatedAt: now, items: new Map() };
      state.vaults.set(id, vault);
      if (opts.name !== undefined && opts.name !== null) {
        const account = state.account;
        if (!account) throw new Error("a vault name is wrapped for the account key: start the fake with an account");
        const sealed = await sealWithWeb(utf8Encode(opts.name), { name: "vault", mime: "text/plain", kind: "text" }, account);
        vault.name = sealed.container.toString("base64");
        vault.nameDekWrapped = sealed.dekWrapped;
      }
      return vault;
    },
    seal: async (vaultId, content, opts = {}) => {
      const vault = state.vaults.get(vaultId);
      if (!vault) throw new Error(`no vault ${vaultId} in the fake API`);
      const account = state.account;
      if (!account) throw new Error("a note is wrapped for the account key: start the fake with an account");
      const id = opts.id ?? itemId(vault.items.size + 1);
      // A note with a front matter gets the count a device that follows the format writes; a loose text stays as it is.
      const hasBlock = content.startsWith("---\n") && content.slice(4).includes("\n---");
      const count = opts.saveCount === undefined ? (hasBlock ? (saveCountOf(content) ?? 1) : null) : opts.saveCount;
      const text = count === null ? content : withSaveCount(content, count);
      const metaName = opts.meta?.name ?? opts.metaName ?? metaNameOf(text);
      const sealed = await sealWithWeb(utf8Encode(text), { ...idOfMeta(opts.meta?.id, id), name: metaName, mime: opts.meta?.mime ?? "text/markdown", kind: opts.meta?.kind ?? "text" }, account);
      const now = new Date().toISOString();
      vault.cursor += 1;
      vault.updatedAt = now;
      const item: FakeVaultItem = {
        id,
        revision: 1,
        seq: vault.cursor,
        deleted: false,
        encVersion: 1,
        sizeBytes: sealed.container.length,
        createdAt: now,
        updatedAt: now,
        dekWrapped: sealed.dekWrapped,
        container: sealed.container,
        saveCount: count,
      };
      vault.items.set(id, item);
      return item;
    },
    replace: (vaultId, id, content, opts) => saveElsewhere(vaultId, id, content, false, opts),
    restore: (vaultId, id, content, opts) => saveElsewhere(vaultId, id, content, true, opts),
    handBack: (vaultId, id, earlier) => {
      const vault = state.vaults.get(vaultId);
      const item = vault?.items.get(id);
      if (!vault || !item) throw new Error(`no item ${id} in vault ${vaultId}`);
      vault.cursor += 1;
      vault.updatedAt = new Date().toISOString();
      item.revision += 1;
      item.seq = vault.cursor;
      item.deleted = false;
      if (earlier) {
        item.container = Buffer.from(earlier.container);
        item.dekWrapped = earlier.dekWrapped;
        item.saveCount = null;
      }
      item.sizeBytes = item.container!.length;
      item.updatedAt = vault.updatedAt;
    },
    tombstone: (vaultId, id) => {
      const vault = state.vaults.get(vaultId);
      const item = vault?.items.get(id);
      if (!vault || !item || item.deleted) throw new Error(`no live item ${id} in vault ${vaultId}`);
      vault.cursor += 1;
      vault.updatedAt = new Date().toISOString();
      item.revision += 1;
      item.seq = vault.cursor;
      item.deleted = true;
      item.sizeBytes = 0;
      item.container = null;
      item.dekWrapped = null;
      item.updatedAt = vault.updatedAt;
    },
    setOverride: (o) => {
      override = o;
    },
    close: () => stub.close(),
  };
}

/** Every spelling of key bytes that must never show up in output. */
export function spellings(bytes: Uint8Array): string[] {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const latin = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return [b64urlEncode(bytes), hex, hex.toUpperCase(), latin];
}

/** The data key of the `URL:` line of an upload result. */
export function keyOfUrl(url: string): string {
  return url.slice(url.indexOf("#key=") + 5);
}
