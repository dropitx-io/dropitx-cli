/**
 * Client for the vault routes (dropitx-api docs/API.md, "Encrypted vaults and sync", at
 * 39ffc39) and GET /api/account. The server stores ciphertext only: nothing here ever
 * sends a path, a title, a tag, note text or a vault name. A push is a container, the
 * owner's wrapped copy of its data key, an item id and the revision the save is based on.
 *
 * A failure is a VaultClientError whose message is a sentence with the numbers of the
 * server's answer. The CLI and the MCP tools show that sentence as it is.
 */
import { getApiKey, getApiUrl } from "../config.js";
import { b64urlEncode } from "../crypto/index.js";
import { AnswerTooLargeError, NetworkError, readCapped, request } from "../http.js";
import { terminalSafe } from "../terminal.js";
import { isItemId } from "./format.js";

const KEY_TIMEOUT_MS = 60_000;
/** A push carries up to 10 MiB of container; a page of changes about 8 MiB. */
const CONTAINER_TIMEOUT_MS = 300_000;
const PAGE_TIMEOUT_MS = 120_000;

/** The most this CLI reads of an answer, by route. A larger one cannot be a valid one, and is refused as it arrives. */
const PAGE_ANSWER_MAX = 16 * 1024 * 1024;
/** A 409 carries the item as it is now, container included. */
const ERROR_ANSWER_MAX = PAGE_ANSWER_MAX;
const SMALL_ANSWER_MAX = 1024 * 1024;

const STANDARD_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const WRAPPED_KEY = /^[A-Za-z0-9_-]{80}$/;
/** A name's container is at most 4,096 bytes, so its base64 is at most this many characters. */
const VAULT_NAME_MAX_BASE64 = 4 * Math.ceil(4096 / 3);

const NO_KEY_MESSAGE = "No API key configured. Set one with `dropitx config set-key <key>` or the DROPITX_API_KEY environment variable.";
const BAD_ANSWER_MESSAGE = "The server sent an answer that cannot be read.";

/** Said after every limit answer: the local text is not lost. */
export const KEPT_NOTE_SENTENCE = "The note is kept on this machine, and `dropitx vault push` will send it later.";

/** What kind of failure an error is: the sync decides by it (a conflict, a retry, a stop). */
export type VaultErrorKind =
  /** The caller passed an id or revision that is not one. No request was made. */
  | "bad_request_local"
  /** HTTP 400: the server refused the request as malformed. */
  | "bad_request"
  | "no_key"
  | "auth"
  | "team_key"
  | "scope"
  /** 404 vault_not_found (or a codeless 404 on a vault route). */
  | "vault_not_found"
  /** 404 item_not_found (or a 404 on a non-vault route). */
  | "item_not_found"
  /** 409 revision_conflict: the server kept the other version and wrote nothing. */
  | "conflict"
  /** The five limit answers of the API. Nothing was written. */
  | "storage_limit"
  | "item_too_large"
  | "item_limit"
  | "vault_limit"
  | "rate_limited"
  /** A transport failure or a timeout. The status is 0. */
  | "network"
  /** A 2xx answer that is not what its route answers with. */
  | "bad_answer"
  /** HTTP 5xx or another server error. */
  | "other";

interface ErrorFacts {
  status?: number;
  /** The API's `detail.code`. */
  code?: string | null;
  /** The numbers a limit answer carries, by the API's names (`used_bytes`, `item_limit`, ...). */
  numbers?: Record<string, number>;
  /** 409: the item as it is now. */
  current?: VaultChange | null;
  /** 409: its revision. */
  currentRevision?: number | null;
  /** 429: the seconds Retry-After names. */
  retryAfterSeconds?: number | null;
}

export class VaultClientError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly numbers: Record<string, number>;
  readonly current: VaultChange | null;
  readonly currentRevision: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    readonly kind: VaultErrorKind,
    facts: ErrorFacts = {},
  ) {
    super(message);
    this.name = "VaultClientError";
    this.status = facts.status ?? 0;
    this.code = facts.code ?? null;
    this.numbers = facts.numbers ?? {};
    this.current = facts.current ?? null;
    this.currentRevision = facts.currentRevision ?? null;
    this.retryAfterSeconds = facts.retryAfterSeconds ?? null;
  }
}


/** ItemMeta: the server's bookkeeping of one item row. */
export interface VaultItemMeta {
  id: string;
  revision: number;
  seq: number;
  deleted: boolean;
  enc_version: number;
  size_bytes: number;
  created_at: string;
  updated_at: string;
}

/** A live item: its meta, the owner's wrapped data key (base64url) and its container (standard base64). */
export interface VaultItem extends VaultItemMeta {
  deleted: false;
  dek_wrapped: string;
  blob: string;
}

/** A tombstone: the row stays, its bytes are gone. */
export interface VaultTombstone extends VaultItemMeta {
  deleted: true;
  dek_wrapped: null;
  blob: null;
}

export type VaultChange = VaultItem | VaultTombstone;

export interface VaultSummary {
  id: string;
  /** Standard base64 of a DXE1 container holding the name, or null. */
  name: string | null;
  name_dek_wrapped: string | null;
  /** The vault's change cursor. */
  cursor: number;
  created_at: string;
  updated_at: string;
}

export interface AccountInfo {
  plan: string;
  plan_name: string;
  storage_used_bytes: number;
  storage_limit_bytes: number;
}

const badAnswer = (): VaultClientError => new VaultClientError(BAD_ANSWER_MESSAGE, "bad_answer");
const badRequest = (message = "That is not a vault id or an item id."): VaultClientError => new VaultClientError(message, "bad_request_local");

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown): value is string => typeof value === "string";
const isId = (value: unknown): value is string => typeof value === "string" && isItemId(value);

/** An ItemMeta from untrusted JSON. Anything else is refused, never guessed at. */
export function toItemMeta(raw: unknown): VaultItemMeta {
  if (!isObject(raw) || !isId(raw.id) || !isCount(raw.revision) || !isCount(raw.seq) || typeof raw.deleted !== "boolean") throw badAnswer();
  if (raw.enc_version !== 1 || !isCount(raw.size_bytes) || !isText(raw.created_at) || !isText(raw.updated_at)) throw badAnswer();
  return {
    id: raw.id,
    revision: raw.revision,
    seq: raw.seq,
    deleted: raw.deleted,
    enc_version: 1,
    size_bytes: raw.size_bytes,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  };
}

/** A full item or a tombstone, as pulls and 409 answers carry them. */
export function toVaultChange(raw: unknown): VaultChange {
  const meta = toItemMeta(raw);
  const source = raw as Record<string, unknown>;
  if (meta.deleted) {
    if (source.dek_wrapped != null || source.blob != null) throw badAnswer();
    return { ...meta, deleted: true, dek_wrapped: null, blob: null };
  }
  if (!isText(source.dek_wrapped) || !WRAPPED_KEY.test(source.dek_wrapped)) throw badAnswer();
  if (!isText(source.blob) || source.blob === "" || source.blob.length % 4 !== 0 || !STANDARD_BASE64.test(source.blob)) throw badAnswer();
  return { ...meta, deleted: false, dek_wrapped: source.dek_wrapped, blob: source.blob };
}

/** A vault. Its name and its wrapped key come together or not at all. */
function toVaultSummary(raw: unknown): VaultSummary {
  if (!isObject(raw) || !isId(raw.id) || !isCount(raw.cursor) || !isText(raw.created_at) || !isText(raw.updated_at)) throw badAnswer();
  const hasName = raw.name !== undefined && raw.name !== null;
  const hasWrap = raw.name_dek_wrapped !== undefined && raw.name_dek_wrapped !== null;
  if (hasName !== hasWrap) throw badAnswer();
  const name = hasName ? raw.name : null;
  const wrapped = hasWrap ? raw.name_dek_wrapped : null;
  if (name !== null && (!isText(name) || name.length === 0 || name.length > VAULT_NAME_MAX_BASE64 || name.length % 4 !== 0 || !STANDARD_BASE64.test(name))) throw badAnswer();
  if (wrapped !== null && (!isText(wrapped) || !WRAPPED_KEY.test(wrapped))) throw badAnswer();
  return { id: raw.id, name, name_dek_wrapped: wrapped, cursor: raw.cursor, created_at: raw.created_at, updated_at: raw.updated_at };
}


interface CallOptions {
  method: "GET" | "POST" | "PUT";
  path: string;
  json?: Record<string, unknown>;
  body?: FormData;
  timeoutMs: number;
}

/** Sends the request with the Bearer key. A missing key fails before any request is made. */
async function call(opts: CallOptions): Promise<Response> {
  const key = getApiKey();
  if (!key) throw new VaultClientError(NO_KEY_MESSAGE, "no_key");
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  const init: RequestInit = { method: opts.method, headers };
  if (opts.json) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.json);
  }
  if (opts.body) init.body = opts.body;
  try {
    return await request(`${getApiUrl()}${opts.path}`, init, opts.timeoutMs);
  } catch (error) {
    if (error instanceof NetworkError) throw new VaultClientError(error.message, "network");
    throw error;
  }
}

/** The seconds `Retry-After` names, as a number of seconds or as an HTTP date; null when it says neither. */
function retryAfterSeconds(value: string | null): number | null {
  if (value === null) return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** The numbers of an error's detail, by the API's names. */
const numbersOf = (detail: Record<string, unknown>, names: string[]): Record<string, number> =>
  Object.fromEntries(names.filter((name) => isCount(detail[name])).map((name) => [name, detail[name] as number]));

/** Turns a failed answer into the error its code names, with a sentence that carries its numbers. */
async function failure(resp: Response, what: { vault: boolean; item: boolean; vaultId?: string }): Promise<VaultClientError> {
  const text = await readCapped(resp, ERROR_ANSWER_MAX).catch(() => "");
  let detail: unknown = null;
  let shown = "Unknown error";
  try {
    const body: unknown = JSON.parse(text);
    if (isObject(body) && "detail" in body) {
      detail = body.detail;
      shown = terminalSafe(typeof detail === "string" ? detail : isObject(detail) ? (typeof detail.message === "string" ? String(detail.message) : JSON.stringify(detail)) : String(detail)) || "Unknown error";
    } else shown = terminalSafe(text) || "Unknown error";
  } catch {
    shown = terminalSafe(text) || "Unknown error";
  }
  const facts = isObject(detail) ? detail : {};
  const code = isText(facts.code) ? facts.code : null;
  const base = { status: resp.status, code };
  const { status } = resp;

  if (status === 400) return new VaultClientError(`The server refused the request (${code ?? shown}). ${KEPT_NOTE_SENTENCE}`, "bad_request", base);
  if (status === 401) return new VaultClientError(`Invalid or missing API key (${shown}). Run \`dropitx config set-key <key>\` or set DROPITX_API_KEY.`, "auth", base);
  if (status === 403 && code === "team_key_not_allowed") return new VaultClientError("A personal API key is needed: team keys cannot use vaults.", "team_key", base);
  // The server's detail is not shown: here it is a JSON object, not words.
  if (status === 403 && code === "insufficient_scope") return new VaultClientError("This API key can read but not write: a key with write access is needed for that.", "scope", base);
  if (status === 403 && code === "vault_limit_reached") {
    const numbers = numbersOf(facts, ["vault_limit", "vault_count"]);
    const count = isCount(facts.vault_count) ? `${facts.vault_count} of ` : "";
    const limit = isCount(facts.vault_limit) ? String(facts.vault_limit) : "its";
    return new VaultClientError(`The account has ${count}${limit} vaults, so no new vault was created.`, "vault_limit", { ...base, numbers });
  }
  if (status === 403 && code === "item_limit_reached") {
    const numbers = numbersOf(facts, ["item_limit", "item_count"]);
    const count = isCount(facts.item_count) ? `${facts.item_count} of ` : "";
    const limit = isCount(facts.item_limit) ? String(facts.item_limit) : "its";
    return new VaultClientError(`The vault is full: ${count}${limit} items. Nothing was sent. ${KEPT_NOTE_SENTENCE}`, "item_limit", { ...base, numbers });
  }
  if (status === 404) {
    if (code === "item_not_found" || (!what.vault && code !== "vault_not_found")) return new VaultClientError("The server does not have that item: it may have been deleted.", "item_not_found", base);
    return new VaultClientError(`The server does not have vault ${what.vaultId ?? "that"}.`, "vault_not_found", base);
  }
  if (status === 409 && code === "revision_conflict") {
    let current: VaultChange | null = null;
    try {
      current = toVaultChange(facts.current);
    } catch {
      // The sentence still carries the revision; the sync makes its copy from the cache.
    }
    const currentRevision = isCount(facts.current_revision) ? facts.current_revision : current?.revision ?? null;
    return new VaultClientError(`The note changed on the server (now revision ${currentRevision ?? "a later one"}).`, "conflict", { ...base, current, currentRevision });
  }
  if (status === 413 && code === "storage_limit") {
    const numbers = numbersOf(facts, ["used_bytes", "limit_bytes"]);
    const of = isCount(facts.used_bytes) && isCount(facts.limit_bytes) ? `${facts.used_bytes} of ${facts.limit_bytes} bytes used. ` : "";
    return new VaultClientError(`Storage is full: ${of}Nothing was sent. ${KEPT_NOTE_SENTENCE}`, "storage_limit", { ...base, numbers });
  }
  if (status === 413 && code === "item_too_large") {
    const numbers = numbersOf(facts, ["max_bytes"]);
    const limit = isCount(facts.max_bytes) ? ` of ${facts.max_bytes} bytes` : "";
    return new VaultClientError(`The note is over the limit${limit} for one item. Nothing was sent. ${KEPT_NOTE_SENTENCE}`, "item_too_large", { ...base, numbers });
  }
  if (status === 429) {
    const seconds = retryAfterSeconds(resp.headers.get("retry-after"));
    const wait = seconds === null ? "" : `: wait ${seconds} seconds`;
    return new VaultClientError(`The server limits writes${wait}. Nothing was sent. ${KEPT_NOTE_SENTENCE}`, "rate_limited", { ...base, retryAfterSeconds: seconds });
  }
  return new VaultClientError(`API error (${status}): ${shown}`, "other", base);
}

/** A 2xx answer read up to `maxBytes` and parsed by `parse`; anything else is a bad answer, and none of its body is quoted. */
async function answer<T>(resp: Response, maxBytes: number, parse: (raw: Record<string, unknown>) => T, what: { vault: boolean; item: boolean; vaultId?: string }): Promise<T> {
  if (resp.status >= 400) throw await failure(resp, what);
  let text: string;
  try {
    text = await readCapped(resp, maxBytes);
  } catch (error) {
    if (error instanceof AnswerTooLargeError) throw new VaultClientError(error.message, "bad_answer", { status: resp.status });
    throw error;
  }
  let raw: unknown = null;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    // not JSON: the caller's sentence says so
  }
  if (!isObject(raw)) throw badAnswer();
  try {
    return parse(raw);
  } catch (error) {
    if (error instanceof VaultClientError) throw error;
    throw badAnswer();
  }
}

const vaultPath = (vaultId: string): string => {
  if (!isItemId(vaultId)) throw badRequest();
  return `/api/vaults/${encodeURIComponent(vaultId)}`;
};
const itemPath = (vaultId: string, id: string): string => {
  if (!isItemId(id)) throw badRequest();
  return `${vaultPath(vaultId)}/items/${encodeURIComponent(id)}`;
};

/** GET /api/vaults: the account's vaults, oldest first, and how many the plan allows. */
export async function listVaults(): Promise<{ vaults: VaultSummary[]; vault_limit: number }> {
  const resp = await call({ method: "GET", path: "/api/vaults", timeoutMs: KEY_TIMEOUT_MS });
  return answer(
    resp,
    SMALL_ANSWER_MAX,
    (raw) => {
      if (!Array.isArray(raw.vaults) || !isCount(raw.vault_limit)) throw badAnswer();
      return { vaults: raw.vaults.map(toVaultSummary), vault_limit: raw.vault_limit };
    },
    { vault: false, item: false },
  );
}

/** POST /api/vaults: a vault with a sealed name, or one without a name. The server must answer 201. */
export async function createVault(name: { name: string; name_dek_wrapped: string } | null): Promise<VaultSummary> {
  const resp = await call({ method: "POST", path: "/api/vaults", json: name ?? {}, timeoutMs: KEY_TIMEOUT_MS });
  if (resp.status !== 201) throw await failure(resp, { vault: false, item: false });
  return answer(resp, SMALL_ANSWER_MAX, toVaultSummary, { vault: false, item: false });
}

/** One page returned by `GET /api/vaults/{vault}/changes`. */
export interface ChangesPage {
  items: VaultChange[];
  cursor: number;
  has_more: boolean;
}

/** GET /api/vaults/{vault}/changes: the items changed after `since`, oldest first, tombstones included. */
export async function getChanges(vaultId: string, since: number, limit = 100): Promise<ChangesPage> {
  const query = new URLSearchParams({ since: String(since), limit: String(limit) });
  const path = vaultPath(vaultId);
  const resp = await call({ method: "GET", path: `${path}/changes?${query}`, timeoutMs: PAGE_TIMEOUT_MS });
  return answer(
    resp,
    PAGE_ANSWER_MAX,
    (raw) => {
      if (!Array.isArray(raw.items) || !isCount(raw.cursor) || typeof raw.has_more !== "boolean") throw badAnswer();
      return { items: raw.items.map(toVaultChange), cursor: raw.cursor, has_more: raw.has_more };
    },
    { vault: true, item: false, vaultId },
  );
}

/** The multipart body of a push: exactly `file`, `dek_wrapped` and `expected_revision`. The file part is named by the item id, never by the note. */
export function pushForm(id: string, container: Uint8Array, dekWrapped: Uint8Array, expectedRevision: number): FormData {
  const form = new FormData();
  form.append("file", new Blob([container as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }), id);
  form.append("dek_wrapped", b64urlEncode(dekWrapped));
  form.append("expected_revision", String(expectedRevision));
  return form;
}

/**
 * PUT /api/vaults/{vault}/items/{item}: 201 for a create (`expectedRevision` 0), 200 for a
 * replace at the revision it names. A 409 answers the item as it is now. An answer that
 * names another item than the one written is a bad answer: nothing is filed from it.
 */
export async function putItem(vaultId: string, id: string, body: { container: Uint8Array; dekWrapped: Uint8Array; expectedRevision: number }): Promise<VaultItemMeta> {
  if (!isCount(body.expectedRevision)) throw badRequest("That is not an expected revision.");
  const form = pushForm(id, body.container, body.dekWrapped, body.expectedRevision);
  const resp = await call({ method: "PUT", path: itemPath(vaultId, id), body: form, timeoutMs: CONTAINER_TIMEOUT_MS });
  const what = { vault: true, item: true, vaultId };
  if (resp.status !== 200 && resp.status !== 201) {
    const refused = await failure(resp, what);
    if (refused.current !== null && refused.current.id !== id) throw badAnswer();
    throw refused;
  }
  const meta = await answer(resp, SMALL_ANSWER_MAX, toItemMeta, what);
  if (meta.id !== id) throw badAnswer();
  return meta;
}

/** GET /api/vaults/{vault}/items/{item}: one item or tombstone as the server holds it now. */
export async function getItem(vaultId: string, id: string): Promise<VaultChange> {
  const resp = await call({ method: "GET", path: itemPath(vaultId, id), timeoutMs: CONTAINER_TIMEOUT_MS });
  const what = { vault: true, item: true, vaultId };
  const change = await answer(resp, PAGE_ANSWER_MAX, toVaultChange, what);
  if (change.id !== id) throw badAnswer();
  return change;
}

/** GET /api/account: the plan and the storage numbers. */
export async function getAccount(): Promise<AccountInfo> {
  const resp = await call({ method: "GET", path: "/api/account", timeoutMs: KEY_TIMEOUT_MS });
  return answer(
    resp,
    SMALL_ANSWER_MAX,
    (raw) => {
      if (!isText(raw.plan) || !isText(raw.plan_name) || !isCount(raw.storage_used_bytes) || !isCount(raw.storage_limit_bytes)) throw badAnswer();
      return { plan: raw.plan, plan_name: raw.plan_name, storage_used_bytes: raw.storage_used_bytes, storage_limit_bytes: raw.storage_limit_bytes };
    },
    { vault: false, item: false },
  );
}
