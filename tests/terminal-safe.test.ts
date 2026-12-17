// A hostile or compromised API can put terminal control sequences into what it answers: an
// error's detail, an upload's address, a key record's dates. They are removed where the
// answer is read (errorDetail in src/http.ts and the result mappers), so none of them can
// steer the terminal. A page's own content is not the API's text: get writes it as it is.
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unlockAccountKey } from "../src/account-key.js";
import { b64urlEncode } from "../src/crypto/index.js";
import { type AccountKeyRecord, getAccountKey, toEncryptedItemResult } from "../src/e2ee-client.js";
import { errorDetail } from "../src/http.js";
import { run } from "../src/program.js";
import { terminalSafe } from "../src/terminal.js";
import { toUploadResult } from "../src/uploader.js";
import { getDocument } from "../src/v1-client.js";
import { PASSPHRASE, startFakeApi, type FakeApi } from "./fake-api.js";
import { type RecordedRequest, fakeIO, startStub, type Stub, type StubReply, useIsolatedHome } from "./helpers.js";
import { web } from "./interop/web.js";

const env = useIsolatedHome();
let api: FakeApi;

/** Text with a terminal sequence in its middle: red, clear the screen, set the window title. */
const HOSTILE = "A\u001b[31mB\u001b[2J\u001b]0;PWNED-TITLE\u0007C";
const CLEAN = "A[31mB[2J]0;PWNED-TITLEC";
/** Every character a line may not carry: C0 without the tab, DEL, C1. */
const CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F]/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_FRONTEND_URL = "https://dropitx.site";
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
});
afterEach(async () => {
  await api.close();
});

const errorLines = (io: Awaited<ReturnType<typeof fakeIO>>) => io.stderr().split("\n").filter((l) => l.startsWith("Error: "));
/** How many control characters (C0 without the tab, DEL, C1) a string holds: none of them shows in a diff, so they are counted. */
const controlCharacters = (text: string) => Array.from(text).filter((ch) => CONTROL.test(ch)).length;

describe("terminalSafe", () => {
  it("removes C0 controls except the tab, DEL and C1, and nothing else", () => {
    const controls =
      Array.from({ length: 0x20 }, (_, c) => String.fromCharCode(c)).join("") +
      "\u007f" +
      Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(0x80 + i)).join("");
    expect(terminalSafe(controls)).toBe("\t");
    const kept = "tab\there é 中文 😀 e\u0301 \u202e \u0009";
    expect(terminalSafe(kept)).toBe(kept);
    expect(terminalSafe("")).toBe("");
  });
});

describe("what the clients read", () => {
  let stub: Stub;
  let reply: (req: RecordedRequest) => StubReply;
  beforeEach(async () => {
    reply = () => ({ status: 500, json: { detail: HOSTILE } });
    stub = await startStub((req) => reply(req));
    process.env.DROPITX_API_URL = stub.url;
  });
  afterEach(() => stub.close());

  it("errorDetail returns the detail, or the raw body, without the sequence; a body of nothing else is unknown", async () => {
    expect(await errorDetail(new Response(JSON.stringify({ detail: HOSTILE })))).toBe(CLEAN);
    expect(await errorDetail(new Response(HOSTILE))).toBe(CLEAN);
    expect(await errorDetail(new Response("\u0007\u001b\u0000\u009b"))).toBe("Unknown error");
  });

  it("errorDetail cleans an object detail too: DEL and the C1 controls inside it do not pass; C0 stays the text JSON.stringify makes, and a normal one reads as before", async () => {
    // FastAPI's 422: a list of {loc, msg, type}. JSON.stringify writes C0 controls as text, but DEL and C1 as they are.
    const fastapi = [{ loc: ["body", "x"], msg: "bad input \u009b2J\u0085\u009b31mC1-red\u009b0m", type: "value_error" }];
    const cleaned = await errorDetail(new Response(JSON.stringify({ detail: fastapi })));
    expect(controlCharacters(cleaned)).toBe(0);
    expect(cleaned).toBe('[{"loc":["body","x"],"msg":"bad input 2J31mC1-red0m","type":"value_error"}]');
    expect(await errorDetail(new Response(JSON.stringify({ detail: { code: "bad_container", msg: "broken\u0085 \u007fend" } })))).toBe(
      '{"code":"bad_container","msg":"broken end"}',
    );
    // A C0 control is already text inside an object detail: the backslash spelling, six characters, no control byte.
    const c0 = await errorDetail(new Response(JSON.stringify({ detail: { code: "x", msg: "a\u001b]0;title\u0007b" } })));
    expect(controlCharacters(c0)).toBe(0);
    expect(c0).toBe('{"code":"x","msg":"a\\u001b]0;title\\u0007b"}');
    const normal = [{ loc: ["body", "x"], msg: "bad input", type: "value_error" }];
    expect(await errorDetail(new Response(JSON.stringify({ detail: normal })))).toBe('[{"loc":["body","x"],"msg":"bad input","type":"value_error"}]');
  });

  it("the account key record keeps its key derivation as it was sent, and shows a clean date", async () => {
    reply = () => ({
      status: 200,
      json: {
        v: 1,
        kdf: { id: `PBKDF2-SHA256${HOSTILE}`, iterations: 600000 },
        salt: "A".repeat(22),
        mk_wrapped_pass: "B".repeat(80),
        mk_wrapped_recovery: "C".repeat(80),
        updated_at: `2026-12-17${HOSTILE}`,
      },
    });
    const record = await getAccountKey();
    expect(record?.kdf.id).toBe(`PBKDF2-SHA256${HOSTILE}`);
    expect(record?.updated_at).toBe(`2026-12-17${CLEAN}`);
  });

  it("the result of an encrypted item has no sequence in any field", () => {
    const result = toEncryptedItemResult({
      slug: `s${HOSTILE}`,
      url: `https://dropitx.site/s/${HOSTILE}`,
      filename: `f${HOSTILE}.dxe`,
      expires_at: `2027-01-16${HOSTILE}`,
      encrypted: true,
      enc_version: 1,
    });
    expect(result).toMatchObject({ slug: `s${CLEAN}`, url: `https://dropitx.site/s/${CLEAN}`, filename: `f${CLEAN}.dxe`, expiresAt: `2027-01-16${CLEAN}` });
  });

  it("the result of a plain upload has no sequence in any field", () => {
    const result = toUploadResult({
      slug: `s${HOSTILE}`,
      url: `https://dropitx.site/s/${HOSTILE}`,
      filename: `f${HOSTILE}.txt`,
      deleteToken: `d${HOSTILE}`,
      expires_at: `2027-01-16${HOSTILE}`,
    });
    expect(result).toMatchObject({
      slug: `s${CLEAN}`,
      url: `https://dropitx.site/s/${CLEAN}`,
      filename: `f${CLEAN}.txt`,
      deleteToken: `d${CLEAN}`,
      expiresAt: `2027-01-16${CLEAN}`,
    });
  });

  it("a key derivation this CLI does not support is named without the sequence", async () => {
    const record: AccountKeyRecord = {
      v: 1,
      kdf: { id: `SCR${HOSTILE}IPT`, iterations: 600000 },
      salt: "A".repeat(22),
      mk_wrapped_pass: "B".repeat(80),
      mk_wrapped_recovery: "C".repeat(80),
      updated_at: null,
    };
    await expect(unlockAccountKey(record, PASSPHRASE)).rejects.toThrow(`The account key uses a key derivation (SCR${CLEAN}IPT) this CLI does not support.`);
  });

  it("the v1 client's error text has no sequence", async () => {
    reply = () => ({ status: 404, json: { detail: HOSTILE } });
    await expect(getDocument("abc")).rejects.toThrow(`Not found: ${CLEAN}`);
  });
});

describe("what the CLI prints", () => {
  const path = () => join(env.home(), "a.txt");

  beforeEach(() => {
    writeFileSync(path(), "a file\n");
  });

  it("key status and key init show the key record's dates and derivation without the sequence", async () => {
    const record = api.state.account!.record;
    api.setOverride((req) =>
      req.path === "/api/account/key"
        ? { status: 200, json: { ...record, updated_at: `2026-12-17${HOSTILE}`, kdf: { ...record.kdf, id: `PBKDF2-SHA256${HOSTILE}` } } }
        : undefined,
    );
    const status = await fakeIO();
    expect(await run(["key", "status"], status)).toBe(0);
    expect(CONTROL.test(status.stdout().replaceAll("\n", ""))).toBe(false);
    expect(status.stdout()).toContain(`PBKDF2-SHA256${CLEAN} (600,000 iterations)`);
    expect(status.stdout()).toContain(`2026-12-17${CLEAN}`);

    const init = await fakeIO({ hidden: ["never asked"] });
    expect(await run(["key", "init"], init)).toBe(1);
    expect(CONTROL.test(init.stderr().replaceAll("\n", ""))).toBe(false);
    expect(init.stderr()).toBe(`Error: An account key is already set up (updated 2026-12-17${CLEAN}). Nothing was changed.\n`);
  });

  it("an encrypted upload shows the address, the slug and the expiry without the sequence", async () => {
    api.setOverride((req) =>
      req.path === "/api/encrypted"
        ? {
            status: 200,
            json: {
              slug: `enc${HOSTILE}1`,
              url: `https://dropitx.site/s/${HOSTILE}enc1`,
              filename: "x.dxe",
              encrypted: true,
              enc_version: 1,
              expires_at: `2027-01-16${HOSTILE}`,
              burn_after_reading: false,
              one_time_download: false,
              password_protected: false,
            },
          }
        : undefined,
    );
    const io = await fakeIO();
    expect(await run(["upload", path(), "--encrypt"], io)).toBe(0);
    expect(CONTROL.test(io.stdout().replaceAll("\n", ""))).toBe(false);
    const url = io.stdout().split("\n").find((line) => line.startsWith("URL: "))!;
    expect(url.startsWith(`URL: https://dropitx.site/s/${CLEAN}enc1#key=`)).toBe(true);
    expect(url.slice(url.indexOf("#key=") + 5)).toMatch(KEY);
    expect(io.stdout()).toContain(`Page without key: https://dropitx.site/s/${CLEAN}enc1`);
    expect(io.stdout()).toContain(`Slug: enc${CLEAN}1`);
    expect(io.stdout()).toContain(`Expires: 2027-01-16${CLEAN}`);
  });

  it("a plain upload shows its result without the sequence", async () => {
    api.setOverride((req) =>
      req.path === "/api/cli/upload"
        ? {
            status: 200,
            json: {
              slug: `p${HOSTILE}1`,
              url: `https://dropitx.site/s/p${HOSTILE}1`,
              filename: `a${HOSTILE}.txt`,
              deleteToken: `d${HOSTILE}`,
              expires_at: `2027-01-16${HOSTILE}`,
              burn_after_reading: false,
              password_protected: false,
            },
          }
        : undefined,
    );
    const io = await fakeIO();
    expect(await run(["upload", path()], io)).toBe(0);
    expect(CONTROL.test(io.stdout().replaceAll("\n", ""))).toBe(false);
    expect(io.stdout()).toContain(`URL: https://dropitx.site/s/p${CLEAN}1`);
    expect(io.stdout()).toContain(`Filename: a${CLEAN}.txt`);
    expect(io.stdout()).toContain(`Expires: 2027-01-16${CLEAN}`);
    expect(io.stdout()).toContain(`Delete Token: d${CLEAN}`);
  });

  it("every client's error text comes without the sequence", async () => {
    api.setOverride(() => ({ status: 500, json: { detail: HOSTILE } }));
    const encrypted = await fakeIO();
    expect(await run(["upload", path(), "--encrypt"], encrypted)).toBe(1);
    expect(errorLines(encrypted)).toEqual([`Error: API error (500): ${CLEAN}`]);
    const comment = await fakeIO();
    expect(await run(["comments", "list", "abc"], comment)).toBe(1);
    expect(errorLines(comment)).toEqual([`Error: API error (500): ${CLEAN}`]);
    const plain = await fakeIO();
    expect(await run(["upload", path()], plain)).toBe(1);
    expect(CONTROL.test(plain.stderr().replaceAll("\n", ""))).toBe(false);
    expect(plain.stderr()).toBe(`Uploading ${path()}...\nError uploading ${path()}: HTTP 500 Internal Server Error for ${api.stub.url}/api/cli/upload: ${CLEAN}\n`);

    api.setOverride(() => ({ status: 400, json: { detail: { code: "bad_container", message: HOSTILE } } }));
    const object = await fakeIO();
    expect(await run(["upload", path(), "--encrypt"], object)).toBe(1);
    expect(errorLines(object)).toEqual([`Error: API error (400): ${CLEAN}`]);
  });

  it("an error whose detail is an object comes without control characters, on a v1 route and on an encrypted route; a normal one prints as before", async () => {
    const fastapi = [{ loc: ["body", "x"], msg: "bad input \u009b2J\u0085\u009b31mC1-red\u009b0m", type: "value_error" }];
    api.setOverride((req) => (req.path === "/api/shares/abc/comments" ? { status: 422, json: { detail: fastapi } } : undefined));
    const listed = await fakeIO();
    expect(await run(["comments", "list", "abc"], listed)).toBe(1);
    expect(controlCharacters(errorLines(listed).join("\n"))).toBe(0);
    expect(errorLines(listed)).toEqual([`Error: API error (422): [{"loc":["body","x"],"msg":"bad input 2J31mC1-red0m","type":"value_error"}]`]);

    // The passphrase in the environment is read once, so each upload sets it again.
    api.setOverride((req) => (req.path === "/api/encrypted" ? { status: 500, json: { detail: { code: "server_error", msg: "broken\u0085\u009b[31m" } } } : undefined));
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const uploaded = await fakeIO();
    expect(await run(["upload", path(), "--encrypt"], uploaded)).toBe(1);
    expect(controlCharacters(errorLines(uploaded).join("\n"))).toBe(0);
    expect(errorLines(uploaded)).toEqual([`Error: API error (500): {"code":"server_error","msg":"broken[31m"}`]);

    api.setOverride((req) => (req.path === "/api/encrypted" ? { status: 500, json: { detail: { code: "server_error", msg: "broken" } } } : undefined));
    process.env.DROPITX_PASSPHRASE = PASSPHRASE;
    const normal = await fakeIO();
    expect(await run(["upload", path(), "--encrypt"], normal)).toBe(1);
    expect(errorLines(normal)).toEqual([`Error: API error (500): {"code":"server_error","msg":"broken"}`]);
  });

  it("the reason phrase of a failed plain upload is shown without the sequence", async () => {
    const statusLine = Buffer.from(`HTTP/1.1 400 Bad${HOSTILE}\r\nContent-Length: ${Buffer.byteLength(HOSTILE)}\r\nConnection: close\r\n\r\n${HOSTILE}`, "utf8");
    const server = createServer((socket) => socket.once("data", () => socket.end(statusLine)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    process.env.DROPITX_API_URL = `http://127.0.0.1:${port}`;
    try {
      const io = await fakeIO();
      expect(await run(["upload", path()], io)).toBe(1);
      expect(CONTROL.test(io.stderr().replaceAll("\n", ""))).toBe(false);
      expect(io.stderr()).toBe(`Uploading ${path()}...\nError uploading ${path()}: HTTP 400 Bad${CLEAN} for http://127.0.0.1:${port}/api/cli/upload: ${CLEAN}\n`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a page's own content is written as it is, sequence and all", async () => {
    const content = `before\u001b[31mred\u001b[0m\u001b]52;c;clip\u0007\u0000after\n`;
    const sealed = await web.encryptItem(new TextEncoder().encode(content), { v: 1, name: "raw.md", mime: "text/markdown", kind: "text" });
    api.addItem("raw-one", sealed.container);
    const io = await fakeIO();
    expect(await run(["get", `raw-one#key=${b64urlEncode(sealed.dataKey)}`], io)).toBe(0);
    expect(io.stdoutBytes().equals(Buffer.from(content))).toBe(true);
  });
});
