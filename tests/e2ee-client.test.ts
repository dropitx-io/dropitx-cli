import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { b64urlEncode, encryptItem, wrapItemKey } from "../src/crypto/index.js";
import {
  E2eeClientError,
  GONE_MESSAGE,
  NOT_FOUND_MESSAGE,
  TEAM_KEY_MESSAGE,
  type AccountKeyRecord,
  createEncryptedItem,
  getAccountKey,
  getShareContent,
  getShareMeta,
  putAccountKey,
  toEncryptedItemResult,
  toShareContent,
  toShareMeta,
  updateEncryptedItem,
} from "../src/e2ee-client.js";
import { getDocument, type V1ClientError } from "../src/v1-client.js";
import { closedPortUrl, parseForm, type RecordedRequest, startStub, type Stub, type StubReply, useIsolatedHome } from "./helpers.js";

useIsolatedHome();

let stub: Stub;
let reply: (req: RecordedRequest) => StubReply;

const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const b64 = (n: number) => b64urlEncode(bytes(n));

const RECORD: AccountKeyRecord = {
  v: 1,
  kdf: { id: "PBKDF2-SHA256", iterations: 600000 },
  salt: b64(16),
  mk_wrapped_pass: b64(60),
  mk_wrapped_recovery: b64(60),
  updated_at: "2026-12-17T00:00:00Z",
};

const route = (...parts: string[]) => parts.join(" › ");

beforeEach(async () => {
  reply = () => ({ status: 500, json: { detail: "unset" } });
  stub = await startStub((req) => reply(req));
  process.env.DROPITX_API_URL = stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
});
afterEach(() => stub.close());

const last = () => stub.requests[stub.requests.length - 1];
const lastJson = () => JSON.parse(last().body.toString("utf8"));
const rejection = (run: PromiseLike<unknown>) =>
  Promise.resolve(run).then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as E2eeClientError,
  );

/** A sealed item and its owner wrap, as the CLI would send them. */
async function sealedItem(text = "hello encrypted world") {
  const sealed = await encryptItem(new TextEncoder().encode(text), { v: 1, name: "note.md", mime: "text/markdown", kind: "text" });
  const dekWrapped = await wrapItemKey(sealed.container, sealed.dataKey, bytes(32));
  return { ...sealed, dekWrapped };
}

async function fileBytes(req: RecordedRequest): Promise<{ bytes: Uint8Array; name: string; type: string }> {
  const file = (await parseForm(req)).get("file");
  if (!(file instanceof File)) throw new Error("no file part");
  return { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, type: file.type };
}

describe(route("getAccountKey", "GET /api/account/key"), () => {
  it("sends the Bearer key, no body, and returns the record", async () => {
    reply = () => ({ status: 200, json: RECORD });
    expect(await getAccountKey()).toEqual(RECORD);
    expect(last().method).toBe("GET");
    expect(last().path).toBe("/api/account/key");
    expect(last().headers.authorization).toBe("Bearer shk_test");
    expect(last().body).toHaveLength(0);
  });

  it("answers null when the account has no key yet (404 account_key_missing)", async () => {
    reply = () => ({ status: 404, json: { detail: { code: "account_key_missing" } } });
    expect(await getAccountKey()).toBeNull();
  });

  it("says a personal API key is needed for a team key (403 team_key_not_allowed)", async () => {
    reply = () => ({
      status: 403,
      json: {
        detail: {
          code: "team_key_not_allowed",
          message: "Team keys cannot use the account-key or encrypted-item endpoints; use a personal key or a session",
        },
      },
    });
    const error = await rejection(getAccountKey());
    expect(error).toBeInstanceOf(E2eeClientError);
    expect((error as E2eeClientError).status).toBe(403);
    expect((error as E2eeClientError).message).toBe(TEAM_KEY_MESSAGE);
    expect((error as E2eeClientError).message).toMatch(/personal API key/);
  });

  it("says a personal API key is needed for a key without the scope (403 insufficient_scope)", async () => {
    reply = () => ({ status: 403, json: { detail: { code: "insufficient_scope", required: "read" } } });
    const error = (await rejection(getAccountKey())) as E2eeClientError;
    expect(error.status).toBe(403);
    expect(error.message).toMatch(/personal API key/);
  });

  it("keeps the set-key hint on a 401", async () => {
    reply = () => ({ status: 401, json: { detail: "Invalid API key" } });
    const error = (await rejection(getAccountKey())) as E2eeClientError;
    expect(error.status).toBe(401);
    expect(error.message).toContain("dropitx config set-key");
  });

  it("fails before any request when no API key is configured", async () => {
    delete process.env.DROPITX_API_KEY;
    const error = (await rejection(getAccountKey())) as E2eeClientError;
    expect(error.message).toContain("No API key configured");
    expect(stub.requests).toHaveLength(0);
  });

  it("refuses a 2xx answer that is not an account key record", async () => {
    reply = () => ({ status: 200, json: { hello: "world" } });
    const error = (await rejection(getAccountKey())) as E2eeClientError;
    expect(error.message).toContain("cannot be read");
  });
});

describe(route("putAccountKey", "PUT /api/account/key"), () => {
  const SENT = { v: 1, kdf: RECORD.kdf, salt: RECORD.salt, mk_wrapped_pass: RECORD.mk_wrapped_pass, mk_wrapped_recovery: RECORD.mk_wrapped_recovery };

  it("sends the record as JSON (not updated_at) and reports created on 201", async () => {
    reply = () => ({ status: 201, json: RECORD });
    expect(await putAccountKey(RECORD)).toBe("created");
    expect(last().method).toBe("PUT");
    expect(last().path).toBe("/api/account/key");
    expect(last().headers.authorization).toBe("Bearer shk_test");
    expect(last().headers["content-type"]).toMatch(/^application\/json/);
    expect(lastJson()).toEqual(SENT);
  });

  it("adds prev_updated_at for a replace and reports replaced on 200", async () => {
    reply = () => ({ status: 200, json: { ...RECORD, updated_at: "2026-12-18T00:00:00Z" } });
    expect(await putAccountKey(RECORD, { prevUpdatedAt: RECORD.updated_at })).toBe("replaced");
    expect(lastJson()).toEqual({ ...SENT, prev_updated_at: "2026-12-17T00:00:00Z" });
  });

  it("a 409 account_key_conflict is an error that says nothing was replaced", async () => {
    reply = () => ({ status: 409, json: { detail: { code: "account_key_conflict" } } });
    const error = (await rejection(putAccountKey(RECORD))) as E2eeClientError;
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/nothing was replaced/);
  });
});

describe(route("createEncryptedItem", "POST /api/encrypted"), () => {
  it("sends exactly file, dek_wrapped_owner and the options that are set, with the Bearer key", async () => {
    const item = await sealedItem();
    reply = (req) => ({
      status: 200,
      json: {
        slug: "abc123",
        url: "https://dropitx.site/s/abc123",
        filename: "abc123.dxe",
        title: null,
        custom_slug: "my-note",
        encrypted: true,
        enc_version: 1,
        burn_after_reading: true,
        one_time_download: false,
        expires_at: "2026-12-17T01:00:00Z",
        password_protected: true,
        language: null,
      },
    });
    const result = await createEncryptedItem(item.container, item.dekWrapped, {
      expiresIn: "1h",
      burnAfterReading: true,
      password: "s3cret",
      customSlug: "my-note",
    });
    expect(last().method).toBe("POST");
    expect(last().path).toBe("/api/encrypted");
    expect(last().headers.authorization).toBe("Bearer shk_test");
    expect(last().headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    const form = await parseForm(last());
    expect([...form.keys()].sort()).toEqual(["burn_after_reading", "custom_slug", "dek_wrapped_owner", "expires_in", "file", "password"]);
    const file = await fileBytes(last());
    expect(file.name).toBe("page.dxe");
    expect(file.type).toBe("application/octet-stream");
    expect(file.bytes).toEqual(item.container);
    expect(form.get("dek_wrapped_owner")).toBe(b64urlEncode(item.dekWrapped));
    expect(form.get("expires_in")).toBe("1h");
    expect(form.get("burn_after_reading")).toBe("true");
    expect(form.get("password")).toBe("s3cret");
    expect(form.get("custom_slug")).toBe("my-note");
    expect(result).toEqual({
      slug: "abc123",
      url: "https://dropitx.site/s/abc123",
      filename: "abc123.dxe",
      encrypted: true,
      encVersion: 1,
      burnAfterReading: true,
      oneTimeDownload: false,
      expiresAt: "2026-12-17T01:00:00Z",
      passwordProtected: true,
    });
  });

  it("sends is_private only when it is set (the MCP server's publish_page needs it)", async () => {
    const item = await sealedItem();
    reply = () => ({ status: 200, json: { slug: "s", url: "https://dropitx.site/s/s", encrypted: true, enc_version: 1 } });
    await createEncryptedItem(item.container, item.dekWrapped, { isPrivate: true });
    expect((await parseForm(last())).get("is_private")).toBe("true");
    await createEncryptedItem(item.container, item.dekWrapped, { isPrivate: false });
    expect((await parseForm(last())).get("is_private")).toBe("false");
    await createEncryptedItem(item.container, item.dekWrapped);
    expect((await parseForm(last())).get("is_private")).toBeNull();
  });

  it("sends exactly the bytes of the view it is given, whoever allocated the buffer behind it", async () => {
    const item = await sealedItem("a view into a larger buffer");
    const larger = new Uint8Array(item.container.length + 40).fill(0xee);
    larger.set(item.container, 20);
    reply = () => ({ status: 200, json: { slug: "s", url: "https://dropitx.site/s/s", encrypted: true, enc_version: 1 } });
    await createEncryptedItem(larger.subarray(20, 20 + item.container.length), item.dekWrapped);
    expect((await fileBytes(last())).bytes).toEqual(item.container);
  });

  it("sends only file and dek_wrapped_owner when no option is set, and no burn flag when it is off", async () => {
    const item = await sealedItem();
    reply = () => ({ status: 200, json: { slug: "s", url: "https://dropitx.site/s/s", encrypted: true, enc_version: 1 } });
    await createEncryptedItem(item.container, item.dekWrapped, { burnAfterReading: false });
    expect([...(await parseForm(last())).keys()].sort()).toEqual(["dek_wrapped_owner", "file"]);
  });

  it("carries the API's detail and status, never the container, on a 400", async () => {
    const item = await sealedItem("top secret plaintext");
    reply = () => ({ status: 400, json: { detail: { code: "bad_container", message: "the file must be a DXE1 container" } } });
    const error = (await rejection(createEncryptedItem(item.container, item.dekWrapped))) as E2eeClientError;
    expect(error.status).toBe(400);
    expect(error.message).toContain("the file must be a DXE1 container");
    const b64urlDataKey = b64urlEncode(item.dataKey);
    for (const secret of [b64urlDataKey, b64urlEncode(item.dekWrapped), "top secret plaintext"]) {
      expect(error.message).not.toContain(secret);
    }
  });
});

describe(route("updateEncryptedItem", "PUT /api/encrypted/{slug}"), () => {
  it("sends file, dek_wrapped_owner and only the options that are set", async () => {
    const item = await sealedItem("new version");
    reply = () => ({
      status: 200,
      json: { slug: "abc123", url: "https://dropitx.site/s/abc123", filename: "abc123.dxe", title: null, custom_slug: null, encrypted: true, enc_version: 1, encryption_iv: null, encryption_salt: null, burn_after_reading: null, one_time_download: null, expires_at: "2027-01-16T00:00:00Z", password_protected: null, language: null },
    });
    const result = await updateEncryptedItem("abc123", item.container, item.dekWrapped, {
      isPrivate: true,
      expiresIn: "30d",
      maxDownloads: 3,
    });
    expect(last().method).toBe("PUT");
    expect(last().path).toBe("/api/encrypted/abc123");
    expect(last().headers.authorization).toBe("Bearer shk_test");
    const form = await parseForm(last());
    expect([...form.keys()].sort()).toEqual(["dek_wrapped_owner", "expires_in", "file", "is_private", "max_downloads"]);
    expect((await fileBytes(last())).bytes).toEqual(item.container);
    expect(form.get("dek_wrapped_owner")).toBe(b64urlEncode(item.dekWrapped));
    expect(Object.fromEntries([...form.entries()].filter(([k]) => k !== "file" && k !== "dek_wrapped_owner"))).toEqual({
      expires_in: "30d",
      is_private: "true",
      max_downloads: "3",
    });
    // The update route does not say burn, one-time or password: null, not false.
    expect(result).toMatchObject({ slug: "abc123", encrypted: true, encVersion: 1, expiresAt: "2027-01-16T00:00:00Z", burnAfterReading: null, passwordProtected: null });
  });

  it("sends only file and dek_wrapped_owner when nothing is set", async () => {
    const item = await sealedItem();
    reply = () => ({ status: 200, json: { slug: "s", url: "https://dropitx.site/s/s", encrypted: true, enc_version: 1 } });
    await updateEncryptedItem("s", item.container, item.dekWrapped);
    expect([...(await parseForm(last())).keys()].sort()).toEqual(["dek_wrapped_owner", "file"]);
  });

  it("encodes the slug as one path segment", async () => {
    const item = await sealedItem();
    reply = () => ({ status: 200, json: { slug: "s", url: "u", encrypted: true, enc_version: 1 } });
    await updateEncryptedItem("a/b c", item.container, item.dekWrapped);
    expect(last().path).toBe("/api/encrypted/a%2Fb%20c");
  });

  it("a 409 keeps the API's message (a multi-file share cannot be encrypted)", async () => {
    const item = await sealedItem();
    reply = () => ({ status: 409, json: { detail: { code: "multipart_share_unsupported", message: "A share with multiple files cannot be encrypted in Stage 1" } } });
    const error = (await rejection(updateEncryptedItem("s", item.container, item.dekWrapped))) as E2eeClientError;
    expect(error.status).toBe(409);
    expect(error.message).toContain("A share with multiple files cannot be encrypted in Stage 1");
  });
});

describe(route("getShareMeta / getShareContent", "the public share routes"), () => {
  it("reads the metadata without any Authorization header, key configured or not", async () => {
    reply = () => ({
      status: 200,
      json: {
        id: "id-1",
        slug: "abc123",
        filename: "abc123.dxe",
        title: null,
        mime_type: "application/octet-stream",
        language: null,
        file_size: 123,
        view_count: 0,
        created_at: "2026-12-17T00:00:00Z",
        expires_at: "2027-01-16T00:00:00Z",
        is_private: false,
        has_password: false,
        burn_after_reading: true,
        burned: false,
        one_time_download: false,
        encrypted: true,
        enc_version: 1,
        dek_wrapped_owner: "w".repeat(80),
        is_owner: false,
        has_owner: true,
        group_id: null,
        group_files: [],
      },
    });
    expect(await getShareMeta("abc123")).toEqual({
      slug: "abc123",
      filename: "abc123.dxe",
      title: null,
      mime_type: "application/octet-stream",
      file_size: 123,
      created_at: "2026-12-17T00:00:00Z",
      expires_at: "2027-01-16T00:00:00Z",
      is_private: false,
      has_password: false,
      burn_after_reading: true,
      burned: false,
      one_time_download: false,
      encrypted: true,
      enc_version: 1,
      dek_wrapped_owner: "w".repeat(80),
      is_owner: false,
    });
    expect(last().method).toBe("GET");
    expect(last().path).toBe("/api/shares/abc123");
    expect(last().headers.authorization).toBeUndefined();
    expect(last().body).toHaveLength(0);
  });

  it("reads the content without any Authorization header", async () => {
    const body = {
      slug: "abc123",
      filename: "abc123.dxe",
      title: null,
      content: "RFhFMQAABAAA",
      encoding: "base64",
      encrypted: true,
      encryption_iv: null,
      encryption_salt: null,
      enc_version: 1,
      dek_wrapped_owner: "w".repeat(80),
      burn_after_reading: false,
      burned: false,
      is_private: false,
      password_protected: false,
      language: null,
    };
    reply = () => ({ status: 200, json: body });
    // The legacy encryption fields and the language are not kept: only what a reader needs.
    const { encryption_iv: _iv, encryption_salt: _salt, language: _lang, ...read } = body;
    expect(await getShareContent("abc123")).toEqual(read);
    expect(last().method).toBe("GET");
    expect(last().path).toBe("/api/shares/abc123/content");
    expect(last().headers.authorization).toBeUndefined();
  });

  it("a 404 on either route is the not-found-or-private message", async () => {
    reply = () => ({ status: 404, json: { detail: "Share not found" } });
    expect(((await rejection(getShareMeta("nope"))) as E2eeClientError).message).toBe(NOT_FOUND_MESSAGE);
    expect(((await rejection(getShareContent("nope"))) as E2eeClientError).message).toBe(NOT_FOUND_MESSAGE);
  });

  it("a 410 (burned, one-time used, expired) is the gone message", async () => {
    reply = () => ({ status: 410, json: { detail: "Share has been burned" } });
    const error = (await rejection(getShareContent("abc123"))) as E2eeClientError;
    expect(error.status).toBe(410);
    expect(error.message).toBe(GONE_MESSAGE);
  });

  it("a rate limit keeps its status and detail", async () => {
    reply = () => ({ status: 429, json: { detail: "Too many requests" } });
    const error = (await rejection(getShareContent("abc123"))) as E2eeClientError;
    expect(error.status).toBe(429);
    expect(error.message).toBe("API error (429): Too many requests");
  });

  it("an unreachable API is a network error with status 0", async () => {
    process.env.DROPITX_API_URL = await closedPortUrl();
    const error = (await rejection(getShareMeta("abc123"))) as E2eeClientError;
    expect(error.status).toBe(0);
    expect(error.message).toMatch(/^Network error: /);
  });
});

describe("the share flags", () => {
  const flags = ["burn_after_reading", "one_time_download"] as const;

  it("burn_after_reading and one_time_download read as set unless the server says no with false, 0 or null, or says nothing", () => {
    for (const flag of flags) {
      for (const no of [false, 0, null, undefined]) {
        expect(toShareMeta({ [flag]: no })[flag], `${flag}: ${String(no)}`).toBe(false);
      }
      for (const yes of [true, 1, "true", "false", "", "0", {}, -1]) {
        expect(toShareMeta({ [flag]: yes })[flag], `${flag}: ${JSON.stringify(yes)}`).toBe(true);
      }
    }
    // The content answer carries one of the two.
    for (const no of [false, 0, null, undefined]) expect(toShareContent({ burn_after_reading: no }).burn_after_reading, String(no)).toBe(false);
    for (const yes of [1, "true", "false"]) expect(toShareContent({ burn_after_reading: yes }).burn_after_reading, JSON.stringify(yes)).toBe(true);
  });
});

describe("toEncryptedItemResult", () => {
  it("maps the server's snake_case answer and tolerates missing fields", () => {
    expect(toEncryptedItemResult({})).toEqual({
      slug: "",
      url: "",
      filename: null,
      encrypted: false,
      encVersion: null,
      burnAfterReading: null,
      oneTimeDownload: null,
      expiresAt: null,
      passwordProtected: null,
    });
  });
});

describe("the size and the shape of an answer", () => {
  const TOO_LARGE = "and was not read.";
  const NOT_JSON = "The server sent an answer that is not a JSON object.";

  /** A stand-in server that listens on a loopback port. */
  interface Serving {
    url: string;
    close: () => Promise<void>;
  }

  /** Serves on a loopback port. After a refused answer the client opens a fresh connection at once; one that arrives while closing is dropped. */
  async function listen(server: Server): Promise<Serving> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    let closing = false;
    server.on("connection", (socket) => void (closing && socket.destroy()));
    return {
      url: `http://127.0.0.1:${port}`,
      close: () =>
        new Promise<void>((resolve) => {
          closing = true;
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    };
  };

  /** Answers `path` with `status` and that Content-Length, and then holds its body back. */
  async function headersOnly(path: string, status: number, contentLength: number): Promise<Serving> {
    return listen(
      createServer((req, res) => {
        if (req.url !== path) return res.writeHead(404).end();
        res.writeHead(status, { "content-length": String(contentLength) });
        res.flushHeaders();
      }),
    );
  }

  /** Answers `path` with `status` and exactly that body. */
  async function fixedAnswer(path: string, status: number, body: Buffer): Promise<Serving> {
    return listen(
      createServer((req, res) => {
        if (req.url !== path) return res.writeHead(404).end();
        res.writeHead(status, { "content-length": String(body.length), "content-type": "application/json" }).end(body);
      }),
    );
  }

  /** Answers `path` in `chunks` pieces of `size` bytes, one every `delayMs`, with no Content-Length; counts the pieces it wrote. */
  async function dripping(path: string, chunks: number, size = 64 * 1024, delayMs = 10): Promise<Serving & { written: () => number }> {
    let written = 0;
    const server = createServer((req, res) => {
      if (req.url !== path) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => {
        if (res.destroyed || written === chunks) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(Buffer.alloc(size, 0x20));
        written += 1;
      }, delayMs);
    });
    return { ...(await listen(server)), written: () => written };
  }

  /** The call is refused, on the answer's headers, by an answer that declares one byte over the route's limit. */
  async function refusedOnHeaders(path: string, limitBytes: number, limit: string, call: () => Promise<unknown>): Promise<void> {
    const server = await headersOnly(path, 200, limitBytes + 1);
    process.env.DROPITX_API_URL = server.url;
    try {
      const error = (await rejection(call())) as E2eeClientError;
      expect(error.status).toBe(200);
      expect(error.message).toBe(`The server's answer is larger than ${limit} ${TOO_LARGE}`);
    } finally {
      await server.close();
    }
  }

  it("each route refuses an answer that declares more than its limit, on the headers, before its body arrives", async () => {
    const item = await sealedItem();
    await refusedOnHeaders("/api/account/key", 64 * 1024, "64 KiB", () => getAccountKey());
    await refusedOnHeaders("/api/shares/x", 1024 * 1024, "1 MiB", () => getShareMeta("x"));
    await refusedOnHeaders("/api/encrypted", 1024 * 1024, "1 MiB", () => createEncryptedItem(item.container, item.dekWrapped));
    await refusedOnHeaders("/api/encrypted/x", 1024 * 1024, "1 MiB", () => updateEncryptedItem("x", item.container, item.dekWrapped));
    await refusedOnHeaders("/api/shares/x/content", 80 * 1024 * 1024, "80 MiB", () => getShareContent("x"));
  });

  it("an answer exactly at the limit is read: the record, then padding to the last byte", async () => {
    const body = Buffer.from(JSON.stringify(RECORD).padEnd(64 * 1024, " "));
    const atLimit = await fixedAnswer("/api/account/key", 200, body);
    process.env.DROPITX_API_URL = atLimit.url;
    try {
      expect(await getAccountKey()).toEqual(RECORD);
    } finally {
      await atLimit.close();
    }
    const over = await fixedAnswer("/api/account/key", 200, Buffer.concat([body, Buffer.from(" ")]));
    process.env.DROPITX_API_URL = over.url;
    try {
      const error = (await rejection(getAccountKey())) as E2eeClientError;
      expect(error.message).toBe(`The server's answer is larger than 64 KiB ${TOO_LARGE}`);
    } finally {
      await over.close();
    }
  });

  it("a chunked answer is cut off as it grows past the limit: the server is stopped after the piece that crosses it", async () => {
    const key = await dripping("/api/account/key", 40); // 2.5 MiB in all, 64 KiB at a time
    process.env.DROPITX_API_URL = key.url;
    try {
      const error = (await rejection(getAccountKey())) as E2eeClientError;
      expect(error.message).toBe(`The server's answer is larger than 64 KiB ${TOO_LARGE}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(key.written(), "pieces written before the server saw the connection close").toBeLessThan(6);
    } finally {
      await key.close();
    }

    const meta = await dripping("/api/shares/x", 40);
    process.env.DROPITX_API_URL = meta.url;
    try {
      const error = (await rejection(getShareMeta("x"))) as E2eeClientError;
      expect(error.message).toBe(`The server's answer is larger than 1 MiB ${TOO_LARGE}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(meta.written()).toBeLessThan(22); // 17 pieces make 1 MiB
    } finally {
      await meta.close();
    }
  });

  it.each(["v1 is not JSON", "", "[]", '"a string"', "null", "42"])("a 2xx answer that is not a JSON object (%j) is refused by a sentence that quotes none of it", async (text) => {
    const item = await sealedItem();
    reply = () => ({ status: 200, text });
    // The key route keeps its own sentence, which it already had for a body that is not a record.
    const calls: [() => Promise<unknown>, string][] = [
      [() => getAccountKey(), "The server sent an account key record that cannot be read."],
      [() => getShareMeta("abc123"), NOT_JSON],
      [() => getShareContent("abc123"), NOT_JSON],
      [() => createEncryptedItem(item.container, item.dekWrapped), NOT_JSON],
      [() => updateEncryptedItem("abc123", item.container, item.dekWrapped), NOT_JSON],
    ];
    for (const [call, message] of calls) {
      const error = (await rejection(call())) as E2eeClientError;
      expect(error.message, text).toBe(message);
    }
  });

  it("an error body over 64 KiB is not read either: the error says so and shows none of it", async () => {
    reply = () => ({ status: 500, text: "x".repeat(200 * 1024) });
    const error = (await rejection(getAccountKey())) as E2eeClientError;
    expect(error.status).toBe(500);
    expect(error.message).toBe(`API error (500): The server's answer is larger than 64 KiB ${TOO_LARGE}`);
  });

  it("the v1 client still reads an error body whole: the limits are the encrypted routes'", async () => {
    const detail = "y".repeat(200 * 1024);
    reply = () => ({ status: 500, json: { detail } });
    const error = (await rejection(getDocument("abc123"))) as V1ClientError;
    expect(error.message).toBe(`API error (500): ${detail}`);
  });
});
