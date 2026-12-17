/**
 * Client for the E2EE (DXE1) endpoints: the account key, encrypted items and the
 * public share reads. The server stores ciphertext only: nothing here ever sends
 * a passphrase or a data key. The account-key and encrypted-item routes take
 * `Authorization: Bearer <api key>` like v1-client.ts; the two share routes are
 * public and get no Authorization header.
 */
import { getApiKey, getApiUrl } from "./config.js";
import { b64urlEncode } from "./crypto/index.js";
import { AnswerTooLargeError, errorDetail, NetworkError, readCapped, request } from "./http.js";
import { terminalSafe } from "./terminal.js";
import type { JsonObject } from "./v1-client.js";

const KEY_TIMEOUT_MS = 60_000;
/** A container is at most about 54 MB (50 MiB of plaintext plus framing). */
const CONTAINER_TIMEOUT_MS = 300_000;

/** The most this CLI reads of an answer, by route. A larger one cannot be a valid one, and is refused before it is parsed. */
const KEY_ANSWER_MAX = 64 * 1024;
const ITEM_ANSWER_MAX = 1024 * 1024;
/** The container of the largest page, 50 MiB, is about 70 MB as base64. */
const CONTENT_ANSWER_MAX = 80 * 1024 * 1024;
/** An error's detail is a sentence or two; a longer body is not read. */
const ERROR_ANSWER_MAX = 64 * 1024;

/** The multipart file part's constant name: the title never travels outside the container. */
export const CONTAINER_PART_NAME = "page.dxe";

export class E2eeClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "E2eeClientError";
  }
}

/** The server's detail of a failed call: its text, and its stable `code` when it sent one. */
interface ApiError {
  status: number;
  text: string;
  code?: string;
}

// The sentences the CLI and the MCP tools share, so both say the same thing.

export const NO_ACCOUNT_KEY_MESSAGE = "No account key yet. Run `dropitx key init` first.";
export const TEAM_KEY_MESSAGE =
  "A personal API key is needed: team keys cannot use the account key or the encrypted items.";
/** A 404 on a share: private pages answer 404 to everyone but their owner. */
export const NOT_FOUND_MESSAGE =
  "Not found, or a private page: private encrypted pages cannot be read with an API key yet; open it in the web app.";
export const PASSWORD_PROTECTED_MESSAGE =
  "This page needs its share password, which only the web app can ask for: open it in a browser.";
export const GONE_MESSAGE = "This page is no longer available: it was read once, burned or has expired.";
export const ENCRYPTED_VERSIONS_MESSAGE =
  "This page is end-to-end encrypted and its versions are not available through the API.";
const ACCOUNT_KEY_CONFLICT_MESSAGE =
  "The account key already exists, or changed since it was read: nothing was replaced.";
/** A 2xx body that is not the JSON object its route answers with. */
const NOT_JSON_OBJECT_MESSAGE = "The server sent an answer that is not a JSON object.";
const UNREADABLE_RECORD_MESSAGE = "The server sent an account key record that cannot be read.";

/** The wire shape of GET and PUT /api/account/key (base64url strings). */
export interface AccountKeyRecord {
  v: 1;
  kdf: { id: string; iterations: number };
  salt: string;
  mk_wrapped_pass: string;
  mk_wrapped_recovery: string;
  updated_at: string | null;
}

/** GET /api/shares/{slug}: metadata and access state, never content. */
export interface ShareMeta {
  slug: string;
  filename: string | null;
  title: string | null;
  mime_type: string | null;
  file_size: number | null;
  created_at: string;
  expires_at: string | null;
  is_private: boolean;
  has_password: boolean;
  burn_after_reading: boolean;
  burned: boolean;
  one_time_download: boolean;
  encrypted: boolean;
  enc_version: number | null;
  /** Present on an encrypted page: the owner's copy of the data key (base64url). */
  dek_wrapped_owner: string | null;
  is_owner: boolean;
}

/** GET /api/shares/{slug}/content. A DXE1 page arrives as `encoding: "base64"`. */
export interface ShareContent {
  slug: string;
  filename: string | null;
  title: string | null;
  content: string;
  encoding: string;
  encrypted: boolean;
  enc_version: number | null;
  dek_wrapped_owner: string | null;
  burn_after_reading: boolean;
  burned: boolean;
  is_private: boolean;
  password_protected: boolean;
}

/** An encrypted item the server stored. */
export interface EncryptedItemResult {
  slug: string;
  url: string;
  filename: string | null;
  encrypted: boolean;
  encVersion: number | null;
  /** Null when the server did not say (the update route does not). */
  burnAfterReading: boolean | null;
  oneTimeDownload: boolean | null;
  expiresAt: string | null;
  passwordProtected: boolean | null;
}

export interface EncryptedItemOptions {
  isPrivate?: boolean;
  expiresIn?: string;
  burnAfterReading?: boolean;
  password?: string;
  customSlug?: string;
}

export interface EncryptedUpdateOptions {
  isPrivate?: boolean;
  expiresIn?: string;
  maxDownloads?: number;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const optStr = (v: unknown) => (typeof v === "string" ? v : null);
const bool = (v: unknown) => (typeof v === "boolean" ? v : false);
/**
 * A flag that makes a read use the page up, read from its safe side: set unless the server
 * said no with false, 0 or null, or said nothing. Any other spelling counts as set.
 */
const consumingFlag = (v: unknown) => !(v === false || v === 0 || v === null || v === undefined);
const optBool = (v: unknown) => (typeof v === "boolean" ? v : null);
const optInt = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : null);
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
/** A string of a result that is shown to the user: as `optStr` reads it, without control characters. */
const optShown = (v: unknown): string | null => {
  const text = optStr(v);
  return text === null ? null : terminalSafe(text);
};

/**
 * Reads an account key record; a server answer that is not one is an error, never key
 * material. `kdf.id` stays as it was sent (it is compared, not shown); the date is shown.
 */
export function toAccountKeyRecord(data: unknown): AccountKeyRecord {
  const record: JsonObject = isObject(data) ? data : {};
  const kdf: JsonObject | null = isObject(record.kdf) ? record.kdf : null;
  const isString = (v: unknown): v is string => typeof v === "string";
  if (
    record.v !== 1 ||
    kdf === null ||
    !isString(kdf.id) ||
    typeof kdf.iterations !== "number" ||
    !isString(record.salt) ||
    !isString(record.mk_wrapped_pass) ||
    !isString(record.mk_wrapped_recovery)
  ) {
    throw new E2eeClientError(0, UNREADABLE_RECORD_MESSAGE);
  }
  return {
    v: 1,
    kdf: { id: kdf.id, iterations: kdf.iterations },
    salt: record.salt,
    mk_wrapped_pass: record.mk_wrapped_pass,
    mk_wrapped_recovery: record.mk_wrapped_recovery,
    updated_at: optShown(record.updated_at),
  };
}

/** The strings of a result are shown (the result block, a tool result), so they carry no control characters. */
export function toEncryptedItemResult(data: JsonObject): EncryptedItemResult {
  return {
    slug: optShown(data.slug) ?? "",
    url: optShown(data.url) ?? "",
    filename: optShown(data.filename),
    encrypted: data.encrypted === true,
    encVersion: optInt(data.enc_version),
    burnAfterReading: optBool(data.burn_after_reading),
    oneTimeDownload: optBool(data.one_time_download),
    expiresAt: optShown(data.expires_at),
    passwordProtected: optBool(data.password_protected),
  };
}

export function toShareMeta(data: JsonObject): ShareMeta {
  return {
    slug: str(data.slug),
    filename: optStr(data.filename),
    title: optStr(data.title),
    mime_type: optStr(data.mime_type),
    file_size: optInt(data.file_size),
    created_at: str(data.created_at),
    expires_at: optStr(data.expires_at),
    is_private: bool(data.is_private),
    has_password: bool(data.has_password),
    burn_after_reading: consumingFlag(data.burn_after_reading),
    burned: bool(data.burned),
    one_time_download: consumingFlag(data.one_time_download),
    encrypted: bool(data.encrypted),
    enc_version: optInt(data.enc_version),
    dek_wrapped_owner: optStr(data.dek_wrapped_owner),
    is_owner: bool(data.is_owner),
  };
}

export function toShareContent(data: JsonObject): ShareContent {
  return {
    slug: str(data.slug),
    filename: optStr(data.filename),
    title: optStr(data.title),
    content: str(data.content),
    encoding: str(data.encoding),
    encrypted: bool(data.encrypted),
    enc_version: optInt(data.enc_version),
    dek_wrapped_owner: optStr(data.dek_wrapped_owner),
    burn_after_reading: consumingFlag(data.burn_after_reading),
    burned: bool(data.burned),
    is_private: bool(data.is_private),
    password_protected: bool(data.password_protected),
  };
}

function authHeader(): Record<string, string> {
  const key = getApiKey();
  if (!key) {
    throw new E2eeClientError(
      401,
      "No API key configured. Set one with `dropitx config set-key <key>` " +
        "or the DROPITX_API_KEY environment variable.",
    );
  }
  return { Authorization: `Bearer ${key}` };
}

/** The API's error text and code. An object detail with a `message` reads as that message. */
async function apiError(resp: Response): Promise<ApiError> {
  const raw = await errorDetail(resp, ERROR_ANSWER_MAX);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) {
      const code = typeof parsed.code === "string" ? parsed.code : undefined;
      return { status: resp.status, text: typeof parsed.message === "string" ? terminalSafe(parsed.message) : raw, code };
    }
  } catch {
    // a plain-text detail
  }
  return { status: resp.status, text: raw };
}

function errorFor(error: ApiError, opts: { auth: boolean; publicShare: boolean }): E2eeClientError {
  const { status, text, code } = error;
  if (opts.auth && status === 401) {
    return new E2eeClientError(
      status,
      `Invalid or missing API key (${text}). Run \`dropitx config set-key <key>\` or set DROPITX_API_KEY.`,
    );
  }
  if (status === 403 && code === "team_key_not_allowed") return new E2eeClientError(status, TEAM_KEY_MESSAGE);
  if (status === 403 && code === "insufficient_scope") {
    return new E2eeClientError(status, `A personal API key with more access is needed (${text}).`);
  }
  if (status === 404 && opts.publicShare) return new E2eeClientError(status, NOT_FOUND_MESSAGE);
  if (status === 409 && code === "account_key_conflict") return new E2eeClientError(status, ACCOUNT_KEY_CONFLICT_MESSAGE);
  if (status === 410) return new E2eeClientError(status, GONE_MESSAGE);
  if (status === 404) return new E2eeClientError(status, `Not found: ${text}`);
  return new E2eeClientError(status, `API error (${status}): ${text}`);
}

interface CallOptions {
  method: "GET" | "POST" | "PUT";
  path: string;
  /** Sends the Bearer header (and fails first without a key). Off for the public share routes. */
  auth?: boolean;
  json?: JsonObject;
  body?: FormData;
  timeoutMs: number;
}

async function call(opts: CallOptions): Promise<Response> {
  // A missing key fails before any request is made.
  const headers = opts.auth === false ? {} : authHeader();
  const init: RequestInit = { method: opts.method, headers };
  if (opts.json) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.json);
  }
  if (opts.body) init.body = opts.body;
  try {
    return await request(`${getApiUrl()}${opts.path}`, init, opts.timeoutMs);
  } catch (err) {
    if (err instanceof NetworkError) throw new E2eeClientError(0, err.message);
    throw err;
  }
}

async function check(resp: Response, opts: { auth: boolean; publicShare: boolean }): Promise<void> {
  if (resp.status < 400) return;
  throw errorFor(await apiError(resp), opts);
}

/**
 * The answer as a JSON object. One over `maxBytes` is refused as it arrives. One that is
 * not a JSON object, a body that is not JSON included, is refused by `notAnObject`, so
 * none of its body is quoted.
 */
async function readJson(resp: Response, maxBytes: number, notAnObject: string): Promise<JsonObject> {
  let text: string;
  try {
    text = await readCapped(resp, maxBytes);
  } catch (error) {
    if (error instanceof AnswerTooLargeError) throw new E2eeClientError(resp.status, error.message);
    throw error;
  }
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: the caller's sentence says so.
  }
  if (!isObject(parsed)) throw new E2eeClientError(resp.status, notAnObject);
  return parsed;
}

const sharePath = (slug: string, suffix = "") => `/api/shares/${encodeURIComponent(slug)}${suffix}`;

/** GET /api/account/key: the stored record, or null when the account has no key yet. */
export async function getAccountKey(): Promise<AccountKeyRecord | null> {
  const resp = await call({ method: "GET", path: "/api/account/key", timeoutMs: KEY_TIMEOUT_MS });
  if (resp.status === 404) {
    const error = await apiError(resp);
    if (error.code === "account_key_missing") return null;
    throw errorFor(error, { auth: true, publicShare: false });
  }
  await check(resp, { auth: true, publicShare: false });
  return toAccountKeyRecord(await readJson(resp, KEY_ANSWER_MAX, UNREADABLE_RECORD_MESSAGE));
}

/**
 * PUT /api/account/key: "created" (201) for a new record, "replaced" (200) when
 * `prevUpdatedAt` names the record's current `updated_at`. Any other answer is an error.
 */
export async function putAccountKey(
  record: AccountKeyRecord,
  opts: { prevUpdatedAt?: string | null } = {},
): Promise<"created" | "replaced"> {
  const payload: JsonObject = {
    v: 1,
    kdf: { id: record.kdf.id, iterations: record.kdf.iterations },
    salt: record.salt,
    mk_wrapped_pass: record.mk_wrapped_pass,
    mk_wrapped_recovery: record.mk_wrapped_recovery,
  };
  if (opts.prevUpdatedAt) payload.prev_updated_at = opts.prevUpdatedAt;
  const resp = await call({ method: "PUT", path: "/api/account/key", json: payload, timeoutMs: KEY_TIMEOUT_MS });
  if (resp.status === 201) return "created";
  if (resp.status === 200) return "replaced";
  throw errorFor(await apiError(resp), { auth: true, publicShare: false });
}

/**
 * The multipart body of POST /api/encrypted and PUT /api/encrypted/{slug}:
 * exactly `file`, `dek_wrapped_owner`, and the options that are set. Nothing
 * else, ever: no title, no passphrase, no data key.
 */
export function encryptedForm(container: Uint8Array, dekWrappedOwner: Uint8Array, fields: [string, string][]): FormData {
  const form = new FormData();
  // Blob copies the bytes it is given; the cast is only for its narrower type.
  form.append("file", new Blob([container as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }), CONTAINER_PART_NAME);
  form.append("dek_wrapped_owner", b64urlEncode(dekWrappedOwner));
  for (const [name, value] of fields) form.append(name, value);
  return form;
}

/** The options that are set, as the multipart text fields the server reads (unset ones are not sent). */
function setFields(fields: Record<string, string | number | boolean | undefined>): [string, string][] {
  return Object.entries(fields)
    .filter((pair): pair is [string, string | number | boolean] => pair[1] !== undefined)
    .map(([name, value]) => [name, String(value)]);
}

/** POST /api/encrypted: store a new encrypted share. `is_private` is sent when it is set, as the MCP server needs it. */
export async function createEncryptedItem(
  container: Uint8Array,
  dekWrappedOwner: Uint8Array,
  opts: EncryptedItemOptions = {},
): Promise<EncryptedItemResult> {
  const form = encryptedForm(
    container,
    dekWrappedOwner,
    setFields({
      is_private: opts.isPrivate === undefined ? undefined : opts.isPrivate ? "true" : "false",
      expires_in: opts.expiresIn,
      burn_after_reading: opts.burnAfterReading === true ? "true" : undefined,
      password: opts.password,
      custom_slug: opts.customSlug,
    }),
  );
  const resp = await call({ method: "POST", path: "/api/encrypted", body: form, timeoutMs: CONTAINER_TIMEOUT_MS });
  await check(resp, { auth: true, publicShare: false });
  return toEncryptedItemResult(await readJson(resp, ITEM_ANSWER_MAX, NOT_JSON_OBJECT_MESSAGE));
}

/** PUT /api/encrypted/{slug}: replace an encrypted page's container (its owner only). */
export async function updateEncryptedItem(
  slug: string,
  container: Uint8Array,
  dekWrappedOwner: Uint8Array,
  opts: EncryptedUpdateOptions = {},
): Promise<EncryptedItemResult> {
  const form = encryptedForm(
    container,
    dekWrappedOwner,
    setFields({ is_private: opts.isPrivate, expires_in: opts.expiresIn, max_downloads: opts.maxDownloads }),
  );
  const resp = await call({ method: "PUT", path: `/api/encrypted/${encodeURIComponent(slug)}`, body: form, timeoutMs: CONTAINER_TIMEOUT_MS });
  await check(resp, { auth: true, publicShare: false });
  return toEncryptedItemResult(await readJson(resp, ITEM_ANSWER_MAX, NOT_JSON_OBJECT_MESSAGE));
}

/** GET /api/shares/{slug}: metadata and access state. No side effects, no key sent. */
export async function getShareMeta(slug: string): Promise<ShareMeta> {
  const resp = await call({ method: "GET", path: sharePath(slug), auth: false, timeoutMs: KEY_TIMEOUT_MS });
  await check(resp, { auth: false, publicShare: true });
  return toShareMeta(await readJson(resp, ITEM_ANSWER_MAX, NOT_JSON_OBJECT_MESSAGE));
}

/** GET /api/shares/{slug}/content. Reading a burn-after-reading or one-time page uses it up. */
export async function getShareContent(slug: string): Promise<ShareContent> {
  const resp = await call({ method: "GET", path: sharePath(slug, "/content"), auth: false, timeoutMs: CONTAINER_TIMEOUT_MS });
  await check(resp, { auth: false, publicShare: true });
  return toShareContent(await readJson(resp, CONTENT_ANSWER_MAX, NOT_JSON_OBJECT_MESSAGE));
}
