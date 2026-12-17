/**
 * The vault item format, version 1: everything in this package that depends on the web
 * app's `docs/vault-item-format.md` (dropitx-io/dropitx, PR #51 at be28f2c). When that
 * document changes, this module and its fixtures (tests/vault/format.test.ts) change
 * and nothing else does.
 *
 * One vault item is one note. Its container meta names the note's path, and its text is
 * Markdown with a YAML front matter block: `path`, `title` and `tags` are the format's
 * keys, the `dx-` keys belong to it too, and every other key is a property the user set.
 * The front matter is read with a YAML parser under the core schema and is never
 * evaluated. A note that breaks a rule is still the user's text: it is opened under
 * `Unsorted/<id>.md` and marked, never refused.
 */
import { randomUUID } from "node:crypto";
import YAML from "yaml";
import { type ItemMeta, validateItemMeta } from "../crypto/index.js";
import { CASE_FOLDS } from "./casefold.generated.js";

type Document = YAML.Document;
type ParsedDocument = YAML.Document.Parsed;
type VisitKey = number | "key" | "value" | null;
const { Document: YamlDocument, Scalar, isMap, isSeq, parseDocument, visit } = YAML;

const UTF8 = new TextEncoder();
const utf8Length = (text: string): number => UTF8.encode(text).length;
const codePointCount = (text: string): number => Array.from(text).length;

/** Full case folding (CaseFolding.txt, statuses C and F): how the format decides "the same path" and "the same tag". */
export function foldCase(text: string): string {
  return Array.from(text, (point) => CASE_FOLDS[point] ?? point.toLowerCase()).join("");
}

/** The characters no path, title or vault name may hold: control, format (zero-width, bidirectional), a lone surrogate, a line or paragraph separator. */
const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** A noncharacter: U+FDD0 to U+FDEF, and U+FFFE or U+FFFF of any plane. */
const isNoncharacter = (point: number): boolean => (point >= 0xfdd0 && point <= 0xfdef) || (point & 0xfffe) === 0xfffe;

/** Why a string cannot be a path, a title or a vault name, for its characters alone; null when it can. */
function unsafeCharacterProblem(text: string): string | null {
  if (UNSAFE_CHARACTER.test(text)) return "a control, format or separator character";
  for (const point of text) if (isNoncharacter(point.codePointAt(0) ?? 0)) return "a noncharacter";
  return null;
}

// --- Ids (document, section 2)

const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A new item id: UUID version 4 from a secure random source, lowercase with hyphens. It is never derived from the note. */
export function newItemId(): string {
  return randomUUID();
}

/** True for an id in the shape the server accepts. Nothing else is ever a file name in the cache. */
export function isItemId(id: string): boolean {
  return ITEM_ID.test(id);
}

// --- The container (document, section 3)

/** The largest container the API stores for one item (413 item_too_large above it). */
export const ITEM_MAX_CONTAINER_BYTES = 10 * 1024 * 1024;
const CHUNK_BYTES = 1048576;

/** The meta of a note: its path as the name, always Markdown, always text. */
export function noteMeta(path: string): ItemMeta {
  return validateItemMeta({ v: 1, name: path, mime: "text/markdown", kind: "text" });
}

/**
 * The length of the container that holds `textBytes` of note text with `meta`: a 16-byte
 * header, then chunks that each carry their text and 32 bytes of length, IV and tag. A
 * client computes it before it encrypts and refuses the save over the API's cap.
 */
export function containerBytes(textBytes: number, meta: ItemMeta): number {
  const plainLen = 4 + utf8Length(JSON.stringify(meta)) + textBytes;
  return 16 + plainLen + 32 * Math.max(1, Math.ceil(plainLen / CHUNK_BYTES));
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

/** Why a vault name cannot be stored, or null when it can: 1 to 100 code points, NFC, no line break and no control character, no whitespace at the ends. */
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

// --- The path (document, section 5)

const MAX_PATH_CODE_POINTS = 1024;
const MAX_SEGMENT_BYTES = 255;
/** Control characters, and the characters that break a link, Markdown or a file name on Windows. */
const PATH_FORBIDDEN = /[\u0000-\u001F\u007F\\:*?"<>|#\[\]^]/;
const END_WHITESPACE = /^\s|\s$/u;
/** Windows cannot create a file with one of these names, nor with one of them before the first dot (`nul.x.md`). */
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

/** Why a path is not a valid note path, in a sentence, or null when it is valid. */
export function notePathProblem(path: string): string | null {
  if (path === "") return "The path is empty.";
  if (codePointCount(path) > MAX_PATH_CODE_POINTS) return `The path is over ${MAX_PATH_CODE_POINTS} characters.`;
  if (path.startsWith("/") || path.endsWith("/")) return "The path has a / at its start or at its end.";
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "") return "The path has an empty segment.";
    if (segment.normalize("NFC") !== segment) return "A part of the path is not in Unicode form C.";
    if (utf8Length(segment) > MAX_SEGMENT_BYTES) return `A part of the path is over ${MAX_SEGMENT_BYTES} bytes.`;
    if (END_WHITESPACE.test(segment)) return "A part of the path has whitespace at one of its ends.";
    if (segment.startsWith(".")) return "A part of the path starts with a dot.";
    if (PATH_FORBIDDEN.test(segment)) return "A part of the path has a character that is not allowed in a path.";
    const unsafe = unsafeCharacterProblem(segment);
    if (unsafe !== null) return `A part of the path has ${unsafe} in it.`;
  }
  const last = segments.at(-1)!;
  const name = last.slice(0, -3);
  if (!last.endsWith(".md") || name === "") return "The path does not end in .md after a name.";
  if (WINDOWS_DEVICE_NAMES.has(name.toLowerCase()) || WINDOWS_DEVICE_NAMES.has(name.split(".", 1)[0]!.toLowerCase())) {
    return "The name of the note is one Windows cannot create as a file.";
  }
  return null;
}

/**
 * The live note that makes `path` impossible (document, section 5, rule 7), or null: a
 * note is a file, so `a.md` and `a.md/b.md` cannot both exist. A note at the path
 * itself is not a collision: that is the note a save replaces.
 */
export function pathCollision(path: string, livePaths: readonly string[]): string | null {
  const key = pathKey(path);
  const folders = new Set<string>();
  let folder = "";
  for (const segment of path.split("/").slice(0, -1)) {
    folder = folder === "" ? segment : `${folder}/${segment}`;
    folders.add(pathKey(folder));
  }
  for (const live of livePaths) {
    const liveKey = pathKey(live);
    if (folders.has(liveKey) || liveKey.startsWith(`${key}/`)) return live;
  }
  return null;
}

export function isNotePath(path: string): boolean {
  return notePathProblem(path) === null;
}

/** The key two paths share when they are the same path: NFC, then full case folding. */
export function pathKey(path: string): string {
  return foldCase(path.normalize("NFC"));
}

/** True when the two paths are the same path: equal after NFC and after full case folding. */
export function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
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

/** Where a note is filed when its text has no usable path (document, section 8). */
export const UNSORTED_FOLDER = "Unsorted";
export const unsortedPath = (id: string): string => `${UNSORTED_FOLDER}/${id}.md`;

// --- Title and tags (document, section 6)

const MAX_TITLE_CODE_POINTS = 255;
/** Line breaks of any kind: the title is on one line. */
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/u;

/**
 * The title when the front matter `title` is a valid one, else null: a string of at most
 * 255 code points, on one line, no whitespace at its ends, and no control, format,
 * separator or noncharacter in it.
 */
export function validTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const count = codePointCount(value);
  if (count === 0 || count > MAX_TITLE_CODE_POINTS || LINE_BREAK.test(value) || END_WHITESPACE.test(value)) return null;
  return unsafeCharacterProblem(value) === null ? value : null;
}

const TAG_CHARACTERS = /^[\p{L}\p{M}\p{Nd}_/-]+$/u;
const MAX_TAG_CODE_POINTS = 100;
/** The most tags a note's list keeps. */
export const MAX_TAGS = 100;

/** True for a valid tag: 1 to 100 code points in NFC, letters, digits, combining marks, `_`, `-` and `/`, one character that is not a digit, and no empty part. */
export function isTag(tag: string): boolean {
  if (tag === "" || codePointCount(tag) > MAX_TAG_CODE_POINTS) return false;
  if (tag.normalize("NFC") !== tag || !TAG_CHARACTERS.test(tag)) return false;
  if (!/[\p{L}\p{M}_/-]/u.test(tag)) return false;
  return !(tag.startsWith("/") || tag.endsWith("/") || tag.includes("//"));
}

const tagKey = (tag: string): string => foldCase(tag.normalize("NFC"));

/** The valid tags of a list, each once after NFC and lower-casing, in the order they first appear, at most MAX_TAGS of them. */
export function normalizeTags(tags: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (typeof tag !== "string" || !isTag(tag) || seen.has(tagKey(tag))) continue;
    seen.add(tagKey(tag));
    out.push(tag);
    if (out.length === MAX_TAGS) break;
  }
  return out;
}

/** True when a search for `filter` finds `tag`: the same tag, or one nested under it (`project/alpha` is under `project`). */
export function tagMatches(tag: string, filter: string): boolean {
  const wanted = tagKey(filter);
  const key = tagKey(tag);
  return key === wanted || key.startsWith(`${wanted}/`);
}

// --- Links and body tags (document, sections 6 and 7)

export interface Link {
  /** The text between `[[` and the first `|` or `#`, without the whitespace at its ends. */
  target: string;
  /** The line of the body the link is on, from 1. */
  line: number;
}

/**
 * The lines of the body with their code blanked out (the same length, the same line
 * breaks): a fenced block as a whole, and each inline code span. A `[[` or a `#` there
 * is not a link or a tag.
 */
function blankCode(body: string): string {
  let fence: { char: string; length: number } | null = null;
  const blank = (text: string): string => " ".repeat(text.length);
  const fenceOf = (line: string) => /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
  const lines = body.split("\n").map((raw) => {
    const marks = fenceOf(raw);
    if (fence) {
      // A fence closes with the same character, at least as long, and nothing after it.
      if (marks && marks[1][0] === fence.char && marks[1].length >= fence.length && marks[2].trim() === "") fence = null;
      return blank(raw);
    }
    if (marks) {
      fence = { char: marks[1][0], length: marks[1].length };
      return blank(raw);
    }
    return blankInlineCode(raw);
  });
  return lines.join("\n");
}

/** One line with its inline code spans blanked: a run of backticks closes with a run of exactly the same length. */
function blankInlineCode(line: string): string {
  let out = "";
  let i = 0;
  const runAt = (at: number): number => {
    let end = at;
    while (line[end] === "`") end += 1;
    return end - at;
  };
  while (i < line.length) {
    const tick = line.indexOf("`", i);
    if (tick < 0) {
      out += line.slice(i);
      break;
    }
    const run = runAt(tick);
    let close = -1;
    for (let j = tick + run; j < line.length; ) {
      const length = line[j] === "`" ? runAt(j) : 0;
      if (length === run) {
        close = j;
        break;
      }
      j += Math.max(1, length);
    }
    if (close < 0) {
      out += line.slice(i, tick + run);
      i = tick + run;
      continue;
    }
    out += `${line.slice(i, tick)}${" ".repeat(close + run - tick)}`;
    i = close + run;
  }
  return out;
}

/** The most code points a link target may have; a longer one is text. */
export const LINK_TARGET_MAX = 1024;

/**
 * The `[[links]]` of a body, each with its line. An embed `![[...]]` counts as a link.
 * A link ends at the first `]]`. An odd number of backslashes right before `[[` turns
 * the link off, as in CommonMark; an even number leaves it on. At most BODY_INDEX_MAX
 * links are read.
 */
export function linksIn(body: string): Link[] {
  const links: Link[] = [];
  const lines = blankCode(body).split("\n");
  for (let index = 0; index < lines.length && links.length < BODY_INDEX_MAX; index++) {
    for (const match of lines[index]!.matchAll(/(\\*)\[\[([^\]\n]*?)\]\]/g)) {
      if (match[1]!.length % 2 === 1) continue;
      const target = match[2]!.split(/[|#]/, 1)[0]!.trim();
      if (target !== "" && codePointCount(target) <= LINK_TARGET_MAX) links.push({ target, line: index + 1 });
      if (links.length === BODY_INDEX_MAX) break;
    }
  }
  return links;
}

/**
 * The note a link target points to, by the document's steps, stopping at the first that
 * matches: the path without `.md`; the same after NFC and lower-casing; when the target
 * has no `/`, the file name; the same after NFC and lower-casing. Null when no live note
 * matches, or when two do: the link is unresolved and never guessed at.
 */
export function resolveLink(target: string, live: ReadonlyArray<{ id: string; path: string }>): string | null {
  const bare = target.endsWith(".md") ? target.slice(0, -3) : target;
  const withoutMd = (path: string): string => path.slice(0, -3);
  const steps: ((note: { id: string; path: string }) => boolean)[] = [
    (note) => withoutMd(note.path) === bare,
    (note) => pathKey(withoutMd(note.path)) === pathKey(bare),
  ];
  if (!bare.includes("/")) {
    steps.push((note) => fileNameOf(note.path) === bare, (note) => pathKey(fileNameOf(note.path)) === pathKey(bare));
  }
  for (const matches of steps.map((step) => live.filter(step))) {
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) return null;
  }
  return null;
}

/** The most body tags, and the most links, the index reads from one note. The rest stay text. */
export const BODY_INDEX_MAX = 1000;

/** The `#tags` of a body: a `#` at the start of a line or right after whitespace, and only outside code. Only valid tags are read, at most BODY_INDEX_MAX of them. */
export function bodyTags(body: string): string[] {
  const tags: string[] = [];
  const run = /^[\p{L}\p{M}\p{Nd}_/-]+/u;
  for (const line of blankCode(body).split("\n")) {
    for (const match of line.matchAll(/(^|\s)#/g)) {
      const found = run.exec(line.slice(match.index! + match[1].length + 1))?.[0];
      if (found && isTag(found)) tags.push(found);
      if (tags.length === BODY_INDEX_MAX) return tags;
    }
  }
  return tags;
}

// --- The front matter (document, sections 4 and 8)

/** The front matter block is at most this many bytes: its end is looked for within them, and the parser is handed no more. */
export const FRONT_MATTER_MAX_BYTES = 65536;
/** A value nested deeper than this many levels makes the block one that could not be read. */
const MAX_NESTING = 32;

/** How deep the collections of a document nest: the top level is 0. */
function nestingDepth(node: unknown, soFar: number): number {
  if (isSeq(node)) return node.items.reduce<number>((deepest, item) => Math.max(deepest, nestingDepth(item, soFar + 1)), soFar);
  if (isMap(node)) return node.items.reduce<number>((deepest, pair) => Math.max(deepest, nestingDepth(pair.value, soFar + 1)), soFar);
  return soFar;
}

/** The format's keys. `dx-` keys belong to the format; the other keys are the user's properties. */
export const SAVE_COUNT_KEY = "dx-save-count";
export const CONFLICT_COPY_OF_KEY = "dx-conflict-copy-of";
export const isDxKey = (key: string): boolean => key.startsWith("dx-");

/**
 * How the front matter is read: YAML 1.2 with the core schema only, a key once, no tag
 * the schema does not know. `logLevel: "silent"` because the library would otherwise
 * print an unresolved tag to stderr, and a tag is the user's text.
 */
const YAML_OPTIONS: YAML.ParseOptions & YAML.DocumentOptions & YAML.SchemaOptions = {
  schema: "core",
  uniqueKeys: true,
  customTags: [],
  logLevel: "silent",
  prettyErrors: false,
};
/** The tags the core schema has (`!!str`, `!!int`, `!!float`, `!!null`, `!!bool`). A node with any other explicit tag is outside it. */
const CORE_SCHEMA_TAGS = new Set(["tag:yaml.org,2002:str", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float", "tag:yaml.org,2002:null", "tag:yaml.org,2002:bool"]);
type FrontMatter =
  | { kind: "mapping"; doc: ParsedDocument; data: Record<string, unknown>; body: string }
  | { kind: "unreadable"; body: string }
  | { kind: "none"; body: string };

/**
 * True when the document breaks the core-schema rule (document, section 4): an anchor or
 * an alias anywhere, or an explicit tag the core schema does not have. The library sets a
 * node's tag only when the text names one, so this is exact; and it resolves `!!timestamp`
 * and the like without a word, so its own warnings are not enough to catch them.
 */
function breaksSchema(node: unknown): boolean {
  let found = false;
  const bad = (tag: string | undefined, anchor: string | undefined): symbol | undefined => {
    if ((tag !== undefined && !CORE_SCHEMA_TAGS.has(tag)) || anchor) {
      found = true;
      return visit.BREAK;
    }
    return undefined;
  };
  visit(node as YAML.Node, {
    Alias: () => bad(undefined, "alias"),
    Scalar: (_key: VisitKey, scalar: YAML.Scalar) => bad(scalar.tag, scalar.anchor),
    Seq: (_key: VisitKey, seq: YAML.YAMLSeq) => bad(seq.tag, seq.anchor),
    Map: (_key: VisitKey, map: YAML.YAMLMap) => bad(map.tag, map.anchor),
  });
  return found;
}

/**
 * The front matter of a note text, or why there is none to read: the block starts at
 * byte 0 with a line `---` and ends with the next one; over FRONT_MATTER_MAX_BYTES
 * bytes it is not read.
 */
function readFrontMatter(text: string): FrontMatter {
  const lines = text.split("\n");
  const isFence = (line: string): boolean => line === "---" || line === "---\r";
  if (!isFence(lines[0] ?? "")) return { kind: "none", body: text };
  const closing = lines.findIndex((line, index) => index > 0 && isFence(line));
  // No end: the whole text is the body.
  if (closing < 0) return { kind: "unreadable", body: text };
  const body = lines.slice(closing + 1).join("\n");
  // Over its size: nothing of it reaches the parser, and the body alone is read.
  if (utf8Length(lines.slice(0, closing + 1).join("\n")) > FRONT_MATTER_MAX_BYTES) return { kind: "unreadable", body };
  let doc: ParsedDocument;
  try {
    doc = parseDocument(lines.slice(1, closing).join("\n"), YAML_OPTIONS);
  } catch {
    return { kind: "unreadable", body };
  }
  if (doc.errors.length > 0 || doc.warnings.length > 0 || !isMap(doc.contents) || breaksSchema(doc.contents) || nestingDepth(doc.contents, 0) > MAX_NESTING) {
    return { kind: "unreadable", body };
  }
  return { kind: "mapping", doc, data: doc.toJS() as Record<string, unknown>, body };
}

/**
 * Every string that is not plain is written double-quoted (document, section 4): the
 * library picks single quotes for a string that holds double quotes, and a block for
 * one with line breaks. A node without a style is left to the writer, which uses plain
 * when YAML reads the string back as that same string and double quotes otherwise.
 */
function doubleQuoteStrings(doc: Document): void {
  visit(doc, {
    Scalar: (_key: VisitKey, scalar: YAML.Scalar) => {
      if (typeof scalar.value !== "string" || scalar.type === Scalar.PLAIN) return;
      // What the writer would make of it on its own: a string that needs quoting it
      // writes double-quoted already, but one with line breaks becomes a block, and one
      // with double quotes in it single-quoted.
      const first = YAML.stringify(scalar.value).trimStart()[0];
      if (scalar.type !== undefined || first === "'" || first === "|" || first === ">") scalar.type = Scalar.QUOTE_DOUBLE;
    },
  });
}

/** A document as the text of a front matter block, with its body after it. `tags` is written `[a, b]`, without spaces inside the brackets. */
function writeFrontMatter(doc: Document, body: string): string {
  doubleQuoteStrings(doc);
  return `---\n${doc.toString({ lineWidth: 0 }).replace(/^tags: \[ (.*) \]$/m, "tags: [$1]") }---\n${body}`;
}

/** One string as YAML: plain when YAML reads it back as that same string, double-quoted otherwise. */
function scalarText(value: string): string {
  const doc = new YamlDocument(value);
  doubleQuoteStrings(doc);
  return doc.toString({ lineWidth: 0 }).replace(/\n$/, "");
}

/** One property as the lines of a block mapping: `key: value`, a nested value indented under it. */
function propertyText(key: string, value: unknown): string {
  const doc = new YamlDocument(Object.fromEntries([[key, value]]));
  doubleQuoteStrings(doc);
  return doc.toString({ lineWidth: 0 });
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
 * A note text: the front matter a client writes (document, section 4: a block mapping,
 * one key per line, `path`, then `title` and `tags` when they are set, then the `dx-`
 * keys, then the properties in their order), then the body. CRLF and a lone CR in the
 * body become LF; nothing else in it changes.
 */
export function serializeNote(parts: NoteParts, body: string): string {
  const lines = ["---", `path: ${scalarText(parts.path)}`];
  if (parts.title) lines.push(`title: ${scalarText(parts.title)}`);
  if (parts.tags && parts.tags.length > 0) lines.push(`tags: [${parts.tags.join(", ")}]`);
  if (parts.saveCount !== undefined && parts.saveCount !== null) lines.push(`${SAVE_COUNT_KEY}: ${parts.saveCount}`);
  if (parts.conflictCopyOf) lines.push(`${CONFLICT_COPY_OF_KEY}: ${scalarText(parts.conflictCopyOf)}`);
  for (const [key, value] of Object.entries(parts.properties ?? {})) lines.push(...propertyText(key, value).replace(/\n$/, "").split("\n"));
  return `${lines.join("\n")}\n---\n${normalizeLineEnds(body)}`;
}

/** The bytes the properties take as YAML, for a caller that limits them. */
export function propertiesYamlBytes(properties: Record<string, unknown>): number {
  return utf8Length(YAML.stringify(Object.fromEntries(Object.entries(properties))).replace(/\n$/, ""));
}

/** The text as a client saves it: a byte order mark at byte 0 dropped, CRLF and a lone CR turned into LF. Nothing else changes. */
export function normalizeLineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

// --- A note as it is read

/** A note as the index, the commands and the tools see it. The text is in memory only. */
export interface Note {
  /** The path the note is filed under: its front matter `path`, or `Unsorted/<id>.md`. */
  path: string;
  /** The title: the front matter `title`, or the last segment of the path without `.md`. */
  title: string;
  /** True when the title came from the front matter. */
  titleIsSet: boolean;
  /** The tags of the front matter and of the body, each once; a tag that is not valid is left out. */
  tags: string[];
  /** The valid tags of the front matter alone: what a client writes back when it saves the note with the same tags. */
  frontTags: string[];
  /** Every front matter key that is not one of the format's. */
  properties: Record<string, unknown>;
  /** The text after the front matter; the whole text for a note without one. */
  body: string;
  /** The stored text, as it is. */
  content: string;
  /** `dx-save-count` when it is a whole number of 1 or more. */
  saveCount: number | null;
  /** `dx-conflict-copy-of`: the id of the item this note is a conflict copy of. */
  conflictCopyOf: string | null;
  /** True when the note has no front matter it can use, or no valid path: it is filed under `Unsorted/`. */
  unsorted: boolean;
  /** True when the path in the container's meta is not the front matter's path. The front matter wins; the note is marked. */
  metaDiffers: boolean;
}

function validSaveCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

/**
 * Reads a note text. A note that breaks a rule is still read (document, section 8): with
 * no usable front matter or no valid path it is body text under `Unsorted/<id>.md`, with
 * no title, tags or properties; a missing or invalid title falls back to the file name;
 * a tag that is not valid is left out.
 */
export function parseNote(content: string, id: string, metaName?: string): Note {
  const front = readFrontMatter(content);
  if (front.kind !== "mapping") {
    const body = front.body;
    const path = unsortedPath(id);
    return {
      path,
      title: fileNameOf(path),
      titleIsSet: false,
      tags: normalizeTags(bodyTags(body)),
      frontTags: [],
      properties: {},
      body,
      content,
      saveCount: null,
      conflictCopyOf: null,
      unsorted: true,
      metaDiffers: false,
    };
  }
  // A path that is missing or not valid files the note under Unsorted; its other keys stay.
  const pathOk = typeof front.data.path === "string" && isNotePath(front.data.path);
  const path = pathOk ? (front.data.path as string) : unsortedPath(id);
  const title = validTitle(front.data.title);
  const frontTags = normalizeTags(typeof front.data.tags === "string" ? [front.data.tags] : Array.isArray(front.data.tags) ? front.data.tags : []);
  const properties = Object.fromEntries(Object.entries(front.data).filter(([key]) => key !== "path" && key !== "title" && key !== "tags" && !isDxKey(key)));
  return {
    path,
    title: title ?? fileNameOf(path),
    titleIsSet: title !== null,
    tags: normalizeTags([...frontTags, ...bodyTags(front.body)]),
    frontTags,
    properties,
    body: front.body,
    content,
    saveCount: validSaveCount(front.data[SAVE_COUNT_KEY]),
    conflictCopyOf: typeof front.data[CONFLICT_COPY_OF_KEY] === "string" ? front.data[CONFLICT_COPY_OF_KEY] : null,
    unsorted: !pathOk,
    metaDiffers: pathOk && metaName !== undefined && metaName !== path,
  };
}

/**
 * True when two note texts are the same text. Every save writes its own save count, so
 * two devices that made the same edit differ in that one line and in nothing else: it
 * is left out of the comparison. Anything else that differs, a character of the body, a
 * comment or the order of the keys, makes the texts different.
 */
export function sameNoteText(left: string, right: string): boolean {
  return withoutSaveCount(left) === withoutSaveCount(right);
}

/** A note text without the `dx-save-count` line of its front matter, when it has one. A body line is never touched. */
function withoutSaveCount(content: string): string {
  const front = readFrontMatter(content);
  if (front.kind !== "mapping") return content;
  const block = content.length - front.body.length;
  return `${content.slice(0, block).replace(/^dx-save-count:[^\n]*\n/m, "")}${front.body}`;
}

// --- What the commands save

/**
 * The text `put` stores for a file. The file is the whole note text: with a front matter
 * it keeps it as it is (key order and comments too) and only sets the save count; the
 * path in the file may differ from `path` in case or Unicode form only, and is a
 * mismatch otherwise. Without a usable front matter the file's text becomes the body of
 * a new one with `path`.
 */
export function preparePutText(fileText: string, path: string, saveCount: number): { content: string } | { mismatch: string } {
  const text = normalizeLineEnds(fileText.startsWith("\uFEFF") ? fileText.slice(1) : fileText);
  const front = readFrontMatter(text);
  if (front.kind !== "mapping" || typeof front.data.path !== "string") return { content: serializeNote({ path, saveCount }, text) };
  if (!samePath(front.data.path, path)) return { mismatch: front.data.path };
  setValue(front.doc, SAVE_COUNT_KEY, saveCount);
  return { content: writeFrontMatter(front.doc, front.body) };
}

// --- Conflict copies (document, section 9)

/** The key of a pair as text: a node's value, or the string the library keeps when `set` adds a new key. */
const keyText = (pair: YAML.Pair): string => {
  if (typeof pair.key === "string") return pair.key;
  return pair.key instanceof Scalar && typeof pair.key.value === "string" ? pair.key.value : "";
};

/** Sets `key` in the document's mapping. The key is always a node afterwards, whoever reads the pairs. */
function setValue(doc: Document, key: string, value: unknown): void {
  doc.set(key, value);
  if (!isMap(doc.contents)) return;
  for (const pair of (doc.contents as YAML.YAMLMap).items) {
    if (typeof pair.key === "string" && pair.key === key) pair.key = new Scalar(key);
  }
}

/** The key order a client writes: path, title, tags, the `dx-` keys, then the user's properties. */
function writeOrder(doc: Document): void {
  if (!isMap(doc.contents)) return;
  const map = doc.contents as YAML.YAMLMap;
  const keyOf = keyText;
  const rank = (key: string): number => (key === "path" ? 0 : key === "title" ? 1 : key === "tags" ? 2 : isDxKey(key) ? 3 : 4);
  map.items.sort((left, right) => rank(keyOf(left)) - rank(keyOf(right)));
}

function stampOf(now: Date): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}-${two(now.getUTCMonth() + 1)}-${two(now.getUTCDate())} ${two(now.getUTCHours())}${two(now.getUTCMinutes())}${two(now.getUTCSeconds())}`;
}

/**
 * A conflict copy of a note (document, section 9): a new item with the local text, the
 * same tags and properties, `dx-conflict-copy-of` set to `originId` and a save count of
 * 1. Its path is `<name> (conflict copy <date> <time> UTC).md` from the clock `now`, in
 * UTC; while `isTaken` says a path is taken, ` 2`, ` 3` and so on follow `UTC`. A note
 * that had a title gets ` (conflict copy)` at its end. A long name or title is cut so
 * the copy is still valid.
 */
export function conflictCopy(note: Note, originId: string, now: Date, isTaken: (path: string) => boolean): { path: string; content: string } {
  const { folder, name } = splitNotePath(note.path);
  const stamp = stampOf(now);
  const stemFor = (attempt: number): { path: string; stem: string } => {
    const suffix = ` (conflict copy ${stamp} UTC)${attempt > 1 ? ` ${attempt}` : ""}`;
    // The last segment is at most 255 bytes and the whole path at most 1,024 code points.
    const roomForBytes = MAX_SEGMENT_BYTES - 3 - utf8Length(suffix);
    const roomForPoints = MAX_PATH_CODE_POINTS - folder.length - 1 - codePointCount(suffix) - 3;
    let points = Array.from(name);
    while (points.length > 1 && (utf8Length(points.join("")) > roomForBytes || points.length > roomForPoints)) points.pop();
    const stem = points.join("");
    return { path: folder === "" ? `${stem}${suffix}.md` : `${folder}/${stem}${suffix}.md`, stem };
  };
  let copy = stemFor(1);
  for (let attempt = 2; isTaken(copy.path); attempt++) copy = stemFor(attempt);
  const path = copy.path;

  const front = note.unsorted ? null : readFrontMatter(note.content);
  if (front === null || front.kind !== "mapping") return { path, content: serializeNote({ path, saveCount: 1, conflictCopyOf: originId }, note.body) };
  setValue(front.doc, "path", path);
  if (note.titleIsSet) setValue(front.doc, "title", Array.from(note.title).slice(0, MAX_TITLE_CODE_POINTS - " (conflict copy)".length).join("") + " (conflict copy)");
  const tags = front.doc.get("tags", true);
  if (isSeq(tags)) tags.flow = true;
  setValue(front.doc, SAVE_COUNT_KEY, 1);
  setValue(front.doc, CONFLICT_COPY_OF_KEY, originId);
  writeOrder(front.doc);
  return { path, content: writeFrontMatter(front.doc, front.body) };
}

/** A format character (zero-width, bidirectional) as a visible escape, so a title, a tag or a line cannot hide one where it is shown. */
export function visibleEscapes(text: string): string {
  return text.replace(/\p{Cf}/gu, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`);
}
