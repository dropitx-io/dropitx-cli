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
 * - `trash/<id>/<sha256>.json`: the copies the trash keeps of an item, one per container:
 *   the last version this machine synced before a tombstone, and the last version it
 *   synced when a version from the server took the note with another text. Each with the
 *   day it came and why; each stays 30 days from that day. A vault keeps at most 1,000
 *   copies and 1 GiB of them. (`trash/<id>.json`, from before copies were kept apart, is
 *   still read.)
 * - `state.json`: the cursor, the time of the last pull, the outbox (the writes this
 *   machine made that the server has not accepted yet, each sealed), the highest save count
 *   synced for each item, the last containers synced for each item, the marks, and the
 *   items a live version arrived for over a tombstone.
 *
 * New folders are 0700 and new files 0600. Every write goes to a temp file in the same
 * folder and is then renamed over its target, so a run that stops midway leaves either
 * the old file or the new one.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decodeStrictBase64 } from "../page-reader.js";
import { toVaultChange, type VaultChange, type VaultItem } from "./client.js";
import { ITEM_MAX_CONTAINER_BYTES, isItemId, type Mark, STATE_MARKS } from "./format.js";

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
  /**
   * The container's meta names the item's id (format document, section 3). An entry an
   * older build staged has no such flag: it is sealed again before it is sent.
   */
  has_id?: true;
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
  /**
   * The version of the state file. This version writes 2: a state file an older CLI cannot
   * read (its reader takes 1 only), so a note never loses its mark to one. Version 1 is
   * still read: a machine can move here from an older CLI.
   */
  v: 1 | 2;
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
  /**
   * ISO timestamp from a 429 `Retry-After` header (section 9): no write is sent for this vault
   * until this time, across runs. Cleared once the time passes. Absent when none is active.
   */
  writeHoldUntil?: string;
  /**
   * Item ids whose change from the server could not be carried out (e.g. trash full or failed
   * trash write), mapped to the ISO timestamp when each first started waiting (section 9,
   * "Deletes"): each run re-reads up to 100 items via `GET /items/{id}`, oldest waiting first.
   */
  refetch?: Record<string, string>;
}

/** The most containers the state remembers for one item (format document, section 9: at least the last 128). */
export const CONTAINERS_KEPT = 128;
/** Maximum number of items re-read from the server in one run (section 9, "Deletes"). */
export const REFETCH_MAX_PER_RUN = 100;

/**
 * A list of containers with the given ones at its end, each once, keeping the last
 * CONTAINERS_KEPT: when the list is full, the oldest goes.
 */
export function withContainer(hashes: readonly string[] | undefined, ...added: readonly string[]): string[] {
  const next = [...(hashes ?? [])];
  for (const hash of added) if (!next.includes(hash)) next.push(hash);
  return next.length > CONTAINERS_KEPT ? next.slice(next.length - CONTAINERS_KEPT) : next;
}

/**
 * A copy the trash keeps, as ciphertext: a version of an item, the day it came to the trash
 * on this machine, and why. It stays 30 days from that day.
 */
export interface TrashCopy {
  item: VaultItem;
  /** When the copy came to the trash on this device: its 30 days count from this time. */
  cameAt: string;
  /**
   * `delete`: the last version this machine synced of the item before a tombstone.
   * `replaced`: the last version it synced when a version from the server took the note
   * with another text.
   */
  why: "delete" | "replaced";
}

/** What adding a copy to the trash answered (format document, section 9, "Deletes"). */
export type TrashAnswer = "written" | "there" | "failed";

/** The most the trash of one vault keeps (format document, section 9, "Deletes"): at most 1,000 copies and at most 1 GiB. */
export const TRASH_MAX_COPIES = 1_000;
export const TRASH_MAX_BYTES = 1024 * 1024 * 1024;
export interface TrashLimits {
  copies: number;
  bytes: number;
}
const TRASH_LIMITS: TrashLimits = { copies: TRASH_MAX_COPIES, bytes: TRASH_MAX_BYTES };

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

/** The bytes of the container a stored item holds, from the length of its base64 blob: no container is decoded for it. */
const containerBytesOf = (item: { blob: string }): number => Math.floor((item.blob.length * 3) / 4) - (item.blob.endsWith("==") ? 2 : item.blob.endsWith("=") ? 1 : 0);

/** A copy of the trash from the JSON of `trash/<id>/<sha256>.json`: a version, the day it came, and why. */
function toTrashCopy(raw: unknown): TrashCopy {
  if (!isObject(raw) || !isText(raw.came_at) || Number.isNaN(Date.parse(raw.came_at)) || (raw.why !== "delete" && raw.why !== "replaced")) throw new Error("shape");
  return { item: toVersion(raw.item), cameAt: raw.came_at, why: raw.why };
}

/** A copy as a trash made before copies were kept apart holds it (`trash/<id>.json`): the copy of a delete, with the day given, which is the day of the file. */
function toOldTrashCopy(raw: unknown, cameAt: string): TrashCopy {
  if (!isObject(raw) || !isText(raw.deleted_at) || Number.isNaN(Date.parse(raw.deleted_at))) throw new Error("shape");
  return { item: toVersion(raw.item), cameAt, why: "delete" };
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
  if (raw.has_id !== undefined && raw.has_id !== true) throw notAnEntry();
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
  if (raw.has_id === true) entry.has_id = true;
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

/** `write_hold_until` from JSON: an ISO timestamp string, or absent. */
function toWriteHoldUntil(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (!isText(raw) || Number.isNaN(Date.parse(raw))) throw new Error("shape");
  return raw;
}

/** `refetch` from JSON: item id -> ISO timestamp string, or absent. */
function toRefetch(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) throw new Error("shape");
  const map: Record<string, string> = {};
  for (const [id, since] of Object.entries(raw)) {
    if (!isItemId(id) || !isText(since) || Number.isNaN(Date.parse(since))) throw new Error("shape");
    map[id] = since;
  }
  return Object.keys(map).length === 0 ? undefined : map;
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
  /** How many copies the trash holds and how many bytes they take: counted the first time a run asks, and forgotten at each change. */
  private trashUsage: { copies: number; bytes: number } | null = null;
  /** The lines about files of the trash that a run skipped, each once: the command shows them. */
  private skippedFiles: string[] = [];
  /** The paths already said: a file is said once, whatever counts the trash again. */
  private saidPaths = new Set<string>();

  constructor(
    readonly vaultId: string,
    readonly root: string = vaultsRoot(),
    /** The bounds of the trash: the format's own, unless a test names smaller ones. */
    readonly trashLimits: TrashLimits = TRASH_LIMITS,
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
      if (isMissing(error)) return { v: 2, vault_id: this.vaultId, cursor: 0, pulled_at: null, outbox: [], counts: {}, containers: {}, marks: {} };
      throw new CacheError(`The local state of this vault cannot be read: ${file} (${errorCode(error)}). Nothing was changed. The writes this machine staged wait in that file, so do not delete it: make it readable, then run the command again.`);
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isObject(raw) || (raw.v !== 1 && raw.v !== 2) || raw.vault_id !== this.vaultId || !isCount(raw.cursor)) throw new Error("shape");
      if (!(raw.pulled_at === null || isText(raw.pulled_at)) || !Array.isArray(raw.outbox)) throw new Error("shape");
      const cameBack = toCameBack(raw.came_back);
      const writeHoldUntil = toWriteHoldUntil(raw.write_hold_until);
      const refetch = toRefetch(raw.refetch);
      const state: VaultState = { v: raw.v, vault_id: this.vaultId, cursor: raw.cursor, pulled_at: raw.pulled_at, outbox: raw.outbox.map(toPendingChange), counts: toCounts(raw.counts), containers: toHashes(raw.containers), marks: toMarks(raw.marks) };
      if (cameBack !== undefined) state.cameBack = cameBack;
      if (writeHoldUntil !== undefined) state.writeHoldUntil = writeHoldUntil;
      if (refetch !== undefined) state.refetch = refetch;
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
    let writeHoldUntil: string | undefined;
    let refetch: Record<string, string> | undefined;
    try {
      counts = toCounts(state.counts);
      containers = toHashes(state.containers);
      marks = toMarks(state.marks);
      cameBack = toCameBack(state.cameBack === undefined ? undefined : [...state.cameBack]);
      writeHoldUntil = toWriteHoldUntil(state.writeHoldUntil);
      refetch = toRefetch(state.refetch === undefined ? undefined : { ...state.refetch });
    } catch {
      throw new CacheError("The counts, the containers, the marks or the items that came back of this vault cannot be stored.");
    }
    mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
    const json = JSON.stringify({
      v: 2,
      vault_id: state.vault_id,
      cursor: state.cursor,
      pulled_at: state.pulled_at,
      outbox,
      counts,
      containers,
      marks,
      ...(cameBack === undefined || cameBack.length === 0 ? {} : { came_back: cameBack }),
      ...(writeHoldUntil === undefined ? {} : { write_hold_until: writeHoldUntil }),
      ...(refetch === undefined ? {} : { refetch }),
    });
    writeFileAtomic(join(this.dir, STATE_FILE), json);
  }

  /**
   * The lines about files of the trash that this run skipped: a file that is not a copy,
   * a copy that cannot be read. Each is skipped with one line, and nothing stops: the
   * trash of a vault in use holds what it holds. The lines are taken, so a command says
   * each once.
   */
  takeSkippedFiles(): string[] {
    const said = this.skippedFiles;
    this.skippedFiles = [];
    return said;
  }

  /** Remembers one line about a file of the trash that was skipped, once per file. */
  private skip(line: string, path: string): void {
    if (this.saidPaths.has(path)) return;
    this.saidPaths.add(path);
    this.skippedFiles.push(line);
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

  /**
   * The trash is looked at itself before any path under it is used. Every path under
   * `trash/` goes through it: when it is a symbolic link, nothing under it may be read,
   * listed, written or deleted, and the refusal is the one sentence every link in the
   * cache gets. Answers the folder of the trash.
   */
  private trashRoot(): string {
    const root = join(this.dir, TRASH);
    kindOf(root);
    return root;
  }

  /**
   * What a path of the trash holds, for the question "is this a copy?": `file` when it is
   * a regular file that shares nothing with another name, `folder` for a folder, null when
   * it is not there. A file whose `nlink` is over 1 is a hard link, to a file that may live
   * outside the vault; a copy the CLI writes always has `nlink` 1, so it is not a copy. It
   * is skipped with one line: nothing is read through it, and a copy that must be written
   * at its path removes the name first.
   */
  private trashEntryKind(path: string): "file" | "folder" | null {
    const stats = statsOf(path);
    if (stats === null) return null;
    if (stats.isSymbolicLink()) throw linkRefusal(path);
    if (stats.isFile() && stats.nlink > 1) {
      this.skip(`Skipped a copy of the trash that is a hard link: ${path}.`, path);
      return null;
    }
    return stats.isDirectory() ? "folder" : "file";
  }

  /** Removes the name of a file of the trash that shares its file with another name, so a copy written next at that path is a file of its own. */
  private unlinkSharedName(path: string): void {
    const stats = statsOf(path);
    if (stats !== null && !stats.isSymbolicLink() && stats.isFile() && stats.nlink > 1) unlinkSync(path);
  }

  /**
   * Every copy the trash holds for the item, the one that came first first; none when it
   * holds none. A file of the trash that is not a readable copy is skipped with one line,
   * and nothing is read through a link.
   */
  trashCopies(id: string): TrashCopy[] {
    const root = this.trashRoot();
    const old = this.oldCopy(id);
    const copies: TrashCopy[] = old === null ? [] : [old];
    const dir = join(root, id);
    if (this.trashEntryKind(dir) === "folder") {
      for (const name of listed(dir)) {
        if (!name.endsWith(".json")) continue;
        if (this.trashEntryKind(join(dir, name)) !== "file") continue;
        const file = join(dir, name);
        let copy: TrashCopy | null = null;
        try {
          copy = readJson(file, toTrashCopy, `The trash copy for item ${id} cannot be read`);
        } catch (error) {
          if (!(error instanceof CacheError)) throw error;
          this.skip(`Skipped a copy of the trash that cannot be read: ${file}.`, file);
        }
        if (copy !== null) copies.push(copy);
      }
    }
    // By the day each came; copies that came in one instant (one clock for a whole test) by the version's seq.
    return copies.sort((left, right) => left.cameAt.localeCompare(right.cameAt) || left.item.seq - right.item.seq || (left.item.blob < right.item.blob ? -1 : 1));
  }

  /** The copy of the delete: the last version this machine synced of the item before a tombstone, the last that came. Null when the trash holds none for the id. */
  trash(id: string): TrashCopy | null {
    let last: TrashCopy | null = null;
    for (const copy of this.trashCopies(id)) if (copy.why === "delete") last = copy;
    return last;
  }

  /**
   * Whether a copy of that container is in the trash for the item: a file at the copy's
   * path counts when it reads as a copy of that container, and so does the old layout's
   * copy. Anything else there — a file that is not a copy, a copy of another container, a
   * file that cannot be read just now — is not there, and the copy is written over it.
   */
  hasTrashCopy(id: string, hash: string): boolean {
    this.trashRoot();
    const file = this.copyFile(id, hash);
    if (this.trashEntryKind(file) === "file") {
      let copy: TrashCopy | null = null;
      try {
        copy = readJson(file, toTrashCopy, `The trash copy for item ${id} cannot be read`);
      } catch (error) {
        if (!(error instanceof CacheError)) throw error;
        this.skip(`Skipped a copy of the trash that cannot be read: ${file}.`, file);
      }
      if (copy !== null && containerSha256(copy.item) === hash) return true;
    }
    const old = this.oldCopy(id);
    return old !== null && containerSha256(old.item) === hash;
  }

  /**
   * The one way into the trash (section 9, "Deletes"). A copy of that container already in
   * the trash: `there`, and nothing is written. Written now: `written`. Not written, and
   * nothing changed: `failed`, because the trash cannot take it: it holds 1,000 copies or
   * 1 GiB already, the container is over the size limit of section 3, or the write fails
   * (for example a read-only trash folder). Symlinks are still refused immediately.
   *
   * With `bounds` false the bounds are not asked (used only by tests setting up fixtures).
   */
  addTrashCopy(item: VaultItem, why: TrashCopy["why"], now: Date, opts: { bounds?: boolean } = {}): TrashAnswer {
    const hash = containerSha256(item);
    if (hash === null) return "failed";
    if (this.hasTrashCopy(item.id, hash)) return "there";
    const json = JSON.stringify({ item, came_at: now.toISOString(), why });
    if (opts.bounds !== false && !this.trashHasRoom(item, Buffer.byteLength(json))) return "failed";
    const trashDir = this.trashRoot();
    // The folder the copy goes into is looked at without following a link: a link there is refused.
    kindOf(join(trashDir, item.id));
    const target = this.copyFile(item.id, hash);
    try {
      mkdirSync(join(trashDir, item.id), { recursive: true, mode: DIR_MODE });
      // A copy is a file of its own: the name of a hard link goes first, and the file it shared keeps its content.
      this.unlinkSharedName(target);
      writeFileAtomic(target, json);
    } catch {
      // Section 9: a failed write means the trash copy could not be added; the caller stops the rule and marks trash-full.
      return "failed";
    }
    this.trashUsage = null;
    return "written";
  }

  /** Removes the copy of that container. The folder of the item goes with its last copy. */
  removeTrashCopy(id: string, hash: string): void {
    this.trashRoot();
    try {
      unlinkSync(this.copyFile(id, hash));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const old = this.file(TRASH, id);
    const entry = this.oldCopy(id);
    if (entry !== null && containerSha256(entry.item) === hash) unlinkSync(old);
    this.removeEmptyFolder(join(this.dir, TRASH, id));
    this.trashUsage = null;
  }

  /**
   * Removes every copy of the item that reads as a copy: the old layout's file, each copy
   * in the folder of the copies, and the folder itself when it holds no .json file. A file
   * that was skipped because it could not be read stays: a later command reads it again,
   * and says so.
   */
  removeTrash(id: string): void {
    this.trashRoot();
    const old = this.file(TRASH, id);
    if (this.oldCopy(id) !== null) unlinkSync(old);
    const dir = join(this.dir, TRASH, id);
    if (kindOf(dir) === "folder") {
      const names = listed(dir);
      if (!names.some((name) => name.endsWith(".json"))) {
        rmSync(dir, { recursive: true, force: true });
      } else {
        for (const name of names) {
          if (!name.endsWith(".json")) continue;
          const file = join(dir, name);
          if (this.trashEntryKind(file) !== "file") continue;
          let copy: TrashCopy | null = null;
          try {
            copy = readJson(file, toTrashCopy, `The trash copy for item ${id} cannot be read`);
          } catch (error) {
            if (!(error instanceof CacheError)) throw error;
            this.skip(`Skipped a copy of the trash that cannot be read: ${file}.`, file);
          }
          if (copy !== null) unlinkSync(file);
        }
        this.removeEmptyFolder(dir);
      }
    }
    this.trashUsage = null;
  }

  /** The item ids the trash holds a copy of. */
  trashIds(): string[] {
    const root = this.trashRoot();
    const ids = new Set<string>();
    for (const name of listed(root)) {
      if (name.endsWith(".json") && isItemId(name.slice(0, -5))) ids.add(name.slice(0, -5));
      else if (isItemId(name) && this.trashEntryKind(join(root, name)) === "folder" && listed(join(root, name)).some((file) => file.endsWith(".json"))) ids.add(name);
    }
    return [...ids].sort();
  }

  /** The copy a trash made before copies were kept apart holds for the item (`trash/<id>.json`): the copy of a delete, with the day of the file. Null when there is none. */
  private oldCopy(id: string): TrashCopy | null {
    this.trashRoot();
    const old = this.file(TRASH, id);
    if (this.trashEntryKind(old) !== "file") return null;
    try {
      return readJson(old, (raw) => toOldTrashCopy(raw, statSync(old).mtime.toISOString()), `The trash copy for item ${id} cannot be read`);
    } catch (error) {
      if (!(error instanceof CacheError)) throw error;
      this.skip(`Skipped a copy of the trash that cannot be read: ${old}.`, old);
      return null;
    }
  }

  /** The file of one copy, `trash/<id>/<sha256>.json`: nothing but an item id and a container hash becomes a path part. */
  private copyFile(id: string, hash: string): string {
    this.file(TRASH, id);
    if (!SHA256.test(hash)) throw new CacheError("That is not the hash of a container.");
    return join(this.dir, TRASH, id, `${hash}.json`);
  }

  /** Whether the trash can take one copy more: a container not over the size limit of section 3, and room under both bounds. */
  private trashHasRoom(item: VaultItem, fileBytes: number): boolean {
    if (containerBytesOf(item) > ITEM_MAX_CONTAINER_BYTES) return false;
    const holds = this.trashHolds();
    return holds.copies < this.trashLimits.copies && holds.bytes + fileBytes <= this.trashLimits.bytes;
  }

  /** What the trash holds now: its copies and their bytes. Counted once a run, and forgotten at each change. */
  private trashHolds(): { copies: number; bytes: number } {
    if (this.trashUsage === null) {
      let copies = 0;
      let bytes = 0;
      const root = this.trashRoot();
      for (const name of listed(root)) {
        const path = join(root, name);
        const kind = this.trashEntryKind(path);
        if (kind === "file") {
          // A file of the old layout (trash/<id>.json) is a copy. One that is not (.DS_Store, a temp file of a write that was killed) is skipped, with one warning line.
          if (name.endsWith(".json")) {
            copies += 1;
            bytes += lstatSync(path).size;
          } else {
            this.skip(`Skipped a file of the trash that is not a copy: ${path}.`, path);
          }
        } else if (kind === "folder") {
          for (const file of listed(path)) {
            const inner = join(path, file);
            if (this.trashEntryKind(inner) === "file" && file.endsWith(".json")) {
              copies += 1;
              bytes += lstatSync(inner).size;
            }
          }
        }
      }
      this.trashUsage = { copies, bytes };
    }
    return this.trashUsage;
  }

  /** Removes a folder when it holds nothing. */
  private removeEmptyFolder(dir: string): void {
    try {
      if (listed(dir).length === 0) rmdirSync(dir);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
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

/** The names in a folder: none when the folder is not there yet. A folder that cannot be read is an error, never an empty list. */
function listed(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (isMissing(error)) return [];
    throw new CacheError(`A folder of this vault's cache cannot be read: ${dir} (${errorCode(error)}). Nothing was changed: make it readable, then run the command again.`);
  }
}

/**
 * Reads a path of the vault's cache without following a link: null when it is not there,
 * its stats otherwise. Every read of the cache goes through this or `kindOf`.
 */
function statsOf(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new CacheError(`A folder of this vault's cache cannot be read: ${path} (${errorCode(error)}). Nothing was changed: make it readable, then run the command again.`);
  }
}

/** The one refusal for a symbolic link in the vault's cache. */
const linkRefusal = (path: string): CacheError =>
  new CacheError(`${path} is a symbolic link, so nothing was read through it and nothing was written over it. Nothing was changed: remove the link, then run the command again.`);

/**
 * What a path of the vault's cache holds, looked at without following a link: null when it
 * is not there, `file` or `folder` otherwise. A symbolic link is refused: nothing is read
 * through it and nothing is written over it, and the message says so.
 */
function kindOf(path: string): "file" | "folder" | null {
  const stats = statsOf(path);
  if (stats === null) return null;
  if (stats.isSymbolicLink()) throw linkRefusal(path);
  return stats.isDirectory() ? "folder" : "file";
}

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
