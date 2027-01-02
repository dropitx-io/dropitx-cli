/**
 * The index of a vault: its live notes, decrypted, in memory only. It is built from the
 * cache with the account key, after a pull and the check, and is never written to disk.
 *
 * One record per accepted version of an item: its path, title, tags, properties, body,
 * revision and links. A version the check refused is never shown as the note, except one
 * kept aside for an item this machine has no version of its own for: that one is shown
 * under `Unsorted/<id>.md`, marked, so its text can be rescued. A note that cannot be
 * opened is skipped and counted, never a crash. Two live items with one path (the same
 * path after NFC and full case folding): the one with the higher seq is the note of that
 * path, the others are duplicates. A duplicate takes no part in a search or a backlink; it
 * still counts when a link is resolved, where two notes of one name make the link ambiguous.
 *
 * A note carries its marks (src/vault/format.ts): the problems of its own text, and the two
 * that need the whole vault, a path another live note has and a path that cannot exist
 * beside another note (rule 7). A note stays marked with what the state remembers of its
 * item: a refused, a replayed or a concurrent version on the server, or a return after a delete.
 *
 * A conflict copy that is never sent (the server refused its create, or it is too large to
 * sync) is kept as a note of this machine (the format
 * document, section 9: "keeps the copy as a note that is not pushed, and marks it"): it is
 * in the index at its path, marked, and can be read and saved again. It has no revision on
 * the server.
 */
import { type UnlockedAccount, openOwnerItem } from "../account-key.js";
import { b64urlDecode, utf8Decode } from "../crypto/index.js";
import type { ItemMeta } from "../crypto/index.js";
import { decodeStrictBase64 } from "../page-reader.js";
import { type VaultItem } from "./client.js";
import { type PendingChange, VaultCache } from "./cache.js";
import { type Mark, NOT_PUSHED_MARKS, type Note, type NoteLink, linksIn, parseNote, pathKey, pathMeetsRule7, prepareRule7Index, resolveLinkId, tagMatches, unsortedPath } from "./format.js";

/** A link of a note's body, and the note it resolves to (null: unresolved). */
export interface ResolvedLink extends NoteLink {
  to: string | null;
}

export interface NoteRecord extends Note {
  id: string;
  revision: number;
  seq: number;
  /** When the server last changed the item. */
  updatedAt: string;
  /** True when a live item with the same path has a higher seq: this one is a duplicate of that path. */
  duplicate: boolean;
  /** True when the check refused this version and kept it aside: this machine has no version of its own for the item, and the text shows under `Unsorted/<id>.md`. */
  refused: boolean;
  /** True for a conflict copy that is never sent (its create was refused, or it is too large to sync): it is kept as a note on this machine only (section 9). */
  kept?: true;
  links: ResolvedLink[];
}

/** Where a search found its query. `line` is set for a match in the body. */
export interface Match {
  field: "title" | "path" | "tags" | "body";
  line?: number;
  /** The title, the path, the tag, or the line of the body. */
  text: string;
}

export interface NoteMatch {
  note: NoteRecord;
  matches: Match[];
}

/** A link from one note to the note of a path. */
export interface Backlink {
  from: NoteRecord;
  line: number;
  /** The text of the line the link is on. */
  text: string;
}

export class VaultIndex {
  readonly byId: Map<string, NoteRecord>;
  /** The notes a search and a backlink list: not duplicates, by path. */
  private readonly listed: NoteRecord[];
  /** The live notes of one path, the one with the highest seq first. */
  private readonly byPath: Map<string, NoteRecord[]> = new Map();
  /** For each path, the links that resolve to the note of that path. */
  private readonly backlinksOf: Map<string, Backlink[]> = new Map();
  /** The links no note resolves to. */
  readonly unresolved: number;

  private constructor(
    /** Every live note that could be read. */
    readonly notes: NoteRecord[],
    /** Live items that could not be opened, or are not notes. */
    readonly unreadable: number,
  ) {
    this.byId = new Map(notes.map((note) => [note.id, note]));
    for (const note of notes) {
      const key = pathKey(note.path);
      const group = this.byPath.get(key);
      if (group) group.push(note);
      else this.byPath.set(key, [note]);
    }
    for (const group of this.byPath.values()) {
      group.sort((left, right) => right.seq - left.seq);
      for (let position = 1; position < group.length; position++) group[position].duplicate = true;
    }
    // The marks that need the whole vault (section 8): a note that cannot exist beside another (rule 7), and one whose path another live note has.
    const rule7 = prepareRule7Index(notes.map((note) => note.path));
    for (const note of notes) {
      note.marks = [...note.marks];
      if (!pathMeetsRule7(note.path, rule7)) note.marks.push("path-rule7");
      // Two live items with one path: both are marked, the note of the path too (section 8).
      if ((this.byPath.get(pathKey(note.path))?.length ?? 0) > 1) note.marks.push("duplicate-path");
      note.marked = note.marks.length > 0;
    }
    this.listed = notes.filter((note) => !note.duplicate).sort((left, right) => pathKey(left.path).localeCompare(pathKey(right.path)) || left.path.localeCompare(right.path));

    let unresolved = 0;
    for (const note of notes) note.links = linksIn(note.body).map((link) => ({ ...link, line: link.line + bodyOffset(note), to: resolveLinkId(link.target, notes) }));
    for (const note of this.listed) {
      const lines = note.content.split("\n");
      for (const link of note.links) {
        if (link.to === null) {
          unresolved += 1;
          continue;
        }
        const to = this.byId.get(link.to);
        // A note's link to itself is not a backlink.
        if (!to || to.id === note.id) continue;
        const key = pathKey(to.path);
        const links = this.backlinksOf.get(key);
        const backlink: Backlink = { from: note, line: link.line, text: lines[link.line - 1] ?? "" };
        if (links) links.push(backlink);
        else this.backlinksOf.set(key, [backlink]);
      }
    }
    this.unresolved = unresolved;
  }

  /** The index of notes that were read, with the number of those that could not be. */
  static of(notes: NoteRecord[], unreadable: number): VaultIndex {
    return new VaultIndex(notes, unreadable);
  }

  /** The note of a path: the live item with the highest seq, wherever the path differs in case or Unicode form. Null when no live note has it. */
  noteAt(path: string): NoteRecord | null {
    return this.byPath.get(pathKey(path))?.[0] ?? null;
  }

  hasPath(path: string): boolean {
    return this.byPath.has(pathKey(path));
  }

  /** The live notes that are not the note of their path. */
  duplicates(): NoteRecord[] {
    return this.notes.filter((note) => note.duplicate);
  }

  /** The links of one note's body, with the note each resolves to. */
  linksOf(id: string): ResolvedLink[] {
    return this.byId.get(id)?.links ?? [];
  }

  /**
   * The notes in which `query` is found, case-insensitively, in the title, the path, a
   * tag or the body, each once with a match for every place, by path. With `tag`, only
   * the notes that have that tag or one nested under it. An empty query lists them all
   * without matches.
   */
  find(query: string, opts: { tag?: string } = {}): NoteMatch[] {
    const needle = query.toLowerCase();
    return this.listed
      .filter((note) => opts.tag === undefined || note.tags.some((tag) => tagMatches(tag, opts.tag as string)))
      .map((note) => ({ note, matches: this.matchesOf(note, needle) }))
      .filter((found) => needle === "" || found.matches.length > 0);
  }

  /** `find` with at most `limit` notes; `truncated` is true when it left some out. */
  search(query: string, opts: { tag?: string; limit?: number } = {}): { results: NoteMatch[]; truncated: boolean } {
    const all = this.find(query, { tag: opts.tag });
    const limit = opts.limit ?? all.length;
    return { results: all.slice(0, limit), truncated: all.length > limit };
  }

  private matchesOf(note: NoteRecord, needle: string): Match[] {
    const matches: Match[] = [];
    if (needle === "") return matches;
    if (note.title.toLowerCase().includes(needle)) matches.push({ field: "title", text: note.title });
    if (note.path.toLowerCase().includes(needle)) matches.push({ field: "path", text: note.path });
    for (const tag of note.tags) if (tag.toLowerCase().includes(needle)) matches.push({ field: "tags", text: tag });
    const offset = bodyOffset(note);
    note.body.split("\n").forEach((text, index) => {
      if (text.toLowerCase().includes(needle)) matches.push({ field: "body", line: index + 1 + offset, text });
    });
    return matches;
  }

  /** The links to the note of a path, from the other notes, each with its line: none when no live note has the path, or when two do. */
  backlinks(path: string): Backlink[] {
    return this.backlinksOf.get(pathKey(path)) ?? [];
  }
}

/**
 * How many lines of a note's stored text come before its body. A line the index reports
 * counts the stored text, as `get` prints it, so the same number finds the line there.
 */
function bodyOffset(note: Note): number {
  return note.content.slice(0, note.content.length - note.body.length).split("\n").length - 1;
}

/**
 * The meta of a note's container, exactly as section 3 of the format document writes it.
 * Every container from the server is opened through this rule before it is trusted (the
 * check, a 409 body, a restore, the trash): a version whose meta is anything else
 * does not open as a note, and is refused like one that does not decrypt (section 9).
 * `v` is already enforced by the container's reader; it is named here as the rule names it.
 * The id of the meta has a rule of its own (`openNoteItem`): the wrong one is not a
 * refusal.
 */
export function isNoteMeta(meta: ItemMeta): boolean {
  return meta.v === 1 && meta.mime === "text/markdown" && meta.kind === "text";
}

/** A note's container once opened: the id its meta names, and its text read as a note (null when the text is not one). */
export interface OpenedNote {
  id: string | undefined;
  note: Note | null;
}

/**
 * Opens one note container with the account key; null when it does not open or its meta is
 * not a note's. The caller holds the id of the meta against the id the container came
 * under (section 3): for a container from the server only the same id will do.
 */
export async function openNoteItem(item: { id: string; blob: string; dek_wrapped: string }, account: UnlockedAccount): Promise<OpenedNote | null> {
  let opened;
  try {
    const container = decodeStrictBase64(item.blob);
    if (container === null) return null;
    opened = await openOwnerItem(container, b64urlDecode(item.dek_wrapped), account);
  } catch {
    // A container this key does not open: skipped and counted by the caller.
    return null;
  }
  if (!isNoteMeta(opened.meta)) return null;
  try {
    return { id: opened.meta.id, note: parseNote(utf8Decode(opened.plaintext), item.id, opened.meta.name) };
  } catch {
    // Text that is not UTF-8.
    return { id: opened.meta.id, note: null };
  }
}

/**
 * Reads a container this machine holds: an accepted or refused version, or a trash copy.
 * One without an id was saved by an older build and stays readable, so its text is never
 * lost; one with another note's id is not this note.
 */
export async function readStoredItem(item: { id: string; blob: string; dek_wrapped: string }, account: UnlockedAccount): Promise<Note | null> {
  const opened = await openNoteItem(item, account);
  return opened !== null && (opened.id === undefined || opened.id === item.id) ? opened.note : null;
}

/** Reads a container the server sent: it is the note only when its meta names the id it came under (section 9). */
export async function readServerItem(item: { id: string; blob: string; dek_wrapped: string }, account: UnlockedAccount): Promise<Note | null> {
  const opened = await openNoteItem(item, account);
  return opened !== null && opened.id === item.id ? opened.note : null;
}

/** A version this machine holds as the index shows it: the note, and the mark of one saved without its note id. */
async function readHeld(item: { id: string; blob: string; dek_wrapped: string }, account: UnlockedAccount): Promise<{ note: Note; marks: Mark[] } | null> {
  const opened = await openNoteItem(item, account);
  if (opened === null || opened.note === null || (opened.id !== undefined && opened.id !== item.id)) return null;
  return { note: opened.note, marks: opened.id === undefined ? ["saved-without-note-id"] : [] };
}

/**
 * Reads the cache into the index: every accepted version as the note at its path, then
 * every version kept aside under `Unsorted/<id>.md`, marked. What the server answered last
 * (`items/`) is not read here: it is not trusted until the check has accepted it.
 */
export async function buildIndex(cache: VaultCache, account: UnlockedAccount): Promise<VaultIndex> {
  const notes: NoteRecord[] = [];
  let unreadable = 0;
  // Section 9: the marks the state keeps for an item, from the day this machine met a refused, a replayed or a concurrent version of it, the note came back after a delete, an edit became a conflict copy, or a replace could not be sent.
  const remembered = cache.state().marks;
  const record = (item: VaultItem, note: Note, extra: readonly Mark[] = []): NoteRecord => ({ ...note, marks: [...note.marks, ...(remembered[item.id] ?? []), ...extra], id: item.id, revision: item.revision, seq: item.seq, updatedAt: item.updated_at, duplicate: false, refused: false, links: [] });
  for (const id of cache.acceptedIds()) {
    const item = cache.accepted(id);
    if (item === null) continue;
    const held = await readHeld(item, account);
    if (held === null) unreadable += 1;
    else notes.push(record(item, held.note, held.marks));
  }
  for (const id of cache.refusedIds()) {
    const item = cache.refused(id);
    if (item === null) continue;
    const held = await readHeld(item, account);
    if (held === null) unreadable += 1;
    else notes.push({ ...record(item, held.note, ["refused-version", ...held.marks]), path: unsortedPath(id), title: held.note.titleIsSet ? held.note.title : id, unsorted: true, refused: true });
  }
  const liveIds = new Set(notes.map((note) => note.id));
  for (const entry of cache.state().outbox) {
    const shown = liveIds.has(entry.id) ? [] : (remembered[entry.id] ?? []).filter((mark) => NOT_PUSHED_MARKS.includes(mark));
    if (entry.state === "kept") {
      const held = await readHeld(entry, account);
      if (held === null) unreadable += 1;
      // A kept copy has nothing on the server: revision 0 and a seq below any the server gives, so a live note of the same path is the note of that path.
      else notes.push({ ...held.note, marks: [...held.note.marks, ...shown, "kept-not-pushed", ...held.marks], id: entry.id, revision: 0, seq: -1, updatedAt: entry.sealed_at, duplicate: false, refused: false, kept: true, links: [] });
      continue;
    }
    // A new note (or copy) that is not pushed yet and carries a not-pushed mark stays visible on this machine (section 9).
    if (entry.base_revision === 0 && shown.length > 0) {
      const held = await readHeld(entry, account);
      if (held === null) unreadable += 1;
      else {
        liveIds.add(entry.id);
        notes.push({ ...held.note, marks: [...held.note.marks, ...shown, ...held.marks], id: entry.id, revision: 0, seq: -1, updatedAt: entry.sealed_at, duplicate: false, refused: false, links: [] });
      }
    }
  }
  return VaultIndex.of(notes, unreadable);
}
