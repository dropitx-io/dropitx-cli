import { terminalSafe } from "./terminal.js";

/** fetch with a timeout; transport failures become "Network error: ..." errors. */
export async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new NetworkError(describeFetchFailure(err));
  }
}

export class NetworkError extends Error {
  constructor(reason: string) {
    super(`Network error: ${reason}`);
    this.name = "NetworkError";
  }
}

function describeFetchFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    // Aggregate errors (e.g. IPv4 + IPv6 refused) carry no top-level message.
    return cause.message || (typeof code === "string" ? code : err.message);
  }
  return err.message;
}

const sizeName = (bytes: number): string => (bytes % 1048576 === 0 ? `${bytes / 1048576} MiB` : `${bytes / 1024} KiB`);

/** An answer larger than its reader accepts. Its stream was cancelled, so none of it was held whole. */
export class AnswerTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The server's answer is larger than ${sizeName(maxBytes)} and was not read.`);
    this.name = "AnswerTooLargeError";
  }
}

/**
 * The body as text, read up to `maxBytes`. A larger answer is refused as it arrives, by
 * its Content-Length or by the running count of a chunked body, and its stream is
 * cancelled: it is never held whole, and nothing of it is parsed.
 */
export async function readCapped(resp: Response, maxBytes: number): Promise<string> {
  if (Number(resp.headers.get("content-length")) > maxBytes) {
    await resp.body?.cancel();
    throw new AnswerTooLargeError(maxBytes);
  }
  const reader = resp.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      if (read > maxBytes) {
        await reader.cancel();
        throw new AnswerTooLargeError(maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/**
 * The API's error text, without control characters: FastAPI's `detail` when present, else
 * the raw body. With `maxBytes`, an error body over it is not read, and the text says so.
 */
export async function errorDetail(resp: Response, maxBytes = Number.POSITIVE_INFINITY): Promise<string> {
  const text = await readCapped(resp, maxBytes).catch((error: unknown) => (error instanceof AnswerTooLargeError ? error.message : ""));
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body) && "detail" in body) {
      const detail = (body as { detail: unknown }).detail;
      // An object detail is shown as JSON. JSON.stringify writes C0 controls as text, but DEL and C1 as they are.
      return typeof detail === "string" ? terminalSafe(detail) : terminalSafe(JSON.stringify(detail));
    }
  } catch {
    // not JSON — fall through to the raw text
  }
  return terminalSafe(text) || "Unknown error";
}
