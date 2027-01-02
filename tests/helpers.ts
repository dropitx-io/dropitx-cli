import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import type { CliIO } from "../src/program.js";

/** A terminal for the hidden prompt: it records its mode changes, and what is typed reaches the prompt as typed text would. */
export class Terminal extends EventEmitter {
  modes: boolean[] = [];
  written = "";
  setRawMode(mode: boolean): this {
    this.modes.push(mode);
    return this;
  }
  setEncoding(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  type(text: string): void {
    this.emit("data", text);
  }
  write(text: string): boolean {
    this.written += text;
    return true;
  }
}

const ENV_KEYS = ["HOME", "DROPITX_API_KEY", "DROPITX_API_URL", "DROPITX_FRONTEND_URL", "DROPITX_PASSPHRASE"] as const;

/** Points HOME at a fresh temp dir and clears DROPITX_* env vars for every test. */
export function useIsolatedHome(): { home: () => string } {
  let home = "";
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    home = realpathSync(mkdtempSync(join(tmpdir(), "dropitx-home-")));
    process.env.HOME = home;
    delete process.env.DROPITX_API_KEY;
    delete process.env.DROPITX_API_URL;
    delete process.env.DROPITX_FRONTEND_URL;
    delete process.env.DROPITX_PASSPHRASE;
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { home: () => home };
}

export interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface StubReply {
  status: number;
  json?: unknown;
  text?: string;
  /** Extra response headers (for example Retry-After). */
  headers?: Record<string, string>;
  /** Cut the connection without answering, as a server that goes away does. */
  drop?: boolean;
}

export interface Stub {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** A reply, or a promise of one (a handler that must read the body first). */
export type StubReplyFn = (req: RecordedRequest) => StubReply | Promise<StubReply>;

/** A real local HTTP server standing in for the DropItX API. */
export async function startStub(reply: StubReplyFn): Promise<Stub> {
  const { createServer } = await import("node:http");
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const u = new URL(req.url ?? "/", "http://stub");
      const rec: RecordedRequest = {
        method: req.method ?? "",
        path: u.pathname,
        search: u.search,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(rec);
      const r = await reply(rec);
      if (r.drop) {
        res.destroy();
        return;
      }
      if (r.json !== undefined) {
        res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
        res.end(JSON.stringify(r.json));
      } else {
        res.writeHead(r.status, { "content-type": "text/plain", ...r.headers });
        res.end(r.text ?? "");
      }
    });
  });
  // Idle connections stay open longer than any test's timeout (180 s at most), so a slow test that
  // stops this event loop for seconds finds its connection still there. Node closes one after 5 s,
  // and on Node 20 the next timed request then goes out on it and is reset (NEX-148).
  server.keepAliveTimeout = 300_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Parses a recorded multipart or urlencoded body the way a server would. */
export async function parseForm(req: RecordedRequest): Promise<FormData> {
  const headers = new Headers();
  headers.set("content-type", String(req.headers["content-type"]));
  return new Response(new Uint8Array(req.body), { headers }).formData();
}

/** A complete DocumentResponse as the v1 API returns it. */
export const SAMPLE_DOC = {
  id: "doc-1",
  slug: "abc123",
  filename: "page.html",
  title: "My Page",
  content: "<h1>Hello</h1>",
  is_private: false,
  view_count: 42,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  expires_at: null,
};

export interface FakeIO extends CliIO {
  stdout: () => string;
  /** stdout as the bytes written, string writes and raw writes alike. */
  stdoutBytes: () => Buffer;
  stderr: () => string;
  hiddenQuestions: string[];
}

/** In-memory terminal: `stdin` undefined means an interactive TTY with nothing piped. */
export async function fakeIO(opts: { stdin?: string; hidden?: string[] } = {}): Promise<FakeIO> {
  const { Readable } = await import("node:stream");
  const out: Buffer[] = [];
  let err = "";
  const hidden = [...(opts.hidden ?? [])];
  const hiddenQuestions: string[] = [];
  return {
    stdin: Readable.from(opts.stdin === undefined ? [] : [opts.stdin]),
    stdinIsTTY: opts.stdin === undefined,
    out: (s) => void out.push(Buffer.from(s, "utf8")),
    err: (s) => (err += s),
    color: false,
    askHidden: async (q) => {
      hiddenQuestions.push(q);
      const a = hidden.shift();
      if (a === undefined) throw new Error("unexpected prompt: " + q);
      return a;
    },
    writeBytes: (b) => void out.push(Buffer.from(b)),
    pid: process.pid,
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    stdout: () => Buffer.concat(out).toString("utf8"),
    stdoutBytes: () => Buffer.concat(out),
    stderr: () => err,
    hiddenQuestions,
  };
}

/** URL of a local port with nothing listening (connection refused). */
export async function closedPortUrl(): Promise<string> {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
