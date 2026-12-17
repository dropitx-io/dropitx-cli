/**
 * Client for the /api/v1/documents endpoints (Bearer API-key auth).
 * Every call uses a 60-second timeout to ride out server cold starts.
 */
import { getApiKey, getApiUrl, getFrontendUrl } from "./config.js";
import { errorDetail, NetworkError, request } from "./http.js";

/** Matches the server-side DocumentCreate.max_length. */
export const MAX_CONTENT_LENGTH = 5_000_000;

const TIMEOUT_MS = 60_000;

export class V1ClientError extends Error {
  /** The API's stable `detail.code`, when it sent one (for example `encrypted_conflict`). */
  readonly code?: string;

  constructor(
    readonly status: number,
    message: string,
    code?: string,
  ) {
    super(message);
    this.name = "V1ClientError";
    this.code = code;
  }
}

export interface DocumentResult {
  id: string;
  slug: string;
  filename: string | null;
  title: string | null;
  content: string;
  is_private: boolean;
  view_count: number;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  /** Number of the current content (G5); undefined until the API sends it. Pass it back as `expected_revision`. */
  revision?: number;
  /** Who wrote the current content: `{user_id, key_id, key_name}` (G7). */
  updated_by?: JsonObject;
  /** Comment activity on the single-document GET (G8). */
  comment_count?: number;
  last_comment_at?: string | null;
  /** Set when the API says the page is encrypted (a DXE1 row carries enc_version 1 and no content). */
  encrypted?: boolean;
  enc_version?: number | null;
  /** Not part of the API response; built from the frontend URL and slug. */
  url: string;
}

export type JsonObject = Record<string, unknown>;

export function toDocumentResult(data: JsonObject): DocumentResult {
  const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  const optStr = (v: unknown) => (typeof v === "string" ? v : null);
  const slug = str(data.slug);
  const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
  const activity: Partial<DocumentResult> = {};
  if (typeof data.revision === "number") activity.revision = data.revision;
  if (isObject(data.updated_by)) activity.updated_by = data.updated_by;
  if (typeof data.comment_count === "number") activity.comment_count = data.comment_count;
  if (typeof data.last_comment_at === "string" || data.last_comment_at === null) {
    activity.last_comment_at = data.last_comment_at;
  }
  if (typeof data.encrypted === "boolean") activity.encrypted = data.encrypted;
  if (typeof data.enc_version === "number" || data.enc_version === null) activity.enc_version = data.enc_version;
  return {
    id: str(data.id),
    slug,
    filename: optStr(data.filename),
    title: optStr(data.title),
    content: str(data.content),
    is_private: data.is_private === true,
    view_count: typeof data.view_count === "number" ? data.view_count : 0,
    created_at: str(data.created_at),
    updated_at: str(data.updated_at),
    expires_at: optStr(data.expires_at),
    url: slug ? `${getFrontendUrl()}/s/${slug}` : "",
    ...activity,
  };
}

function authHeader(): Record<string, string> {
  const key = getApiKey();
  if (!key) {
    throw new V1ClientError(
      401,
      "No API key configured. Set one with `dropitx config set-key <key>` " +
        "or the DROPITX_API_KEY environment variable.",
    );
  }
  return { Authorization: `Bearer ${key}` };
}

/** The `current_revision` of a G5 conflict body (`{"code": "revision_conflict", ...}`), or undefined. */
function revisionConflict(detail: string): number | undefined {
  try {
    const body: unknown = JSON.parse(detail);
    if (body && typeof body === "object" && (body as JsonObject).code === "revision_conflict") {
      const current = (body as JsonObject).current_revision;
      return typeof current === "number" ? current : undefined;
    }
  } catch {
    // plain-text detail: not a conflict body
  }
  return undefined;
}

/** The `code` of an error detail that is an object with one (`{"code": "...", ...}`). */
function detailCode(detail: string): string | undefined {
  try {
    const body: unknown = JSON.parse(detail);
    if (isObject(body) && typeof body.code === "string") return body.code;
  } catch {
    // a plain-text detail has no code
  }
  return undefined;
}

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

async function errorFor(resp: Response): Promise<V1ClientError> {
  const status = resp.status;
  const detail = await errorDetail(resp);
  const code = detailCode(detail);
  if (status === 401 && /password/i.test(detail)) {
    // Comment routes answer 401 for the share password, which is not an API-key problem.
    return new V1ClientError(status, `${detail}: pass the page password (the share password, not the API key).`);
  }
  if (status === 401) {
    return new V1ClientError(
      status,
      `Invalid or missing API key (${detail}). Run \`dropitx config set-key <key>\` or set DROPITX_API_KEY.`,
    );
  }
  if (status === 404) return new V1ClientError(status, `Not found: ${detail}`, code);
  if (status === 409) {
    const current = revisionConflict(detail);
    if (current !== undefined) {
      return new V1ClientError(status, `Page changed since you read it (now revision ${current}): re-read and merge.`);
    }
  }
  if (status === 410) return new V1ClientError(status, `Document has expired: ${detail}`, code);
  return new V1ClientError(status, `API error (${status}): ${detail}`, code);
}

async function call(
  method: string,
  path: string,
  opts: {
    json?: JsonObject;
    query?: Record<string, string | number>;
    headers?: Record<string, string>;
    /** Path prefix after the API URL; the comment routes live outside /api/v1. */
    base?: string;
  } = {},
): Promise<unknown> {
  const headers = { ...authHeader(), ...opts.headers };
  let url = `${getApiUrl()}${opts.base ?? "/api/v1"}${path}`;
  if (opts.query && Object.keys(opts.query).length > 0) {
    url += `?${new URLSearchParams(Object.entries(opts.query).map(([k, v]) => [k, String(v)]))}`;
  }
  const init: RequestInit = { method, headers };
  if (opts.json) {
    init.body = JSON.stringify(opts.json);
    headers["Content-Type"] = "application/json";
  }

  let resp: Response;
  try {
    resp = await request(url, init, TIMEOUT_MS);
  } catch (err) {
    if (err instanceof NetworkError) throw new V1ClientError(0, err.message);
    throw err;
  }
  if (resp.status >= 400) throw await errorFor(resp);

  const text = await resp.text();
  return text ? JSON.parse(text) : null;
}

const docPath = (slug: string) => `/documents/${encodeURIComponent(slug)}`;

function checkLength(content: string): void {
  if (content.length > MAX_CONTENT_LENGTH) {
    throw new V1ClientError(400, `Content exceeds ${MAX_CONTENT_LENGTH.toLocaleString("en-US")} character limit.`);
  }
}

export interface CreateOptions {
  filename?: string | null;
  title?: string | null;
  isPrivate?: boolean;
  /** Seconds from now. */
  expiresIn?: number | null;
}

/** POST /api/v1/documents. */
export async function createDocument(content: string, opts: CreateOptions = {}): Promise<DocumentResult> {
  checkLength(content);
  const payload: JsonObject = { content, is_private: opts.isPrivate ?? false };
  if (opts.filename) payload.filename = opts.filename;
  if (opts.title) payload.title = opts.title;
  if (opts.expiresIn !== undefined && opts.expiresIn !== null) payload.expires_in = opts.expiresIn;
  return toDocumentResult((await call("POST", "/documents", { json: payload })) as JsonObject);
}

/** GET /api/v1/documents/{slug}. */
export async function getDocument(slug: string): Promise<DocumentResult> {
  return toDocumentResult((await call("GET", docPath(slug))) as JsonObject);
}

/** GET /api/v1/documents?page=&limit=. */
export async function listDocuments(page = 1, limit = 20): Promise<DocumentResult[]> {
  const items = (await call("GET", "/documents", { query: { page, limit } })) as JsonObject[];
  return items.map(toDocumentResult);
}

export interface UpdateOptions {
  content?: string | null;
  filename?: string | null;
  title?: string | null;
  isPrivate?: boolean | null;
  /** G5: fail with a 409 instead of overwriting when the page is no longer at this revision. */
  expectedRevision?: number | null;
}

/** PATCH /api/v1/documents/{slug}; the server saves a revision when content changes. */
export async function updateDocument(slug: string, opts: UpdateOptions): Promise<DocumentResult> {
  if (opts.content !== undefined && opts.content !== null) checkLength(opts.content);
  const payload: JsonObject = {};
  if (opts.content !== undefined && opts.content !== null) payload.content = opts.content;
  if (opts.filename !== undefined && opts.filename !== null) payload.filename = opts.filename;
  if (opts.title !== undefined && opts.title !== null) payload.title = opts.title;
  if (opts.isPrivate !== undefined && opts.isPrivate !== null) payload.is_private = opts.isPrivate;
  if (Object.keys(payload).length === 0) throw new V1ClientError(400, "No fields to update.");
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== null) {
    payload.expected_revision = opts.expectedRevision;
  }
  return toDocumentResult((await call("PATCH", docPath(slug), { json: payload })) as JsonObject);
}

/** DELETE /api/v1/documents/{slug}. */
export async function deleteDocument(slug: string): Promise<void> {
  await call("DELETE", docPath(slug));
}

/** GET .../revisions — returns `{ revisions: [...], total }`. */
export async function listRevisions(slug: string, page = 1, limit = 20, since?: string | null): Promise<JsonObject> {
  const query: Record<string, string | number> = { page, limit };
  if (since) query.since = since;
  return (await call("GET", `${docPath(slug)}/revisions`, { query })) as JsonObject;
}

/** GET .../revisions/{revision}. */
export async function getRevision(slug: string, revision: number): Promise<JsonObject> {
  return (await call("GET", `${docPath(slug)}/revisions/${revision}`)) as JsonObject;
}

/** POST .../revisions/{revision}/restore — the live content is saved as a new revision first. */
export async function restoreRevision(slug: string, revision: number): Promise<JsonObject> {
  return (await call("POST", `${docPath(slug)}/revisions/${revision}/restore`)) as JsonObject;
}

const commentsPath = (slug: string) => `/shares/${encodeURIComponent(slug)}/comments`;

/** Share password for a password-protected page, sent as `X-Share-Password`. */
const passwordHeader = (password?: string | null): Record<string, string> =>
  password ? { "X-Share-Password": password } : {};

export interface ListCommentsOptions {
  /** ISO 8601; only comments created after it, oldest first. */
  since?: string | null;
  page?: number;
  perPage?: number;
  password?: string | null;
}

/** GET /api/shares/{slug}/comments — returns `{ comments, total, page, per_page }`. */
export async function listComments(slug: string, opts: ListCommentsOptions = {}): Promise<JsonObject> {
  const query: Record<string, string | number> = {};
  if (opts.since) query.since = opts.since;
  if (opts.page !== undefined) query.page = opts.page;
  if (opts.perPage !== undefined) query.per_page = opts.perPage;
  return (await call("GET", commentsPath(slug), {
    base: "/api",
    query,
    headers: passwordHeader(opts.password),
  })) as JsonObject;
}

export interface AddCommentOptions {
  parentId?: string | null;
  password?: string | null;
}

/** POST /api/shares/{slug}/comments. The server signs the comment from the key; no author name is sent. */
export async function addComment(slug: string, content: string, opts: AddCommentOptions = {}): Promise<JsonObject> {
  if (!content) throw new V1ClientError(400, "Comment content is empty.");
  const payload: JsonObject = { content };
  if (opts.parentId) payload.parent_id = opts.parentId;
  return (await call("POST", commentsPath(slug), {
    base: "/api",
    json: payload,
    headers: passwordHeader(opts.password),
  })) as JsonObject;
}
