/**
 * The local cache of a vault: what the server answered, as it answered it, and what this
 * machine made of it. Ciphertext only. No file name and no file content holds a path, a
 * title, a tag, note text or a vault name.
 *
 * - `items/<id>.json`: what the server answered last for an item, the API's `Item` JSON,
 *   or a tombstone's record. It is not trusted until the check has looked at it
 *   (`verifyUnlocked` in sync.ts).
 * - `accepted/<id>.json`: the last version of the item that passed the check, or that this
 *   machine pushed and the server accepted. Only these are shown and searched.
 * - `refused/<id>.json`: a version the check refused, kept aside for an item this machine
 *   has no version of its own for.
 * - `trash/<id>.json`: the last version this machine synced of a deleted item, kept for 30
 *   days, with the time of its tombstone.
 * - `state.json`: the cursor, the time of the last pull, the outbox (the writes this
 *   machine made that the server has not accepted yet, each sealed), the highest save count
 *   synced for each item, the last containers synced for each item, and the marks.
 *
 * New folders are 0700 and new files 0600. Every write goes to a temp file in the same
 * folder and is then renamed over its target, so a run that stops midway leaves either
 * the old file or the new one.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decodeStrictBase64 } from "../page-reader.js";
import { toVaultChange, type VaultChange, type VaultItem } from "./client.js";
import { isItemId, type Mark, STATE_MARKS } from "./format.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const STATE_FILE = "state.json";
const ITEMS = "items";
const ACCEPTED = "accepted";
const REFUSED = "refused";
const TRASH = "trash";
const WRAPPED_KEY = /^[A-Za-z0-9_-]{80}$/;
const STANDARD_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** A failure of the local cache. Its message says what to do about it. */
export class CacheError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CacheError";
  }
}

/** A local change the server has not accepted yet. Sealed, so ciphertext only. */
export interface PendingChange {
  /** The item id this change was written for. */
  id: string;
  /**
   * The revision the change is sent with. Of a pending edit, the revision it is based on (0 for a new
   * note). Of one that puts a deleted note back, the revision of its tombstone.
   */
  base_revision: number;
  dek_wrapped: string;
  /** Standard base64 of the container. */
  blob: string;
  sealed_at: string;
  /**
   * `pending`: to send as it is. `restore`: the note was deleted on another device, and
   * sending the text on the tombstone's revision puts it back under its own id. `conflict`: the server
   * has another live version, and the push makes the local text a conflict copy. `kept`: a conflict copy that is never sent, because its create was refused (another note is
   * under that id) or because it is too large to sync; it stays on this machine.
   */
  state: "pending" | "conflict" | "restore" | "kept";
  /**
   * Why a kept entry is kept. `too-large`: a conflict copy whose container would be over the
   * limit for one item. Only a kept entry has it.
   */
  kept_because?: "too-large";
  /** True when the entry is a conflict copy. Which note it is a copy of, and its path, are inside the sealed container: nothing here is plain text. */
  is_copy?: true;
  /**
   * The SHA-256 of the container whose text this copy holds, when the check made the copy
   * of a version the server held (a concurrent edit, section 9). Only a copy has it.
   */
  copy_of?: string;
  /** The save count of the sealed version as its front matter has it, null when it has none. Read when the entry is staged, so a push records the count without a key. */
  save_count: number | null;
  /**
   * The SHA-256 of each refused container this entry answers: it puts this machine's version
   * back over them, and each is answered once.
   */
  answers?: string[];
  /**
   * The version the edit started from, when that is the accepted one at staging: it tells an
   * edit from a conflict when the server hands a container back. Sealed, like the entry.
   */
  base_blob?: string;
  base_dek_wrapped?: string;
}

export interface VaultState {
  v: 1;
  vault_id: string;
  cursor: number;
  pulled_at: string | null;
  outbox: PendingChange[];
  /** For each item id, the highest save count among the versions this machine synced: pulled and accepted, or pushed and accepted. */
  counts: Record<string, number>;
  /**
   * For each item id, the SHA-256 of the last containers this machine synced for it: the one
   * that has the highest count, the ones this machine pushed and the server took, the refused
   * ones it answered, and the one it had before a delete. At most CONTAINERS_KEPT of them:
   * when the list is full, the oldest goes. A container of the list that the server hands
   * back is a replay (format document, section 9).
   */
  containers: Record<string, string[]>;
  /** For each item id, the marks of section 9 that outlive a command: names from STATE_MARKS. */
  marks: Record<string, Mark[]>;
  /**
   * The item ids a live version arrived for while this machine held the item as a
   * tombstone: the last synced state on this machine for it was a tombstone, so the check
   * marks the note "back after a delete" when it takes that version (section 9). Each
   * leaves the list when the check takes a version of it, or when a push of this machine's
   * makes the item live. Absent when there are none, and in a state file written before this field.
   */
  cameBack?: string[];
}

/** The most containers the state remembers for one item (format document, section 9: at least the last 128). */
export const CONTAINERS_KEPT = 128;

/**
 * A list of containers with the given ones at its end, each once, keeping the last
 * CONTAINERS_KEPT: when the list is full, the oldest goes.
 */
export function withContainer(hashes: readonly string[] | undefined, ...added: readonly string[]): string[] {
  const next = [...(hashes ?? [])];
  for (const hash of added) if (!next.includes(hash)) next.push(hash);
  return next.length > CONTAINERS_KEPT ? next.slice(next.length - CONTAINERS_KEPT) : next;
}

/** A deleted note as the trash keeps it: the last version this machine synced for the item, and when the server deleted it. Ciphertext only. */
export interface TrashEntry {
  item: VaultItem;
  deletedAt: string;
}

/** An item as the cache holds it: a live one in full, or a tombstone's record. */
export type CachedItem = { kind: "live"; item: VaultItem } | { kind: "deleted"; id: string; revision: number; seq: number };

/** The revision of a cached item: 0 when the cache holds none. */
export function cachedRevision(item: CachedItem | null): number {
  if (item === null) return 0;
  return item.kind === "live" ? item.item.revision : item.revision;
}

/** The seq of a cached item: -1 when the cache holds none, lower than any the server gives. */
export function cachedSeq(item: CachedItem | null): number {
  if (item === null) return -1;
  return item.kind === "live" ? item.item.seq : item.seq;
}

/** The SHA-256 of the container a stored version holds, or null when its blob is not base64. */
export function containerSha256(item: { blob: string }): string | null {
  const container = decodeStrictBase64(item.blob);
  return container === null ? null : createHash("sha256").update(container).digest("hex");
}

/** Where every vault's cache lives, under the home folder, resolved on every call (as config.ts resolves its file). */
export function vaultsRoot(): string {
  return join(homedir(), ".dropitx", "vaults");
}

/** The folder of one vault's cache. Nothing but a vault id becomes a folder name. */
export function vaultDir(vaultId: string): string {
  return new VaultCache(vaultId).dir;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown): value is string => typeof value === "string";
const notAnEntry = (): Error => new Error("not an outbox entry");

/** An outbox entry from JSON: every field, or an error. A lost entry would lose a note the server never saw. */
function toPendingChange(raw: unknown): PendingChange {
  if (!isObject(raw) || !isText(raw.id) || !isItemId(raw.id) || !isCount(raw.base_revision)) throw notAnEntry();
  if (!isText(raw.dek_wrapped) || !WRAPPED_KEY.test(raw.dek_wrapped)) throw notAnEntry();
  if (!isText(raw.blob) || raw.blob === "" || raw.blob.length % 4 !== 0 || !STANDARD_BASE64.test(raw.blob)) throw notAnEntry();
  if (!isText(raw.sealed_at) || (raw.state !== "pending" && raw.state !== "conflict" && raw.state !== "restore" && raw.state !== "kept")) throw notAnEntry();
  if (!(raw.save_count === null || (isCount(raw.save_count) && raw.save_count >= 1))) throw notAnEntry();
  if (raw.kept_because !== undefined && (raw.state !== "kept" || raw.kept_because !== "too-large")) throw notAnEntry();
  if (raw.is_copy !== undefined && raw.is_copy !== true) throw notAnEntry();
  if (raw.copy_of !== undefined && (raw.is_copy !== true || !isText(raw.copy_of) || !SHA256.test(raw.copy_of))) throw notAnEntry();
  const answers = raw.answers;
  if (answers !== undefined && (!Array.isArray(answers) || !answers.every((hash) => isText(hash) && SHA256.test(hash)))) throw notAnEntry();
  if ((raw.base_blob === undefined) !== (raw.base_dek_wrapped === undefined)) throw notAnEntry();
  if (raw.base_blob !== undefined && (!isText(raw.base_blob) || raw.base_blob === "" || raw.base_blob.length % 4 !== 0 || !STANDARD_BASE64.test(raw.base_blob))) throw notAnEntry();
  if (raw.base_dek_wrapped !== undefined && (!isText(raw.base_dek_wrapped) || !WRAPPED_KEY.test(raw.base_dek_wrapped))) throw notAnEntry();
  const entry: PendingChange = { id: raw.id, base_revision: raw.base_revision, dek_wrapped: raw.dek_wrapped, blob: raw.blob, sealed_at: raw.sealed_at, state: raw.state, save_count: raw.save_count };
  if (answers !== undefined) entry.answers = answers as string[];
  if (raw.kept_because === "too-large") entry.kept_because = raw.kept_because;
  if (raw.is_copy === true) entry.is_copy = true;
  if (raw.copy_of !== undefined) entry.copy_of = raw.copy_of;
  if (raw.base_blob !== undefined && raw.base_dek_wrapped !== undefined) {
    entry.base_blob = raw.base_blob;
    entry.base_dek_wrapped = raw.base_dek_wrapped;
  }
  return entry;
}

/** `counts` from JSON: an item id and a whole number of 1 or more each. Absent reads as empty. */
function toCounts(raw: unknown): Record<string, number> {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new Error("shape");
  const counts: Record<string, number> = {};
  for (const [id, count] of Object.entries(raw)) {
    if (!isItemId(id) || !isCount(count) || count < 1) throw new Error("shape");
    counts[id] = count;
  }
  return counts;
}

/** `containers` from JSON: an item id and a list of SHA-256 each, of which the last CONTAINERS_KEPT are kept. Absent reads as empty. */
function toHashes(raw: unknown): Record<string, string[]> {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new Error("shape");
  const lists: Record<string, string[]> = {};
  for (const [id, hashes] of Object.entries(raw)) {
    if (!isItemId(id) || !Array.isArray(hashes) || !hashes.every((hash) => isText(hash) && SHA256.test(hash))) throw new Error("shape");
    lists[id] = (hashes as string[]).slice(-CONTAINERS_KEPT);
  }
  return lists;
}

/** `marks` from JSON: an item id and a list of the marks of section 9 each. Absent reads as empty. */
function toMarks(raw: unknown): Record<string, Mark[]> {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new Error("shape");
  const marks: Record<string, Mark[]> = {};
  for (const [id, names] of Object.entries(raw)) {
    if (!isItemId(id) || !Array.isArray(names) || !names.every((name) => isText(name) && STATE_MARKS.includes(name as Mark))) throw new Error("shape");
    marks[id] = names as Mark[];
  }
  return marks;
}

/** `came_back` from JSON: item ids, each once. Absent reads as none. */
function toCameBack(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((id) => isText(id) && isItemId(id)) || new Set(raw).size !== raw.length) throw new Error("shape");
  return raw as string[];
}

/** A list of item ids without `id`: none left reads as undefined. */
export function withoutId(ids: readonly string[] | undefined, id: string): string[] | undefined {
  const rest = ids?.filter((one) => one !== id) ?? [];
  return rest.length === 0 ? undefined : rest;
}

/** Writes a file whole: into a temp file in the same folder, then renamed over the target. A failed write leaves the target as it was. */
function writeFileAtomic(target: string, data: string): void {
  const tmp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: FILE_MODE, flag: "wx" });
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file is not there to remove.
    }
    throw error;
  }
}

export class VaultCache {
  /** The folder of this vault's cache. Nothing is made until the first write. */
  readonly dir: string;

  constructor(
    readonly vaultId: string,
    readonly root: string = vaultsRoot(),
  ) {
    if (!isItemId(vaultId)) throw new CacheError("That is not a vault id.");
    this.dir = join(root, vaultId);
  }

  /** The file of an item in one of the folders. Nothing but an item id becomes a file name. */
  private file(folder: string, id: string): string {
    if (!isItemId(id)) throw new CacheError("That is not an item id.");
    return join(this.dir, folder, `${id}.json`);
  }

  /**
   * The state, before the first pull: cursor 0, no pull time, an empty outbox. Only a file
   * that is not there reads as that. One that is there and cannot be read is an error: it
   * may hold the writes this machine staged, so it is never read as empty, and nothing is
   * ever written over it.
   */
  state(): VaultState {
    const file = join(this.dir, STATE_FILE);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (isMissing(error)) return { v: 1, vault_id: this.vaultId, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
      throw new CacheError(`The local state of this vault cannot be read: ${file} (${errorCode(error)}). Nothing was changed. The writes this machine staged wait in that file, so do not delete it: make it readable, then run the command again.`);
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isObject(raw) || raw.v !== 1 || raw.vault_id !== this.vaultId || !isCount(raw.cursor)) throw new Error("shape");
      if (!(raw.pulled_at === null || isText(raw.pulled_at)) || !Array.isArray(raw.outbox)) throw new Error("shape");
      const cameBack = toCameBack(raw.came_back);
      const state: VaultState = { v: 1, vault_id: this.vaultId, cursor: raw.cursor, pulled_at: raw.pulled_at, outbox: raw.outbox.map(toPendingChange), counts: toCounts(raw.counts), containers: toHashes(raw.containers), marks: toMarks(raw.marks) };
      if (cameBack !== undefined) state.cameBack = cameBack;
      return state;
    } catch {
      throw new CacheError(`The local state of this vault cannot be read: ${file}.`);
    }
  }

  saveState(state: VaultState): void {
    if (state.vault_id !== this.vaultId) throw new CacheError("That state belongs to another vault.");
    let outbox: PendingChange[];
    try {
      outbox = state.outbox.map(toPendingChange);
    } catch {
      throw new CacheError("The outbox has an entry that cannot be stored.");
    }
    let counts: Record<string, number>;
    let containers: Record<string, string[]>;
    let marks: Record<string, Mark[]>;
    let cameBack: string[] | undefined;
    try {
      counts = toCounts(state.counts);
      containers = toHashes(state.containers);
      marks = toMarks(state.marks);
      cameBack = toCameBack(state.cameBack === undefined ? undefined : [...state.cameBack]);
    } catch {
      throw new CacheError("The counts, the containers, the marks or the items that came back of this vault cannot be stored.");
    }
    mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
    const json = JSON.stringify({ v: 1, vault_id: state.vault_id, cursor: state.cursor, pulled_at: state.pulled_at, outbox, counts, containers, marks, ...(cameBack === undefined || cameBack.length === 0 ? {} : { came_back: cameBack }) });
    writeFileAtomic(join(this.dir, STATE_FILE), json);
  }

  /** Stores an item as the server answered it: a live one in full, a tombstone as its record. */
  saveItem(change: VaultChange): void {
    const record = change.deleted ? { id: change.id, revision: change.revision, seq: change.seq, deleted: true } : change;
    mkdirSync(join(this.dir, ITEMS), { recursive: true, mode: DIR_MODE });
    writeFileAtomic(this.file(ITEMS, change.id), JSON.stringify(record));
  }

  /** Forgets what the server answered last for an item: it said it holds no row for the id (404 item_not_found). */
  removeItem(id: string): void {
    this.remove(ITEMS, id);
  }

  /** An item of the cache, or null when it has none. */
  item(id: string): CachedItem | null {
    return readJson(this.file(ITEMS, id), (raw) => {
      if (isObject(raw) && raw.deleted === true) {
        if (raw.id !== id || !isCount(raw.revision) || !isCount(raw.seq)) throw new Error("shape");
        return { kind: "deleted", id, revision: raw.revision, seq: raw.seq };
      }
      return { kind: "live", item: toVersion(raw) };
    }, `The cached copy of item ${id} cannot be read`);
  }

  /** The ids of every item the cache holds an answer for. */
  itemIds(): string[] {
    return this.ids(ITEMS);
  }

  /** The last version of the item that passed the check, or that this machine pushed and the server accepted. */
  accepted(id: string): VaultItem | null {
    return readJson(this.file(ACCEPTED, id), toVersion, `The accepted version of item ${id} cannot be read`);
  }

  saveAccepted(item: VaultItem): void {
    this.writeVersion(ACCEPTED, item);
  }

  removeAccepted(id: string): void {
    this.remove(ACCEPTED, id);
  }

  acceptedIds(): string[] {
    return this.ids(ACCEPTED);
  }

  /** A version the check refused, kept aside for an item this machine has no version of its own for. */
  refused(id: string): VaultItem | null {
    return readJson(this.file(REFUSED, id), toVersion, `The refused version of item ${id} cannot be read`);
  }

  saveRefused(item: VaultItem): void {
    this.writeVersion(REFUSED, item);
  }

  removeRefused(id: string): void {
    this.remove(REFUSED, id);
  }

  refusedIds(): string[] {
    return this.ids(REFUSED);
  }

  /** The last version of a deleted item, as the trash keeps it; null when there is none. */
  trash(id: string): TrashEntry | null {
    return readJson(this.file(TRASH, id), (raw) => {
      if (!isObject(raw) || !isText(raw.deleted_at) || Number.isNaN(Date.parse(raw.deleted_at))) throw new Error("shape");
      return { item: toVersion(raw.item), deletedAt: raw.deleted_at };
    }, `The trash entry for item ${id} cannot be read`);
  }

  /** Keeps a deleted item's last version. An entry for the same item is replaced: the trash keeps the last container. */
  saveTrash(entry: TrashEntry): void {
    mkdirSync(join(this.dir, TRASH), { recursive: true, mode: DIR_MODE });
    writeFileAtomic(this.file(TRASH, entry.item.id), JSON.stringify({ item: entry.item, deleted_at: entry.deletedAt }));
  }

  removeTrash(id: string): void {
    this.remove(TRASH, id);
  }

  trashIds(): string[] {
    return this.ids(TRASH);
  }

  private writeVersion(folder: string, item: VaultItem): void {
    mkdirSync(join(this.dir, folder), { recursive: true, mode: DIR_MODE });
    writeFileAtomic(this.file(folder, item.id), JSON.stringify(item));
  }

  private remove(folder: string, id: string): void {
    try {
      unlinkSync(this.file(folder, id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** The item ids the files of one folder are named after; a file with another name is left out. A folder that is not there yet holds none; one that cannot be read is an error, never an empty list. */
  private ids(folder: string): string[] {
    const dir = join(this.dir, folder);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw new CacheError(`A folder of this vault's cache cannot be read: ${dir} (${errorCode(error)}). Nothing was changed: make it readable, then run the command again.`);
    }
    return names.filter((name) => name.endsWith(".json") && isItemId(name.slice(0, -5))).map((name) => name.slice(0, -5)).sort();
  }
}

/** A stored version from JSON: a live item in the API's shape. A tombstone is not a version. */
function toVersion(raw: unknown): VaultItem {
  const change = toVaultChange(raw);
  if (change.deleted) throw new Error("tombstone");
  return change;
}

/** A read error that says only that the file is not there (or the folder it is in). */
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** The system's own code of a read error (EACCES, EISDIR, ...): it says what is wrong, and it is never a path, a title or text of a note. */
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";

/** Reads a JSON file of the cache: null when there is none, a value through `read`, or a CacheError that says which file. */
function readJson<T>(file: string, read: (raw: unknown) => T, problem: string): T | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw new CacheError(`${problem}: ${file} (${errorCode(error)}).`);
  }
  try {
    return read(JSON.parse(text));
  } catch {
    throw new CacheError(`${problem}: ${file}.`);
  }
}
