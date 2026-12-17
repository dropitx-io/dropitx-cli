/**
 * The meta of a sealed item and the names a decrypted item shows: pure rules,
 * shared by the CLI and the MCP server. They follow the web app (the editor's
 * buildItemMeta and the share page's displayName and downloadFileName), so one
 * item reads the same on both.
 */
import { type ItemMeta, validateItemMeta } from "./crypto/index.js";

/** The name an untitled page keeps inside its container. */
export const UNTITLED_NAME = "Untitled document";
/** Shown in place of an empty or unusable `meta.name`. */
export const FALLBACK_NAME = "Encrypted page";

const NAME_MAX_CODE_POINTS = 1024;

// Below U+0020, U+007F, and the bidi overrides: never inside a name.
const DROPPED_POINT = /[\u0000-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

function isLoneSurrogate(point: string): boolean {
  if (point.length !== 1) return false;
  const code = point.charCodeAt(0);
  return code >= 0xd800 && code <= 0xdfff;
}

/**
 * The container meta for a page: control characters, U+007F, the bidi overrides and lone
 * surrogates are dropped from the name (a lone surrogate cannot be encoded as UTF-8 and
 * would corrupt the meta frame), the rest is trimmed and cut to 1,024 code points;
 * `UNTITLED_NAME` when nothing is left. The result always passes `validateItemMeta`.
 */
export function buildItemMeta(name: string, mime: string = "text/markdown"): ItemMeta {
  const points: string[] = [];
  for (const point of Array.from(name)) {
    if (DROPPED_POINT.test(point) || isLoneSurrogate(point)) continue;
    points.push(point);
  }
  let cleaned = points.join("").trim();
  if (Array.from(cleaned).length > NAME_MAX_CODE_POINTS) {
    cleaned = Array.from(cleaned).slice(0, NAME_MAX_CODE_POINTS).join("");
  }
  return validateItemMeta({ v: 1, name: cleaned || UNTITLED_NAME, mime, kind: "text" });
}

/** The last part of a path, whichever separator it uses. */
const baseName = (name: string): string => name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);

/** The extension of a file name, lower-cased and without the dot: "" when there is none. */
export function extensionOf(name: string): string {
  const base = baseName(name);
  const dot = base.lastIndexOf(".");
  return dot < 0 || dot === base.length - 1 ? "" : base.slice(dot + 1).toLowerCase();
}

/** The mime of an encrypted page by its filename: `.html` or `.htm` as HTML, anything else as Markdown, as the web editor does. */
export function pageMime(filename: string | null | undefined): string {
  const extension = extensionOf(filename ?? "");
  return extension === "html" || extension === "htm" ? "text/html" : "text/markdown";
}

/** Binary types by extension (lower-case, no parameters); anything else that is not text is application/octet-stream. */
const BINARY_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  woff: "font/woff",
  woff2: "font/woff2",
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** True when every byte is well-formed UTF-8 (an empty file is). */
export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    utf8Decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The container meta for a file, decided by its bytes first. A file whose bytes are not
 * valid UTF-8 is kind `binary` whatever its extension, because the web viewer decodes a
 * text item strictly and cannot show such a page; its mime is a lower-case `type/subtype`
 * from a small extension table, or application/octet-stream. A file whose bytes are valid
 * UTF-8 is a text item: `.md` is text/markdown, `.html`/`.htm` are text/html, anything
 * else is text/plain. Never a `;charset` parameter.
 */
export function fileItemMeta(name: string, bytes: Uint8Array): ItemMeta {
  const cleanName = buildItemMeta(baseName(name)).name;
  const extension = extensionOf(name);
  if (!isValidUtf8(bytes)) {
    return { v: 1, name: cleanName, mime: BINARY_MIMES[extension] ?? "application/octet-stream", kind: "binary" };
  }
  const mime = extension === "md" ? "text/markdown" : extension === "html" || extension === "htm" ? "text/html" : "text/plain";
  return { v: 1, name: cleanName, mime, kind: "text" };
}

// Control characters (C0 and C1), every format character — the bidi controls, the
// zero-width marks, the byte order mark, the Arabic letter mark and the tag characters —
// and the variation selectors: never shown, so a name cannot hide text direction tricks
// or invisible separators behind it.
const CONTROL_AND_BIDI = /[\p{Cc}\p{Cf}\u{FE00}-\u{FE0F}]/gu;

/**
 * The name a decrypted item shows on a title line: control and format characters
 * stripped, whitespace collapsed; `FALLBACK_NAME` when nothing is left.
 */
export function displayName(meta: Pick<ItemMeta, "name">): string {
  const cleaned = meta.name.replace(CONTROL_AND_BIDI, "").replace(/\s+/gu, " ").trim();
  return cleaned || FALLBACK_NAME;
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "text/markdown": ".md",
  "text/html": ".html",
  "text/plain": ".txt",
};

const MAX_NAME_CODE_POINTS = 200;

/**
 * A safe file name to write a decrypted item to, built from its name: separators and
 * NUL gone, every `..` gone, trailing dots and spaces gone, cut at 200 code points
 * (never inside a surrogate pair). A result that is empty, that starts with a dot (a
 * hidden file, which shells run or read by their name) or with a dash (an option to a
 * shell that expands `*`) falls back to the slug, which is neither: a slug that starts
 * with a dash loses its dashes. A text item whose name carries no extension gains one
 * by its mime, so the file opens as what it is.
 */
export function downloadFileName(meta: ItemMeta, slug: string): string {
  let name = displayName(meta).replace(/[/\\\u0000]/gu, "");
  while (name.includes("..")) name = name.replaceAll("..", "");
  name = name.replace(/[. ]+$/u, "");
  const points = Array.from(name);
  if (points.length > MAX_NAME_CODE_POINTS) name = points.slice(0, MAX_NAME_CODE_POINTS).join("");
  if (!name || name.startsWith(".") || name.startsWith("-")) return slug.replace(/^-+/u, "");
  if (meta.kind === "text") {
    // A text item's file always ends with its mime's extension, ignoring case.
    const extension = EXTENSION_BY_MIME[meta.mime] ?? "";
    if (extension && !name.toLowerCase().endsWith(extension.toLowerCase())) name += extension;
  }
  return name;
}
