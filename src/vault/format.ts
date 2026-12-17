/**
 * The vault item format, version 1: everything in this package that depends on the web
 * app's `docs/vault-item-format.md` (dropitx-io/dropitx, branch feat/vault-item-format-module,
 * at b7c41de). When that document changes, this module, its fixtures (tests/vault/format.test.ts,
 * tests/vault/web-vectors.json, tests/vault/web-corpus.json) and the limits it names in
 * src/vault/tools.ts change.
 *
 * The web's own format library is copied as is into `src/vault/web/` (never edited here), and
 * this module uses it for what the two clients must read exactly alike: links (`findLinks`),
 * body tags (`bodyTags`), link resolution (`resolveLink`), case folding and the same-path
 * test (`foldCase`, `samePath`), tag validity (`isValidTag`) and the save count
 * (`parseSaveCount`). Those are re-exported under the web's names, with the web's shapes.
 * The rest is this package's own reading of the document, built on them: the same function
 * names as the web's vectors, and `tests/vault/web-vectors.test.ts` runs every group of the
 * web's vectors and its corpus against this module. A vector that fails is a finding against
 * this package: the code is fixed, never the vector.
 *
 * One item is one note. Its container meta names the note's path, and its text is
 * Markdown with a YAML front matter block: `path`, `title` and `tags` are the format's
 * keys, the `dx-` keys belong to it too, and every other key is a property the user set.
 * The front matter is read with a YAML parser under the core schema and is never
 * evaluated. A note that breaks a rule is still the user's text: it is opened under
 * `Unsorted/<id>.md` and marked, never refused.
 */
import { randomUUID } from "node:crypto";
import YAML from "yaml";
import { type ItemMeta, validateItemMeta } from "../crypto/index.js";
import { bodyTags, findLinks, foldCase, isLivePath, isValidTag, type Link, type LinkResolution, type LinkScan, MAX_SAVE_COUNT, type NoteProblem, parseSaveCount, pathMeetsRule7, prepareLivePaths, prepareRule7Index, type PreparedLivePaths, prepareTakenPaths, type SaveCountParse, samePath, type TagScan, type TagValidity } from "./web/index.js";
import { resolveLink } from "./web/index.js";

export {
  bodyTags,
  findLinks,
  foldCase,
  isValidTag,
  isLivePath,
  MAX_SAVE_COUNT,
  type NoteProblem,
  parseSaveCount,
  pathMeetsRule7,
  prepareLivePaths,
  prepareRule7Index,
  prepareTakenPaths,
  resolveLink,
  samePath,
  type Link,
  type LinkResolution,
  type LinkScan,
  type SaveCountParse,
  type TagScan,
  type TagValidity,
};

type Document = YAML.Document;
type ParsedDocument = YAML.Document.Parsed;
type VisitKey = number | "key" | "value" | null;
const { Document: YamlDocument, Scalar, isAlias, isMap, isScalar, isSeq, parseDocument, visit } = YAML;

const UTF8 = new TextEncoder();
const utf8Length = (text: string): number => UTF8.encode(text).length;
const codePointCount = (text: string): number => Array.from(text).length;

// Unicode: document, sections 4 to 6.

/** The key two paths or two tags share when they are the same: NFC, then the web's full case folding. */
export function pathKey(text: string): string {
  return foldCase(text.normalize("NFC"));
}

/** The characters that count as whitespace at the ends of a path segment, a tag target or a title. */
const WHITESPACE = new Set(["\t", "\n", "\v", "\f", "\r", " ", "\u0085", "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000"]);
const isWhitespaceChar = (character: string): boolean => WHITESPACE.has(character);
const hasWhitespaceEnds = (text: string): boolean => text.length > 0 && (isWhitespaceChar(text[0]!) || isWhitespaceChar(text[text.length - 1]!));

/** The whitespace at a link target's ends, by the format's own list of whitespace. */
function trimWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWhitespaceChar(text[start]!)) start += 1;
  while (end > start && isWhitespaceChar(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** A noncharacter: U+FDD0 to U+FDEF, and U+FFFE or U+FFFF of any plane. */
const isNoncharacter = (point: number): boolean => (point >= 0xfdd0 && point <= 0xfdef) || (point & 0xffff) >= 0xfffe;

/**
 * A character no path segment may hold (document, section 5, rule 3): a control, format,
 * separator or lone surrogate character, a noncharacter, a variation selector, U+034F,
 * a Mongolian variation selector, or a Hangul filler. A title forbids the same ones.
 */
export function isForbiddenPathChar(character: string): boolean {
  const point = character.codePointAt(0) ?? 0;
  if (UNSAFE_CHARACTER.test(character)) return true;
  if (isNoncharacter(point)) return true;
  if (point >= 0xfe00 && point <= 0xfe0f) return true;
  if (point >= 0xe0100 && point <= 0xe01ef) return true;
  if (point === 0x34f) return true;
  if (point >= 0x180b && point <= 0x180d) return true;
  return point === 0x115f || point === 0x1160 || point === 0x3164 || point === 0xffa0;
}

function hasForbiddenPathChar(text: string): boolean {
  for (const character of text) if (isForbiddenPathChar(character)) return true;
  return false;
}

/** `\ / : * ? " < > | # [ ] ^`: they break a link, Markdown, or a file name on Windows. `^` is excluded there by the web. */
const WINDOWS_CHARS = new Set("\\/:*?\"<>|#[]^".split(""));
const isWindowsReservedChar = (character: string): boolean => WINDOWS_CHARS.has(character);

/** Why a string cannot be a vault name, for its characters alone: a control, format or separator character, or a noncharacter. Null when it can. */
function unsafeCharacterProblem(text: string): string | null {
  if (UNSAFE_CHARACTER.test(text)) return "a control, format or separator character";
  for (const point of text) if (isNoncharacter(point.codePointAt(0) ?? 0)) return "a noncharacter";
  return null;
}

// Ids: document, section 2.

const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A new item id: UUID version 4 from a secure random source, lowercase with hyphens. It is never derived from the note. */
export function newItemId(): string {
  return randomUUID();
}

/** True for an id in the shape the server accepts. Nothing else is ever a file name in the cache. */
export function isItemId(id: string): boolean {
  return ITEM_ID.test(id);
}

// The container: document, section 3.

/** The largest container the API stores for one item (413 item_too_large above it). */
export const ITEM_MAX_CONTAINER_BYTES = 10 * 1024 * 1024;
export const CHUNK_BYTES = 1048576;

/** The meta of a note: its path as the name, always Markdown, always text. */
export function noteMeta(path: string): ItemMeta {
  return validateItemMeta({ v: 1, name: path, mime: "text/markdown", kind: "text" });
}

/** How many chunks a plaintext of this length takes. A real plaintext always has its meta, so the count is never 0. */
export function chunkCount(plainLength: number): number {
  return Math.ceil(plainLength / CHUNK_BYTES);
}

/** plain_len: the 4 length bytes, the meta and the text together. */
export function plainBytes(metaLength: number, textLength: number): number {
  return 4 + metaLength + textLength;
}

/** The byte length of the container that holds a plaintext of this length: 16 + plain_len + 32 x count. */
export function containerLength(plainLength: number): number {
  return 16 + plainLength + 32 * chunkCount(plainLength);
}

/** Whether a text of this byte length, under this meta, fits in one 10 MiB container. */
export function textFitsContainer(metaLength: number, textLength: number): boolean {
  return containerLength(plainBytes(metaLength, textLength)) <= ITEM_MAX_CONTAINER_BYTES;
}

/** The container a note text takes once sealed under `meta`. A client computes it before it encrypts. */
export function containerBytes(textBytes: number, meta: ItemMeta): number {
  return containerLength(plainBytes(utf8Length(JSON.stringify(meta)), textBytes));
}

/** The meta of a vault's name: exactly this, and the name as UTF-8 is the content. */
export const VAULT_NAME_META: ItemMeta = Object.freeze({ v: 1, name: "vault", mime: "text/plain", kind: "text" });
/** The largest container the API stores for a name (413 name_too_large above it). */
export const VAULT_NAME_CONTAINER_MAX_BYTES = 4096;
const VAULT_NAME_MAX_CODE_POINTS = 100;

/** The name as it is stored: the whitespace at its ends dropped, in NFC. */
export function normalizeVaultName(input: string): string {
  return input.trim().normalize("NFC");
}

/** Why a vault name cannot be stored, or null when it can: 1 to 100 code points, NFC, no line break and no control or format character, no whitespace at the ends. */
export function vaultNameProblem(name: string): string | null {
  const count = codePointCount(name);
  if (count === 0) return "The name is empty.";
  if (count > VAULT_NAME_MAX_CODE_POINTS) return `The name is over ${VAULT_NAME_MAX_CODE_POINTS} characters (${count}).`;
  if (name.normalize("NFC") !== name) return "The name is not in Unicode form C.";
  const unsafe = unsafeCharacterProblem(name);
  if (unsafe !== null) return `The name has ${unsafe} in it.`;
  if (/^\s|\s$/u.test(name)) return "The name has whitespace at one of its ends.";
  return null;
}

// The path: document, section 5.

const MAX_PATH_CODE_POINTS = 1024;
const MAX_SEGMENT_BYTES = 255;

/** Windows cannot create a file with one of these names, nor with one of them before its first dot (`nul.x.md`). */
const WINDOWS_DEVICE_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
  "com¹",
  "com²",
  "com³",
  "lpt¹",
  "lpt²",
  "lpt³",
]);

function isWindowsDeviceName(name: string): boolean {
  const lower = name.toLowerCase();
  if (WINDOWS_DEVICE_NAMES.has(lower)) return true;
  const dot = lower.indexOf(".");
  return dot > 0 && WINDOWS_DEVICE_NAMES.has(lower.slice(0, dot));
}

export type PathValidity = { valid: true } | { valid: false; rule: 1 | 2 | 3 | 4 | 5 | 6; code: string };

/** The rules of section 5, each with its number and a code; rule 7 needs the live notes and is `pathMeetsRule7`. */
export function isValidPath(path: string): PathValidity {
  if (path.length === 0) return { valid: false, rule: 1, code: "empty" };
  if (path.startsWith("/")) return { valid: false, rule: 1, code: "leading-slash" };
  if (path.endsWith("/")) return { valid: false, rule: 1, code: "trailing-slash" };
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0)) return { valid: false, rule: 1, code: "empty-segment" };
  for (const segment of segments) {
    if (segment.normalize("NFC") !== segment) return { valid: false, rule: 2, code: "not-nfc" };
    const bytes = utf8Length(segment);
    if (bytes < 1 || bytes > MAX_SEGMENT_BYTES) return { valid: false, rule: 2, code: "segment-bytes" };
    if (hasWhitespaceEnds(segment)) return { valid: false, rule: 2, code: "edge-whitespace" };
    if (segment.startsWith(".")) return { valid: false, rule: 2, code: "dot-start" };
    for (const character of segment) {
      if (isForbiddenPathChar(character)) return { valid: false, rule: 3, code: "forbidden-char" };
      if (isWindowsReservedChar(character)) return { valid: false, rule: 4, code: "windows-char" };
    }
  }
  const last = segments.at(-1)!;
  const name = last.slice(0, -3);
  if (!last.endsWith(".md") || name.length === 0) return { valid: false, rule: 5, code: "extension" };
  if (isWindowsDeviceName(name)) return { valid: false, rule: 5, code: "device-name" };
  if (codePointCount(path) > MAX_PATH_CODE_POINTS) return { valid: false, rule: 6, code: "too-many-code-points" };
  return { valid: true };
}

const PATH_PROBLEMS: Readonly<Record<string, string>> = {
  empty: "The path is empty.",
  "leading-slash": "The path has a / at its start.",
  "trailing-slash": "The path has a / at its end.",
  "empty-segment": "The path has an empty segment.",
  "not-nfc": "A part of the path is not in Unicode form C.",
  "segment-bytes": `A part of the path is over ${MAX_SEGMENT_BYTES} bytes.`,
  "edge-whitespace": "A part of the path has whitespace at one of its ends.",
  "dot-start": "A part of the path starts with a dot.",
  "forbidden-char": "A part of the path has a character that is not allowed in it (a control, format or invisible one).",
  "windows-char": "A part of the path has a character that is not allowed in a path.",
  extension: "The path does not end in .md after a name.",
  "device-name": "The name of the note is one Windows cannot create as a file.",
  "too-many-code-points": `The path is over ${MAX_PATH_CODE_POINTS} characters.`,
};

/** Why a path is not a valid note path, in a sentence, or null when it is valid. Rule 7 is `pathCollision`. */
export function notePathProblem(path: string): string | null {
  const validity = isValidPath(path);
  return validity.valid ? null : (PATH_PROBLEMS[validity.code] ?? "The path is not a valid note path.");
}

export function isNotePath(path: string): boolean {
  return isValidPath(path).valid;
}

/** The last segment of a path, without `.md`. */
export function fileNameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1, -3);
}

/** The folder of a path without the slash (`""` at the root) and its last segment without `.md`. */
function splitNotePath(path: string): { folder: string; name: string } {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? { folder: "", name: path.slice(0, -3) } : { folder: path.slice(0, cut), name: path.slice(cut + 1, -3) };
}

function withStemSuffix(path: string, suffix: string): string {
  const segments = path.split("/");
  const last = segments.at(-1)!;
  segments[segments.length - 1] = `${last.endsWith(".md") ? last.slice(0, -3) : last}${suffix}.md`;
  return segments.join("/");
}

/**
 * The live note that makes a save of `path` impossible, or null: one whose path is a
 * folder of `path`, or one that sits in a folder of `path` (rule 7). A save replaces the
 * note at the path itself, so that one is left out.
 */
export function pathCollision(path: string, livePaths: readonly string[]): string | null {
  return livePaths.find((live) => !samePath(live, path) && (!pathMeetsRule7(path, [live]) || !pathMeetsRule7(live, [path]))) ?? null;
}

/** Where a note is filed when its text has no usable path (document, section 8). */
export const UNSORTED_FOLDER = "Unsorted";
export const unsortedPath = (id: string): string => `${UNSORTED_FOLDER}/${id}.md`;

/** The paths a note cannot take: the live paths as an array, or the folded set `prepareTakenPaths` builds once for many searches. */
type Taken = readonly string[] | ReadonlySet<string>;

const isTaken = (taken: Taken, candidate: string): boolean =>
  taken instanceof Array ? taken.some((takenPath) => samePath(candidate, takenPath)) : taken.has(pathKey(candidate));

/** The first of `path`, `path 2.md`, `path 3.md`… that no taken path equals after NFC and full case folding. `taken` may be the set `prepareTakenPaths` builds. */
export function nextFreePath(path: string, taken: Taken): string {
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? path : withStemSuffix(path, ` ${n}`);
    if (!isTaken(taken, candidate)) return candidate;
  }
}

// Title and tags: document, section 6.

const MAX_TITLE_CODE_POINTS = 255;

/**
 * Why a string cannot be a note's title, in a sentence, or null when it can be one
 * (document, section 6): at most 255 code points, on one line, no whitespace at its ends,
 * and no character that rule 3 of section 5 forbids in a path. The empty string answers
 * null too: it is no title at all, and `vault_write` reads it as none.
 */
export function titleProblem(title: string): string | null {
  if (title.includes("\n") || title.includes("\r")) return "The title has a line break in it: a title is one line.";
  const count = codePointCount(title);
  if (count > MAX_TITLE_CODE_POINTS) return `The title is over ${MAX_TITLE_CODE_POINTS} characters (${count}).`;
  if (hasWhitespaceEnds(title)) return "The title has whitespace at one of its ends.";
  for (const character of title) {
    if (isForbiddenPathChar(character)) return "The title has a character that is not allowed in it (a control, format or invisible one).";
  }
  return null;
}

/** `title`: a string of at most 255 code points, on one line, no whitespace at its ends, and no character that rule 3 of section 5 forbids in a path. */
export function isValidTitle(title: string): boolean {
  return typeof title === "string" && title.length > 0 && titleProblem(title) === null;
}

/** The title when the front matter `title` is a valid one, else null. */
export function validTitle(value: unknown): string | null {
  return typeof value === "string" && isValidTitle(value) ? value : null;
}

/** The most tags a note's list keeps (document, section 6). */
export const MAX_TAGS = 100;

export function isTag(tag: string): boolean {
  return isValidTag(tag).valid;
}

/** The most code points a tag has (document, section 6). */
const MAX_TAG_CODE_POINTS = 100;

/**
 * Why a string cannot be a search's tag filter, in a sentence, or null when it can be one:
 * it is a valid tag, so at most 100 code points. The length comes first, so a long filter
 * is refused before it is compared with the tag of any note, and it is never echoed.
 */
export function tagFilterProblem(filter: string): string | null {
  const tag = filter.normalize("NFC");
  const count = codePointCount(tag);
  if (count > MAX_TAG_CODE_POINTS) return `A tag is at most ${MAX_TAG_CODE_POINTS} characters (${count}).`;
  return isValidTag(tag).valid ? null : "That is not a valid tag.";
}

const sameTag = (left: string, right: string): boolean => pathKey(left) === pathKey(right);

/**
 * The body tags of the index, kept apart from the front matter's (document, section 6): the
 * library's list, which stops at 1,000, each once after NFC and full case folding.
 */
function indexedBodyTags(found: readonly string[]): string[] {
  const tags: string[] = [];
  for (const tag of found) {
    if (tags.some((kept) => sameTag(kept, tag))) continue;
    tags.push(tag);
  }
  return tags;
}

/** The most code points a property key may have (document, section 6: "A key is at most 200 code points"). */
export const PROPERTY_KEY_MAX_CODE_POINTS = 200;

/** The valid tags of a list, each once after NFC and full case folding, in the order they first appear, at most MAX_TAGS of them. */
export function normalizeTags(tags: readonly unknown[]): string[] {
  return frontMatterTags({ kind: "list", items: tags.map((tag) => (typeof tag === "string" ? { kind: "string", value: tag } : { kind: "null" })) });
}

/** True when a search for `filter` finds `tag`: the same tag, or one nested under it (`project/alpha` is under `project`). */
export function tagMatches(tag: string, filter: string): boolean {
  const wanted = pathKey(filter);
  const key = pathKey(tag);
  return key === wanted || key.startsWith(`${wanted}/`);
}

// Links and body tags: document, sections 6 and 7.

/** A link of a note's body, with the line of the body it is on (from 1). */
export type NoteLink = Link & { line: number };

/** The `[[links]]` of a note's body, each with its line. An embed `![[...]]` counts as a link. The web's `findLinks`, with the line number added in one walk of the body. */
export function linksIn(body: string): NoteLink[] {
  // The links come in the order of the body, so one walk counts the line breaks up to each.
  let at = 0;
  let line = 1;
  return findLinks(body).links.map((link) => {
    for (let index = body.indexOf("\n", at); index !== -1 && index < link.start; index = body.indexOf("\n", index + 1)) line += 1;
    at = link.start;
    return { ...link, line };
  });
}

/**
 * The note a link target points to among the live notes, or null when none does or two do.
 * The web's `resolveLink` over their paths; the path it answers is the note's own.
 */
export function resolveLinkId(target: string, live: ReadonlyArray<{ id: string; path: string }>): string | null {
  const resolved = resolveLink(target, live.map((note) => note.path));
  if (!resolved.ok) return null;
  return live.find((note) => note.path === resolved.path)?.id ?? null;
}
// Text and the front matter block: document, sections 4 and 8.

const UTF8_BOM = "\uFEFF";
const OPEN_LINE = "---";
/** The front matter block is at most this many bytes. Its end is looked for inside them; a block without an end there is not read. */
export const FRONT_MATTER_MAX_BYTES = 65536;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type DecodedText = { ok: true; text: string } | { ok: false; code: "utf8" };

/** Decodes note bytes as UTF-8 with errors on, drops one leading byte order mark, and turns CRLF and a lone CR into LF. */
export function decodeNoteText(bytes: Uint8Array): DecodedText {
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return { ok: false, code: "utf8" };
  }
  if (text.startsWith(UTF8_BOM)) text = text.slice(UTF8_BOM.length);
  return { ok: true, text: normalizeLineEnds(text) };
}

/** The text as a client saves it: CRLF and a lone CR turned into LF. Nothing else changes. */
export function normalizeLineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export interface NoteTextSplit {
  /** YAML source between the two `---` lines, or null when there is no block inside the window. */
  block: string | null;
  /** The text after the block, or the whole text when there is no block. */
  body: string;
  problem: "fm-no-end" | null;
}

/** Splits the note text into its front matter block and its body. `fm-no-end`: the text starts with a `---` line whose end line is not inside the first 65,536 bytes; then the whole text is the body. */
export function splitNoteText(text: string): NoteTextSplit {
  const firstNewline = text.indexOf("\n");
  const firstLine = firstNewline === -1 ? text : text.slice(0, firstNewline);
  if (firstLine !== OPEN_LINE) return { block: null, body: text, problem: null };
  if (firstNewline === -1) return { block: null, body: text, problem: "fm-no-end" };
  let position = firstNewline + 1;
  let bytesBefore = firstNewline + 1;
  while (bytesBefore <= FRONT_MATTER_MAX_BYTES) {
    const newline = text.indexOf("\n", position);
    const line = newline === -1 ? text.slice(position) : text.slice(position, newline);
    const lineBytes = utf8Length(line) + (newline === -1 ? 0 : 1);
    if (line === OPEN_LINE) {
      if (bytesBefore + lineBytes > FRONT_MATTER_MAX_BYTES) break;
      return { block: text.slice(firstNewline + 1, position - 1), body: newline === -1 ? "" : text.slice(newline + 1), problem: null };
    }
    bytesBefore += lineBytes;
    if (newline === -1) break;
    position = newline + 1;
  }
  return { block: null, body: text, problem: "fm-no-end" };
}

export const SAVE_COUNT_KEY = "dx-save-count";
export const CONFLICT_COPY_OF_KEY = "dx-conflict-copy-of";
export const isDxKey = (key: string): boolean => key.startsWith("dx-");

export type FrontMatterValue =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" }
  | { kind: "list"; items: FrontMatterValue[] }
  | { kind: "map"; entries: FrontMatterEntry[] };

export interface FrontMatterEntry {
  key: string;
  value: FrontMatterValue;
}

/** The front matter as entries in the order a client writes them: `path`, `title`, `tags`, the `dx-` keys, then the user's properties. */
export interface FrontMatterModel {
  entries: FrontMatterEntry[];
}

/** What makes a front matter block one that cannot be read (document, sections 4 and 8). */
export type FrontMatterProblem = "not-mapping" | "tag" | "directive" | "duplicate-key" | "anchor" | "alias" | "depth" | "key" | "parser";

/** A value nested deeper than this many levels cannot be read. */
export const MAX_FRONT_MATTER_DEPTH = 32;

const CORE_SCHEMA_TAGS = new Set([
  "tag:yaml.org,2002:str",
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:null",
  "tag:yaml.org,2002:bool",
  "tag:yaml.org,2002:seq",
  "tag:yaml.org,2002:map",
  "!!str",
  "!!int",
  "!!float",
  "!!null",
  "!!bool",
  "!!seq",
  "!!map",
]);

export type FrontMatterRead =
  | { ok: true; model: FrontMatterModel; rawScalars: Map<string, string> }
  | { ok: false; code: FrontMatterProblem; line?: number; column?: number };

interface AstNode {
  anchor?: string | null;
  tag?: string | undefined;
  value?: unknown;
  source?: string;
}

/** How the YAML library is used here: silent, because it would print an unresolved tag, and a tag is the user's text. */
const YAML_OPTIONS = { logLevel: "silent", prettyErrors: false } as const;

/** Every string that is not plain is written double-quoted. The library picks single quotes for a string that holds double quotes, and a block for one with line breaks. */
function doubleQuoteStrings(doc: Document): void {
  visit(doc, {
    Scalar: (_key: VisitKey, scalar: YAML.Scalar) => {
      if (typeof scalar.value === "string" && (scalar.type === Scalar.QUOTE_SINGLE || scalar.type === Scalar.BLOCK_FOLDED || scalar.type === Scalar.BLOCK_LITERAL)) {
        scalar.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
}

const keyName = (node: AstNode): string => (node.source !== undefined ? node.source : String(node.value));

/**
 * Reads the block under the YAML core schema and refuses, before any value is built: a
 * `%YAML` or `%TAG` directive, a key twice, a tag outside the schema, an anchor, an alias,
 * a value more than 32 levels deep, and a key that is not a string. `rawScalars` holds each
 * scalar's source as the parser gives it, without its quotes: exactly what the web's own
 * reader collects (its `collectRawScalars`). The save count is read from it through the
 * library's `parseSaveCount`, as the web's `readNote` reads it, so the two clients never
 * disagree on a version.
 */
export function readFrontMatter(block: string): FrontMatterRead {
  let doc: ParsedDocument;
  try {
    doc = parseDocument(block, YAML_OPTIONS);
  } catch {
    return { ok: false, code: "parser" };
  }
  const problem = frontMatterProblem(block, doc);
  if (problem !== null) return problem;
  const root = doc.contents as unknown as YAML.YAMLMap;
  const rawScalars = new Map<string, string>();
  for (const pair of root.items) {
    if (isScalar(pair.value)) rawScalars.set(keyName(pair.key as AstNode), (pair.value as YAML.Scalar).source ?? "");
  }
  return { ok: true, model: buildModel(root), rawScalars };
}

const DIRECTIVE_LINE = /^%(?:YAML|TAG)(?:[ \t]|$)/;

/**
 * A `%YAML` or `%TAG` directive makes the block unreadable. Directives may only stand at
 * the top, so the first line that is neither blank nor a comment decides.
 */
function hasDirective(block: string): boolean {
  for (const line of block.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    return DIRECTIVE_LINE.test(line);
  }
  return false;
}

/** The same, from the parsed document, for a directive the line scan cannot see. */
function hasDirectiveHandle(doc: ParsedDocument): boolean {
  const directives = doc.directives as { yaml?: { explicit?: boolean }; tags?: Record<string, string> } | undefined;
  if (directives?.yaml?.explicit === true) return true;
  return directives?.tags !== undefined && Object.keys(directives.tags).some((handle) => handle !== "!!");
}

function frontMatterProblem(block: string, doc: ParsedDocument): FrontMatterRead | null {
  if (hasDirective(block)) return { ok: false, code: "directive" };
  if (hasDirectiveHandle(doc)) return { ok: false, code: "directive" };
  if (doc.errors.length > 0) {
    const first = doc.errors[0] as { code?: string; linePos?: { line: number; col: number }[] };
    const at = first.linePos?.[0];
    return first.code === "DUPLICATE_KEY" ? { ok: false, code: "duplicate-key", ...(at ? { line: at.line, column: at.col } : {}) } : { ok: false, code: "parser", ...(at ? { line: at.line, column: at.col } : {}) };
  }
  if (doc.contents === null || !isMap(doc.contents)) return { ok: false, code: "not-mapping" };
  let foundAlias = false;
  let foundAnchor = false;
  let badTag: string | null = null;
  let deepest = 0;
  const scan = (node: unknown, collectionLevel: number): void => {
    if (node === null || node === undefined) return;
    if (isAlias(node)) {
      foundAlias = true;
      return;
    }
    const ast = node as AstNode;
    if (ast.anchor) foundAnchor = true;
    if (ast.tag && !CORE_SCHEMA_TAGS.has(ast.tag) && badTag === null) badTag = ast.tag;
    if (isSeq(node)) {
      if (collectionLevel > deepest) deepest = collectionLevel;
      for (const item of node.items) scan(item, collectionLevel + 1);
      return;
    }
    if (isMap(node)) {
      if (collectionLevel > deepest) deepest = collectionLevel;
      for (const pair of node.items) {
        scan(pair.key, collectionLevel + 1);
        scan(pair.value, collectionLevel + 1);
      }
    }
  };
  scan(doc.contents, 1);
  if (foundAlias) return { ok: false, code: "alias" };
  if (foundAnchor) return { ok: false, code: "anchor" };
  if (badTag !== null) return { ok: false, code: "tag" };
  if (deepest > MAX_FRONT_MATTER_DEPTH) return { ok: false, code: "depth" };
  for (const pair of (doc.contents as YAML.YAMLMap).items) {
    if (!isScalar(pair.key)) return { ok: false, code: "key" };
  }
  return null;
}

function valueOf(node: unknown): FrontMatterValue {
  if (isScalar(node)) {
    const resolved = node.value;
    if (typeof resolved === "string") return { kind: "string", value: resolved };
    if (typeof resolved === "number") return { kind: "number", value: resolved };
    if (typeof resolved === "boolean") return { kind: "boolean", value: resolved };
    return { kind: "null" };
  }
  if (isSeq(node)) return { kind: "list", items: node.items.map((item) => valueOf(item)) };
  return { kind: "map", entries: (node as YAML.YAMLMap).items.map((pair) => ({ key: keyName(pair.key as AstNode), value: valueOf(pair.value) })) };
}

/** The key order a client writes (document, section 4): `path`, `title`, `tags`, the `dx-` keys, then the user's properties in their stored order. */
function canonicalOrder(entries: readonly FrontMatterEntry[]): FrontMatterEntry[] {
  const weight = (key: string): number => (key === "path" ? 0 : key === "title" ? 1 : key === "tags" ? 2 : key.startsWith("dx-") ? 3 : 4);
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => weight(left.entry.key) - weight(right.entry.key) || left.index - right.index)
    .map((item) => item.entry);
}

function buildModel(root: YAML.YAMLMap): FrontMatterModel {
  return { entries: canonicalOrder(root.items.map((pair) => ({ key: keyName(pair.key as AstNode), value: valueOf(pair.value) }))) };
}

export function modelValue(model: FrontMatterModel | null | undefined, key: string): FrontMatterValue | undefined {
  return model?.entries.find((entry) => entry.key === key)?.value;
}

/** The valid tags of the front matter `tags` value: a list, or one string as a list of one. Invalid ones are left out; duplicates go after NFC and full case folding; at most 100. */
export function frontMatterTags(value: FrontMatterValue | undefined): string[] {
  const candidates = value === undefined ? [] : value.kind === "list" ? value.items : [value];
  const tags: string[] = [];
  for (const candidate of candidates) {
    if (candidate.kind !== "string" || !isValidTag(candidate.value).valid) continue;
    if (tags.some((tag) => sameTag(tag, candidate.value))) continue;
    tags.push(candidate.value);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

const numberText = (value: number): string => (Number.isNaN(value) ? ".nan" : value === Number.POSITIVE_INFINITY ? ".inf" : value === Number.NEGATIVE_INFINITY ? "-.inf" : String(value));

function inlineValue(value: FrontMatterValue): string {
  switch (value.kind) {
    case "string":
      return scalarText(value.value);
    case "number":
      return numberText(value.value);
    case "boolean":
      return value.value ? "true" : "false";
    case "null":
      return "null";
    case "list":
      return `[${value.items.map(inlineValue).join(", ")}]`;
    default:
      return `{${value.entries.map((entry) => `${scalarText(entry.key)}: ${inlineValue(entry.value)}`).join(", ")}}`;
  }
}

/** The YAML 1.1 schema, for the second read of a string a client is about to write plain. */
const YAML_1_1 = { ...YAML_OPTIONS, version: "1.1" as const, schema: "yaml-1.1" as const };

/**
 * A string as YAML (document, section 4): plain only when YAML 1.2 and YAML 1.1 both read
 * it back as that same string, and double-quoted otherwise. So `3`, `true`, `yes`,
 * `2026-12-17`, `12:30`, `0x10`, `1_000`, `.inf`, `.nan` and `null` are written in double
 * quotes, as the web app writes them.
 */
export function scalarText(value: string): string {
  if (value.length === 0 || value.includes("\n") || value.includes("\r")) return JSON.stringify(value);
  if (!readsBackAsSameString(value)) return JSON.stringify(value);
  return value;
}

function readsBackAsSameString(value: string): boolean {
  return readsBackWith(value, YAML_OPTIONS) && readsBackWith(value, YAML_1_1);
}

function readsBackWith(value: string, options: { logLevel: "silent"; prettyErrors: false; version?: "1.1"; schema?: "yaml-1.1" }): boolean {
  let probe: ParsedDocument;
  try {
    probe = parseDocument(`k: ${value}`, options);
  } catch {
    return false;
  }
  if (probe.errors.length > 0 || !isMap(probe.contents) || probe.contents.items.length === 0) return false;
  const item = probe.contents.items[0]!;
  if (!isScalar(item.value)) return false;
  const read = item.value.value;
  return typeof read === "string" && read === value;
}

/** The front matter a client writes: a block mapping, one key per line, in the order of section 4 whatever order the model's entries came in. */
export function writeFrontMatter(model: FrontMatterModel): string {
  const lines = canonicalOrder(model.entries).map((entry) => `${scalarText(entry.key)}: ${entry.value.kind === "list" ? `[${entry.value.items.map(inlineValue).join(", ")}]` : inlineValue(entry.value)}`);
  return `---\n${lines.join("\n")}\n---\n`;
}

/** A plain value as the front matter model holds it. */
function modelValueOf(value: unknown): FrontMatterValue {
  if (value === null || value === undefined) return { kind: "null" };
  if (typeof value === "string") return { kind: "string", value };
  if (typeof value === "number") return { kind: "number", value };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (Array.isArray(value)) return { kind: "list", items: value.map(modelValueOf) };
  return { kind: "map", entries: Object.entries(value as Record<string, unknown>).map(([key, item]) => ({ key, value: modelValueOf(item) })) };
}

/** A front matter value as plain data, for a tool result. */
function plainValue(value: FrontMatterValue): unknown {
  if (value.kind === "list") return value.items.map(plainValue);
  if (value.kind === "map") return Object.fromEntries(value.entries.map((entry) => [entry.key, plainValue(entry.value)]));
  return value.kind === "null" ? null : value.value;
}

/** What a client writes into a front matter. */
export interface NoteParts {
  path: string;
  title?: string | null;
  tags?: readonly string[];
  properties?: Record<string, unknown>;
  saveCount?: number | null;
  conflictCopyOf?: string | null;
}

/**
 * A note text: the front matter a client writes (document, section 4: `path`, then
 * `title` and `tags` when they are set, then the `dx-` keys, then the properties in
 * their order), then the body. CRLF and a lone CR in the body become LF.
 */
export function serializeNote(parts: NoteParts, body: string): string {
  const entries: FrontMatterEntry[] = [{ key: "path", value: { kind: "string", value: parts.path } }];
  if (parts.title) entries.push({ key: "title", value: { kind: "string", value: parts.title } });
  if (parts.tags && parts.tags.length > 0) entries.push({ key: "tags", value: { kind: "list", items: parts.tags.map((tag) => ({ kind: "string" as const, value: tag })) } });
  if (parts.saveCount !== undefined && parts.saveCount !== null) entries.push({ key: SAVE_COUNT_KEY, value: { kind: "number", value: parts.saveCount } });
  if (parts.conflictCopyOf) entries.push({ key: CONFLICT_COPY_OF_KEY, value: { kind: "string", value: parts.conflictCopyOf } });
  for (const [key, value] of Object.entries(parts.properties ?? {})) entries.push({ key, value: modelValueOf(value) });
  return `${writeFrontMatter({ entries })}${normalizeLineEnds(body)}`;
}

/** The bytes the properties take as YAML, for a caller that limits them. */
export function propertiesYamlBytes(properties: Record<string, unknown>): number {
  return utf8Length(YAML.stringify(Object.fromEntries(Object.entries(properties))).replace(/\n$/, ""));
}

/** The key order a client writes: path, title, tags, the `dx-` keys, then the user's properties. */
function writeOrder(doc: Document): void {
  if (!isMap(doc.contents)) return;
  const map = doc.contents as YAML.YAMLMap;
  const keyText = (pair: YAML.Pair): string => (typeof pair.key === "string" ? pair.key : pair.key instanceof Scalar && typeof pair.key.value === "string" ? pair.key.value : "");
  const rank = (key: string): number => (key === "path" ? 0 : key === "title" ? 1 : key === "tags" ? 2 : isDxKey(key) ? 3 : 4);
  map.items.sort((left, right) => rank(keyText(left)) - rank(keyText(right)));
}

/** Sets `key` in a document's mapping. The key is a node afterwards, whoever reads the pairs. */
function setValue(doc: Document, key: string, value: unknown): void {
  doc.set(key, value);
  if (!isMap(doc.contents)) return;
  for (const pair of (doc.contents as YAML.YAMLMap).items) {
    if (typeof pair.key === "string" && pair.key === key) pair.key = new Scalar(key);
  }
}

/** A document whose front matter was edited in place, as a note text with its body after it. `tags` is written `[a, b]`, and every string that is not plain is double-quoted. */
function editedNote(doc: Document, body: string): string {
  doubleQuoteStrings(doc);
  return `---\n${doc.toString({ lineWidth: 0 }).replace(/^tags: \[ (.*) \]$/m, "tags: [$1]") }---\n${body}`;
}

/** The document of a front matter block that read as a mapping, for editing it in place; null when it cannot be read. */
function editableDocument(block: string | null): ParsedDocument | null {
  if (block === null) return null;
  let doc: ParsedDocument;
  try {
    doc = parseDocument(block, { ...YAML_OPTIONS, schema: "core", uniqueKeys: true, customTags: [] });
  } catch {
    return null;
  }
  return frontMatterProblem(block, doc) === null ? doc : null;
}

// A note as it is read: document, section 8.

/**
 * A mark: what marks a note, in the words of the format. The first seven are the problems
 * of section 8 that mark a note, with the names the format's own library gives them (a
 * title or a tag that is not valid is a problem but no mark). The last two are of
 * section 9: the server held a refused version of the note, and the note stays marked
 * after this machine's version went back over it, or while the refused one is kept aside;
 * and a conflict copy this machine keeps as a note that is not pushed.
 */
export type Mark = "no-front-matter" | "front-matter-unreadable" | "path-invalid" | "path-rule7" | "duplicate-path" | "meta-path-mismatch" | "save-count-invalid" | "refused-version" | "replayed-version" | "back-after-delete" | "concurrent-edit" | "kept-not-pushed";

/** The problems that mark a note. */
const MARKING: ReadonlySet<NoteProblem> = new Set<NoteProblem>(["no-front-matter", "front-matter-unreadable", "path-invalid", "path-rule7", "duplicate-path", "meta-path-mismatch", "save-count-invalid"]);

/** The marks of section 9 that a device keeps in its state for an item, in the order the section names them. They stay. */
export const STATE_MARKS: readonly Mark[] = ["refused-version", "replayed-version", "back-after-delete", "concurrent-edit"];

/** The marks in the order the format names what they mean: section 8's rows, then section 9, then this package's own. */
export const MARKS: readonly Mark[] = ["no-front-matter", "front-matter-unreadable", "path-invalid", "path-rule7", "duplicate-path", "meta-path-mismatch", "save-count-invalid", ...STATE_MARKS, "kept-not-pushed"];

/** What a mark means, in words. */
export const MARK_TEXT: Readonly<Record<Mark, string>> = {
  "no-front-matter": "no front matter at its start",
  "front-matter-unreadable": "front matter that cannot be read",
  "path-invalid": "no valid path",
  "path-rule7": "a path that cannot exist beside another note",
  "duplicate-path": "the same path as another note",
  "meta-path-mismatch": "a path that differs from the one in its container",
  "save-count-invalid": "no valid save count",
  "refused-version": "a refused version on the server",
  "replayed-version": "a version the server handed back, one this device already had",
  "back-after-delete": "back after a delete",
  "concurrent-edit": "a version made on a device that had not seen this one, kept as a conflict copy",
  "kept-not-pushed": "kept on this machine, not pushed",
};

/** The marks of a note in words, for a line a person reads; an empty string when there are none. */
export function marksText(marks: readonly Mark[]): string {
  return marks.map((mark) => MARK_TEXT[mark]).join("; ");
}

export interface NoteReadOptions {
  /**
   * The paths of the live notes, for rule 7 of section 5 and for a duplicate path: the raw
   * array, or what `prepareLivePaths` builds once for a vault, which makes one read cost
   * the same whatever the vault's size.
   */
  livePaths?: readonly string[] | PreparedLivePaths;
  metaName?: string;
}

export type SaveCountRead = { ok: true; value: number } | { ok: false };

export type NoteRead =
  | {
      ok: true;
      /** The text as decoded: one byte order mark dropped, CRLF and a lone CR turned into LF. */
      text: string;
      body: string;
      frontMatter: FrontMatterModel | null;
      shownPath: string;
      title: string;
      problems: NoteProblem[];
      /** True when a problem marks the note. */
      marked: boolean;
      saveCount: SaveCountRead | null;
    }
  | { ok: false; code: "utf8" };

/** Reads note bytes as a note (document, section 8). With `livePaths`, rule 7 and a duplicate path are reported; with `metaName`, a path that differs from it. */
export function readNote(bytes: Uint8Array, id: string, options: NoteReadOptions = {}): NoteRead {
  const decoded = decodeNoteText(bytes);
  if (!decoded.ok) return decoded;
  return readNoteText(decoded.text, id, options);
}

function tagsAreDropped(value: FrontMatterValue): boolean {
  const candidates = value.kind === "list" ? value.items : [value];
  return candidates.some((candidate) => candidate.kind !== "string" || !isValidTag(candidate.value).valid);
}

/** Reads decoded note text as a note. */
export function readNoteText(text: string, id: string, options: NoteReadOptions = {}): NoteRead {
  const problems: NoteProblem[] = [];
  const unsorted = (body: string): NoteRead => ({ ok: true, text, body, frontMatter: null, shownPath: unsortedPath(id), title: fileNameOf(unsortedPath(id)), problems, marked: true, saveCount: null });
  const split = splitNoteText(text);
  if (split.block === null) {
    problems.push(split.problem === "fm-no-end" ? "front-matter-unreadable" : "no-front-matter");
    return unsorted(text);
  }
  const read = readFrontMatter(split.block);
  if (!read.ok) {
    problems.push("front-matter-unreadable");
    return unsorted(split.body);
  }
  const model = read.model;
  const pathValue = modelValue(model, "path");
  let frontPath: string | null = null;
  let shownPath = unsortedPath(id);
  if (pathValue !== undefined && pathValue.kind === "string") {
    frontPath = pathValue.value;
    if (isValidPath(frontPath).valid) {
      shownPath = frontPath;
      const live = options.livePaths;
      if (live !== undefined && (!(live instanceof Array) || live.length > 0)) {
        if (!pathMeetsRule7(shownPath, "rule7" in live ? live.rule7 : prepareRule7Index(live))) problems.push("path-rule7");
        const ofThisPath = "rule7" in live ? (live.foldedCounts.get(foldCase(shownPath.normalize("NFC"))) ?? 0) : live.filter((path) => samePath(path, shownPath)).length;
        // `livePaths` holds this note's own path too: one is the note itself, two are a duplicate.
        if (ofThisPath > 1) problems.push("duplicate-path");
      }
    } else {
      problems.push("path-invalid");
    }
  } else {
    problems.push("path-invalid");
  }
  if (options.metaName !== undefined && options.metaName !== frontPath) problems.push("meta-path-mismatch");
  const rawCount = read.rawScalars.get(SAVE_COUNT_KEY);
  let saveCount: SaveCountRead | null = null;
  if (rawCount === undefined) {
    saveCount = { ok: false };
    problems.push("save-count-invalid");
  } else {
    const parsed = parseSaveCount(rawCount);
    saveCount = parsed.ok ? { ok: true, value: parsed.value } : { ok: false };
    if (!parsed.ok) problems.push("save-count-invalid");
  }
  const titleValue = modelValue(model, "title");
  const title = titleValue !== undefined && titleValue.kind === "string" && isValidTitle(titleValue.value) ? titleValue.value : null;
  if (title === null && titleValue !== undefined) problems.push("title-invalid");
  const tagsValue = modelValue(model, "tags");
  if (tagsValue !== undefined && tagsAreDropped(tagsValue)) problems.push("tag-invalid");
  return {
    ok: true,
    text,
    body: split.body,
    frontMatter: model,
    shownPath,
    title: title ?? fileNameOf(shownPath),
    problems,
    marked: problems.some((problem) => MARKING.has(problem)),
    saveCount,
  };
}

/** A note as the index, the commands and the tools see it. The text is in memory only. */
export interface Note {
  /** The path the note is filed under: its front matter `path`, or `Unsorted/<id>.md`. */
  path: string;
  /** The title: the front matter `title`, or the last segment of the path without `.md`. */
  title: string;
  /** True when the title came from the front matter. */
  titleIsSet: boolean;
  /** The tags of the note, each once: first those of the front matter (at most 100), then those of the body (at most 1,000) that are not among them. A tag that is not valid is left out. */
  tags: string[];
  /** The valid tags of the front matter alone: what a client writes back when it saves the note with the same tags. */
  frontTags: string[];
  /** Every front matter key that is not one of the format's. */
  properties: Record<string, unknown>;
  /** The text after the front matter; the whole text for a note without one. */
  body: string;
  /** The text as decoded and shown. */
  content: string;
  /** `dx-save-count` when it has the document's form. */
  saveCount: number | null;
  /** `dx-conflict-copy-of`: the id of the item this note is a conflict copy of. */
  conflictCopyOf: string | null;
  /** True when the note has no front matter it can use, or no valid path: it is filed under `Unsorted/`. */
  unsorted: boolean;
  /** True when the path in the container's meta is not the front matter's path. The front matter wins; the note is marked. */
  metaDiffers: boolean;
  /** What is wrong with the note (document, section 8). */
  problems: NoteProblem[];
  /** What marks the note, in the words of the format: the problems among those that mark. The index adds the marks that need the whole vault. */
  marks: Mark[];
  /** True when the note has a mark. */
  marked: boolean;
}

/** Reads a note text. A note that breaks a rule is still read: under `Unsorted/<id>.md` when it has no usable front matter or no valid path, with its other keys kept when the path is the problem. */
export function parseNote(content: string, id: string, metaName?: string): Note {
  const text = normalizeLineEnds(content.startsWith(UTF8_BOM) ? content.slice(1) : content);
  const read = readNoteText(text, id, { metaName });
  if (!read.ok) throw new Error("The note's bytes are not well-formed UTF-8.");
  const model = read.frontMatter;
  const titleValue = modelValue(model, "title");
  const frontTags = frontMatterTags(modelValue(model, "tags"));
  const properties = Object.fromEntries((model?.entries ?? []).filter((entry) => !isReservedKey(entry.key)).map((entry) => [entry.key, plainValue(entry.value)]));
  const copyOf = modelValue(model, CONFLICT_COPY_OF_KEY);
  // Two lists with two limits: at most 100 in the front matter and at most 1,000 in the body, all indexed.
  const tags = [...frontTags, ...indexedBodyTags(bodyTags(read.body).tags).filter((tag) => !frontTags.some((front) => sameTag(front, tag)))];
  return {
    path: read.shownPath,
    title: read.title,
    titleIsSet: titleValue !== undefined && titleValue.kind === "string" && titleValue.value === read.title,
    tags,
    frontTags,
    properties,
    body: read.body,
    content: text,
    saveCount: read.saveCount?.ok ? read.saveCount.value : null,
    conflictCopyOf: copyOf !== undefined && copyOf.kind === "string" ? copyOf.value : null,
    unsorted: read.shownPath === unsortedPath(id),
    metaDiffers: read.problems.includes("meta-path-mismatch"),
    problems: read.problems,
    marks: read.problems.filter((problem) => MARKING.has(problem)) as Mark[],
    marked: read.marked,
  };
}

const isReservedKey = (key: string): boolean => key === "path" || key === "title" || key === "tags" || isDxKey(key);

/**
 * True when two note texts are the same text. Every save writes its own save count, so
 * two devices that made the same edit differ in that one line and in nothing else: it
 * is left out. Anything else that differs, a character of the body, a comment or the
 * order of the keys, makes the texts different.
 */
export function sameNoteText(left: string, right: string): boolean {
  return withoutSaveCount(left) === withoutSaveCount(right);
}

/** A note text without the `dx-save-count` line of its front matter, when it has one. A body line is never touched. */
function withoutSaveCount(content: string): string {
  const split = splitNoteText(content);
  if (split.block === null || !readFrontMatter(split.block).ok) return content;
  const block = content.length - split.body.length;
  return `${content.slice(0, block).replace(/^dx-save-count:[^\n]*\n/m, "")}${split.body}`;
}

// What the commands save.

/**
 * The text `put` stores for a file. The path given on the command line is the note's path:
 * it was checked before (a valid path, in NFC). The file is the whole note text. With a
 * front matter it can read, the block is kept as it is (key order and comments too), the
 * save count is set, and the path key gets the command line's path: the file may spell the
 * path in another case or Unicode form, or may have no valid path at all, and each of
 * those gives way to the command line's, as a first save through an editor writes the path
 * in place of an old one (document, section 8). Only a valid path that is another path is
 * a mismatch. Without a front matter it can read, the file's text becomes the body of a
 * new one with `path`.
 */
export function preparePutText(fileText: string, path: string, saveCount: number): { content: string } | { mismatch: string } {
  const text = normalizeLineEnds(fileText.startsWith(UTF8_BOM) ? fileText.slice(1) : fileText);
  const split = splitNoteText(text);
  const read = split.block === null ? { ok: false as const } : readFrontMatter(split.block);
  if (!read.ok) return { content: serializeNote({ path, saveCount }, text) };
  const filed = modelValue(read.model, "path");
  if (filed !== undefined && filed.kind === "string" && isValidPath(filed.value).valid && !samePath(filed.value, path)) return { mismatch: filed.value };
  const doc = editableDocument(split.block);
  if (doc === null) return { content: serializeNote({ path, saveCount }, text) };
  setPathInPlace(doc, path);
  setValue(doc, SAVE_COUNT_KEY, saveCount);
  return { content: editedNote(doc, split.body) };
}

/** Writes the note's path into its front matter: the value of the `path` key where that key stands (its node stays, so a comment on the line stays too), or the key first when the block has none. */
function setPathInPlace(doc: Document, path: string): void {
  if (!isMap(doc.contents)) return;
  const map = doc.contents as YAML.YAMLMap;
  const pair = map.items.find((item) => isScalar(item.key) && item.key.value === "path");
  if (pair === undefined) map.items.unshift(new YAML.Pair(new Scalar("path"), path));
  else if (isScalar(pair.value)) {
    pair.value.value = path;
    pair.value.type = Scalar.PLAIN;
  } else pair.value = path;
}

// The line merge: document, section 9, "Conflicts".

/** The most lines a text may have to be merged line by line; a longer one is not merged. */
export const MERGE_MAX_LINES = 50_000;
/** The most cells of the table that finds the lines two texts share. Beyond it the texts are not merged: a copy is the safe answer. */
const MERGE_MAX_CELLS = 4_000_000;

export type NoteMerge = { merged: true; text: string } | { merged: false; reason: "too-long" | "too-complex" | "clash" | "not-a-note" | "too-large" };

/** A stretch of the base lines that one side replaced: lines `start` to `end` (the end not included) became `lines`. An insertion has `start === end`. */
interface Change {
  start: number;
  end: number;
  lines: string[];
}

/** The save-count line of a note's lines: where it is, and the count it names (null when it has another form). Null when the text has no front matter block or no such line in it. */
function saveCountLine(lines: readonly string[]): { index: number; count: number | null } | null {
  const blockEnd = lines[0] === OPEN_LINE ? lines.indexOf(OPEN_LINE, 1) : -1;
  for (let index = 1; index < blockEnd; index += 1) {
    if (!lines[index]!.startsWith(`${SAVE_COUNT_KEY}:`)) continue;
    const parsed = parseSaveCount(lines[index]!.slice(SAVE_COUNT_KEY.length + 1).trim());
    return { index, count: parsed.ok ? parsed.value : null };
  }
  return null;
}

/**
 * The changes that turn `base` into `side`, by their longest common subsequence of lines.
 * Null when the part of the two texts that differs is too large to compare.
 */
function changesFrom(base: readonly string[], side: readonly string[]): Change[] | null {
  // What is the same at both ends needs no table.
  let head = 0;
  while (head < base.length && head < side.length && base[head] === side[head]) head += 1;
  let tail = 0;
  while (tail < base.length - head && tail < side.length - head && base[base.length - 1 - tail] === side[side.length - 1 - tail]) tail += 1;
  const baseCount = base.length - head - tail;
  const sideCount = side.length - head - tail;
  if (baseCount === 0 && sideCount === 0) return [];
  if (baseCount === 0 || sideCount === 0) return [{ start: head, end: head + baseCount, lines: side.slice(head, head + sideCount) }];
  if (baseCount * sideCount > MERGE_MAX_CELLS) return null;

  // lengths[i * (sideCount + 1) + j]: the length of the longest common subsequence of what is left of the base from i and of the side from j.
  const widths = sideCount + 1;
  const lengths = new Int32Array((baseCount + 1) * widths);
  for (let i = baseCount - 1; i >= 0; i -= 1) {
    for (let j = sideCount - 1; j >= 0; j -= 1) {
      lengths[i * widths + j] = base[head + i] === side[head + j] ? lengths[(i + 1) * widths + j + 1] + 1 : Math.max(lengths[(i + 1) * widths + j], lengths[i * widths + j + 1]);
    }
  }
  // A walk along that subsequence: what is not on it, in a row, is one change.
  const changes: Change[] = [];
  let open: Change | null = null;
  let i = 0;
  let j = 0;
  while (i < baseCount || j < sideCount) {
    if (i < baseCount && j < sideCount && base[head + i] === side[head + j]) {
      if (open !== null) changes.push(open);
      open = null;
      i += 1;
      j += 1;
    } else if (j === sideCount || (i < baseCount && lengths[(i + 1) * widths + j] >= lengths[i * widths + j + 1])) {
      // A base line the side does not have.
      open ??= { start: head + i, end: head + i, lines: [] };
      i += 1;
      open.end = head + i;
    } else {
      // A line the side adds.
      open ??= { start: head + i, end: head + i, lines: [] };
      open.lines.push(side[head + j]!);
      j += 1;
    }
  }
  if (open !== null) changes.push(open);
  return changes;
}

const sameLines = (left: readonly string[], right: readonly string[]): boolean => left.length === right.length && left.every((line, index) => line === right[index]);

/**
 * Whether a change of one side and a change of the other cannot both be made: they share
 * base lines, one is inserted inside lines the other changed, or both are inserted at one
 * place. The same change made by both sides is no clash: it is made once.
 */
function clashes(left: Change, right: Change): boolean {
  if (left.start === right.start && left.end === right.end && sameLines(left.lines, right.lines)) return false;
  const insertion = left.start === left.end ? left : right.start === right.end ? right : null;
  if (insertion === null) return left.start < right.end && right.start < left.end;
  const other = insertion === left ? right : left;
  if (other.start === other.end) return insertion.start === other.start;
  return other.start < insertion.start && insertion.start < other.end;
}

/**
 * Merges two edits of one note line by line against the version both started from (the
 * format document, section 9). The save-count line is left out of all three texts, and
 * the merged text gets `dx-save-count: saveCount` where ours has it. Changes that touch
 * the same base lines, or that are both insertions at one place, are a clash, unless
 * they are the same change: then it counts once. A merged text that is not a note with a
 * valid path and that count is not a merge, nor is one whose container would be over the
 * limit for one item (rule 5: the size is computed before anything is sealed). Any `false`
 * means the caller makes a conflict copy.
 */
export function mergeNotes(base: string, ours: string, theirs: string, saveCount: number): NoteMerge {
  const baseLines = base.split("\n");
  const ourLines = ours.split("\n");
  const theirLines = theirs.split("\n");
  if (Math.max(baseLines.length, ourLines.length, theirLines.length) > MERGE_MAX_LINES) return { merged: false, reason: "too-long" };
  const ourCount = saveCountLine(ourLines);
  for (const lines of [baseLines, ourLines, theirLines]) {
    const at = saveCountLine(lines);
    if (at !== null) lines.splice(at.index, 1);
  }
  const ourChanges = changesFrom(baseLines, ourLines);
  const theirChanges = changesFrom(baseLines, theirLines);
  if (ourChanges === null || theirChanges === null) return { merged: false, reason: "too-complex" };
  for (const left of ourChanges) for (const right of theirChanges) if (clashes(left, right)) return { merged: false, reason: "clash" };

  // Each change once, the same one made by both sides included; from the start of the base on.
  const changes = [...ourChanges];
  for (const right of theirChanges) {
    if (!ourChanges.some((left) => left.start === right.start && left.end === right.end && sameLines(left.lines, right.lines))) changes.push(right);
  }
  changes.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: string[] = [];
  let at = 0;
  let next = 0;
  while (at < baseLines.length) {
    for (; changes[next]?.start === at && changes[next].end === at; next += 1) merged.push(...changes[next].lines);
    const change = changes[next];
    if (change !== undefined && change.start === at) {
      merged.push(...change.lines);
      at = change.end;
      next += 1;
      continue;
    }
    merged.push(baseLines[at]!);
    at += 1;
  }
  for (; next < changes.length; next += 1) merged.push(...changes[next].lines);

  // The count goes where ours has it, when that is still inside the front matter; else as the block's last key.
  if (merged[0] !== OPEN_LINE) return { merged: false, reason: "not-a-note" };
  const blockEnd = merged.indexOf(OPEN_LINE, 1);
  merged.splice(ourCount !== null && ourCount.index < blockEnd ? ourCount.index : blockEnd, 0, `${SAVE_COUNT_KEY}: ${saveCount}`);
  const text = merged.join("\n");
  const note = parseNote(text, "");
  if (note.unsorted || note.saveCount !== saveCount) return { merged: false, reason: "not-a-note" };
  if (containerBytes(utf8Length(text), noteMeta(note.path)) > ITEM_MAX_CONTAINER_BYTES) return { merged: false, reason: "too-large" };
  return { merged: true, text };
}

// Conflict copies: document, section 9.

const stampOf = (now: Date): string => {
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}-${two(now.getUTCMonth() + 1)}-${two(now.getUTCDate())} ${two(now.getUTCHours())}${two(now.getUTCMinutes())}${two(now.getUTCSeconds())} UTC`;
};

/**
 * The path of a conflict copy: `<name> (conflict copy <date> <time> UTC).md` from the
 * clock `date`; while a taken path equals a candidate after NFC and full case folding,
 * ` (conflict copy <date> <time> UTC 2)`, ` 3` and so on.
 */
export function conflictCopyPath(path: string, date: Date, taken: Taken = []): string {
  const stamp = stampOf(date);
  for (let n = 1; ; n += 1) {
    const candidate = withStemSuffix(path, ` (conflict copy ${stamp}${n === 1 ? "" : ` ${n}`})`);
    if (!isTaken(taken, candidate)) return candidate;
  }
}

/**
 * A conflict copy of a note (document, section 9): a new item with the local text, the
 * same tags and properties, `dx-conflict-copy-of` set to `originId` and a save count of
 * 1. Its path is `conflictCopyPath` from the clock `now`; while `isTaken` says a path is
 * taken, ` 2`, ` 3` and so on follow. A note that had a title gets ` (conflict copy)` at
 * its end. A long name or title is cut so the copy is still valid.
 */
export function conflictCopy(note: Note, originId: string, now: Date, isTaken: (path: string) => boolean): { path: string; content: string } {
  const { folder, name } = splitNotePath(note.path);
  const stamp = stampOf(now);
  const stemFor = (attempt: number): { path: string; suffix: string } => {
    const suffix = ` (conflict copy ${stamp}${attempt === 1 ? "" : ` ${attempt}`})`;
    // The last segment is at most 255 bytes and the whole path at most 1,024 code points.
    const roomForBytes = MAX_SEGMENT_BYTES - 3 - utf8Length(suffix);
    const roomForPoints = MAX_PATH_CODE_POINTS - folder.length - 1 - codePointCount(suffix) - 3;
    let points = Array.from(name);
    while (points.length > 1 && (utf8Length(points.join("")) > roomForBytes || points.length > roomForPoints)) points.pop();
    const stem = points.join("");
    return { path: folder === "" ? `${stem}${suffix}.md` : `${folder}/${stem}${suffix}.md`, suffix };
  };
  let copy = stemFor(1);
  for (let attempt = 2; isTaken(copy.path); attempt++) copy = stemFor(attempt);
  const path = copy.path;

  const split = splitNotePath(path); // the copy's own folder and name, for a title cut to the same length
  void split;
  const block = splitNoteText(note.content).block;
  const doc = note.unsorted ? null : editableDocument(block);
  if (doc === null) return { path, content: serializeNote({ path, saveCount: 1, conflictCopyOf: originId }, note.body) };
  setValue(doc, "path", path);
  if (note.titleIsSet) setValue(doc, "title", `${Array.from(note.title).slice(0, 255 - " (conflict copy)".length).join("")} (conflict copy)`);
  const tags = doc.get("tags", true);
  if (isSeq(tags)) tags.flow = true;
  setValue(doc, SAVE_COUNT_KEY, 1);
  setValue(doc, CONFLICT_COPY_OF_KEY, originId);
  writeOrder(doc);
  return { path, content: editedNote(doc, note.body) };
}

/** A format character (zero-width, bidirectional) as a visible escape, so a title, a tag or a line cannot hide one where it is shown. */
export function visibleEscapes(text: string): string {
  return text.replace(/\p{Cf}/gu, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`);
}
