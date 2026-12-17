/**
 * The index of a vault: its live notes, decrypted, in memory only. It is built from the
 * cache with the account key, after a pull, and is never written to disk.
 *
 * One record per note: its path, title, tags, properties, body and revision. A note
 * that cannot be opened is skipped and counted, never a crash. Two live items with one
 * path (the same path after NFC and lower-casing): the one with the higher seq is the
 * note of that path, the others are duplicates.
 */
import { type UnlockedAccount, openOwnerItem } from "../account-key.js";
import { b64urlDecode, utf8Decode } from "../crypto/index.js";
import { decodeStrictBase64 } from "../page-reader.js";
import { VaultCache } from "./cache.js";
import { type Note, parseNote, pathKey } from "./format.js";

export interface NoteRecord extends Note {
  id: string;
  revision: number;
  seq: number;
  /** When the server last changed the item. */
  updatedAt: string;
  /** True when a live item with the same path has a higher seq: this one is a duplicate of that path. */
  duplicate: boolean;
}

export class VaultIndex {
  readonly byId: Map<string, NoteRecord>;
  /** The live notes of one path, the one with the highest seq first. */
  private readonly byPath: Map<string, NoteRecord[]>;

  private constructor(
    /** Every live note that could be read. */
    readonly notes: NoteRecord[],
    /** Live items that could not be opened, or are not notes. */
    readonly unreadable: number,
  ) {
    this.byId = new Map(notes.map((note) => [note.id, note]));
    this.byPath = new Map();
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
}

/** Opens one stored item with the account key and reads it as a note; null when it cannot be opened or is not text. */
export async function readStoredItem(item: { id: string; blob: string; dek_wrapped: string }, account: UnlockedAccount): Promise<Note | null> {
  try {
    const container = decodeStrictBase64(item.blob);
    if (container === null) return null;
    const opened = await openOwnerItem(container, b64urlDecode(item.dek_wrapped), account);
    if (opened.meta.kind !== "text") return null;
    return parseNote(utf8Decode(opened.plaintext), item.id);
  } catch {
    // A container this key does not open, or text that is not UTF-8: skipped and counted by the caller.
    return null;
  }
}

/** Reads every live item of the cache into the index. Tombstones are not notes. */
export async function buildIndex(cache: VaultCache, account: UnlockedAccount): Promise<VaultIndex> {
  const notes: NoteRecord[] = [];
  let unreadable = 0;
  for (const id of cache.itemIds()) {
    const cached = cache.item(id);
    if (cached?.kind !== "live") continue;
    const note = await readStoredItem(cached.item, account);
    if (note === null) unreadable += 1;
    else notes.push({ ...note, id, revision: cached.item.revision, seq: cached.item.seq, updatedAt: cached.item.updated_at, duplicate: false });
  }
  return VaultIndex.of(notes, unreadable);
}
