import { b64urlEncode, createAccount, deriveItemWrapKey } from "../src/crypto/index.js";
import type { AccountKeyRecord } from "../src/e2ee-client.js";
import type { JsonObject } from "../src/v1-client.js";
import { type RecordedRequest, SAMPLE_DOC, startStub, type Stub, type StubReply } from "./helpers.js";

/** The passphrase of the account key the fake API starts with. */
export const PASSPHRASE = "tangerine vault soda quilt";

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
}

export interface FakeApi {
  stub: Stub;
  state: FakeApiState;
  /** Stores a container as an encrypted page and returns its slug. */
  addItem: (slug: string, container: Uint8Array, item?: Partial<FakeItem>) => void;
  /** Answers one request first, when `override` returns a reply for it. */
  setOverride: (override: (req: RecordedRequest) => StubReply | undefined) => void;
  close: () => Promise<void>;
}

const json = (body: unknown, status = 200): StubReply => ({ status, json: body });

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

/**
 * A local DropItX with the E2EE routes, in memory, standing in for the API in tests.
 * It never decrypts: it stores the container exactly and answers the way
 * app/internal/e2ee.py, app/public/shares.py and app/v1/documents.py do.
 */
export async function startFakeApi(opts: { account?: boolean } = {}): Promise<FakeApi> {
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
  let override: ((req: RecordedRequest) => StubReply | undefined) | null = null;
  const item = (slug: string): FakeItem | undefined => state.items.get(slug);

  const stub = await startStub(async (req) => {
    state.seen.push(`${req.method} ${req.path}`);
    const forced = override?.(req);
    if (forced) return forced;
    const method = req.method;
    const path = req.path;
    const body = req.body.toString("utf8");
    const authed = req.headers.authorization === "Bearer shk_test";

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
