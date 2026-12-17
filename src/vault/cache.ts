/**
 * The local cache of a vault: what the server answered, as it answered it. Ciphertext
 * only. One file per item, named by the item id alone: a live item is the API's `Item`
 * JSON, a tombstone is a small record with its id, revision and seq. `state.json` holds
 * the cursor, the time of the last pull and the outbox, the writes this machine made
 * that the server has not accepted yet, each sealed. No file name and no file content
 * holds a path, a title, a tag, note text or a vault name.
 *
 * New folders are 0700 and new files 0600. Every write goes to a temp file in the same
 * folder and is then renamed over its target, so a run that stops midway leaves either
 * the old file or the new one.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { toVaultChange, type VaultChange, type VaultItem } from "./client.js";
import { isItemId } from "./format.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const STATE_FILE = "state.json";
const WRAPPED_KEY = /^[A-Za-z0-9_-]{80}$/;
const STANDARD_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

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
   * has another live version, and the push settles the two (a conflict copy of the local text).
   */
  state: "pending" | "conflict" | "restore";
}

export interface VaultState {
  v: 1;
  vault_id: string;
  cursor: number;
  pulled_at: string | null;
  outbox: PendingChange[];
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

/** An outbox entry from JSON: all six fields, or an error. A lost entry would lose a note the server never saw. */
function toPendingChange(raw: unknown): PendingChange {
  if (!isObject(raw) || !isText(raw.id) || !isItemId(raw.id) || !isCount(raw.base_revision)) throw new Error("not an outbox entry");
  if (!isText(raw.dek_wrapped) || !WRAPPED_KEY.test(raw.dek_wrapped)) throw new Error("not an outbox entry");
  if (!isText(raw.blob) || raw.blob === "" || raw.blob.length % 4 !== 0 || !STANDARD_BASE64.test(raw.blob)) throw new Error("not an outbox entry");
  if (!isText(raw.sealed_at) || (raw.state !== "pending" && raw.state !== "conflict" && raw.state !== "restore")) throw new Error("not an outbox entry");
  return { id: raw.id, base_revision: raw.base_revision, dek_wrapped: raw.dek_wrapped, blob: raw.blob, sealed_at: raw.sealed_at, state: raw.state };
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

  private file(id: string): string {
    if (!isItemId(id)) throw new CacheError("That is not an item id.");
    return join(this.dir, id);
  }

  /** The state, before the first pull: cursor 0, no pull time, an empty outbox. A file that cannot be read is an error. */
  state(): VaultState {
    let text: string;
    try {
      text = readFileSync(join(this.dir, STATE_FILE), "utf8");
    } catch {
      return { v: 1, vault_id: this.vaultId, cursor: 0, pulled_at: null, outbox: [] };
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isObject(raw) || raw.v !== 1 || raw.vault_id !== this.vaultId || !isCount(raw.cursor)) throw new Error("shape");
      if (!(raw.pulled_at === null || isText(raw.pulled_at)) || !Array.isArray(raw.outbox)) throw new Error("shape");
      return { v: 1, vault_id: this.vaultId, cursor: raw.cursor, pulled_at: raw.pulled_at, outbox: raw.outbox.map(toPendingChange) };
    } catch {
      throw new CacheError(`The local state of this vault cannot be read: ${join(this.dir, STATE_FILE)}.`);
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
    mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
    writeFileAtomic(join(this.dir, STATE_FILE), JSON.stringify({ v: 1, vault_id: state.vault_id, cursor: state.cursor, pulled_at: state.pulled_at, outbox }));
  }

  /** Stores an item as the server answered it: a live one in full, a tombstone as its record. */
  saveItem(change: VaultChange): void {
    const file = this.file(change.id);
    const record = change.deleted ? { id: change.id, revision: change.revision, seq: change.seq, deleted: true } : change;
    mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
    writeFileAtomic(file, JSON.stringify(record));
  }

  /** An item of the cache, or null when it has none. */
  item(id: string): CachedItem | null {
    const file = this.file(id);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (isObject(raw) && raw.deleted === true) {
        if (raw.id !== id || !isCount(raw.revision) || !isCount(raw.seq)) throw new Error("shape");
        return { kind: "deleted", id, revision: raw.revision, seq: raw.seq };
      }
      return { kind: "live", item: toVaultChange(raw) as VaultItem };
    } catch {
      throw new CacheError(`The cached copy of item ${id} cannot be read: ${file}. Remove the folder ${this.dir} and run \`dropitx vault pull\` to fetch the vault again.`);
    }
  }

  /** The ids of every item the cache holds. */
  itemIds(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    return names.filter(isItemId).sort();
  }
}
