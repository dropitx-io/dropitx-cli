/**
 * Pull and push: how a vault's cache follows the server, and how the writes this
 * machine staged reach it.
 *
 * Every write is staged first: the note is sealed here under a fresh data key and the
 * sealed container is what the outbox holds. A push pulls, then sends each entry with
 * the revision it is based on. A write based on an old revision never overwrites the
 * server's item: the server answers 409 and keeps its version, and the local text
 * becomes a conflict copy, a new item under a new id. A note deleted on another device
 * is no conflict: the edit is sent on the tombstone's revision, which puts the note back
 * under its own id. The only other way an entry leaves the outbox is a push the server
 * accepted, or the same text on both sides.
 */
import { type UnlockedAccount, openOwnerItem, sealItem } from "../account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode, utf8Encode, wipe } from "../crypto/index.js";
import { decodeStrictBase64 } from "../page-reader.js";
import { CacheError, VaultCache, cachedRevision, cachedSeq, type PendingChange, type VaultState } from "./cache.js";
import { KEPT_NOTE_SENTENCE, VaultClientError, getChanges, putItem, type VaultChange, type VaultItemMeta } from "./client.js";
import { ITEM_MAX_CONTAINER_BYTES, conflictCopy, containerBytes, newItemId, noteMeta, parseNote, pathKey, sameNoteText } from "./format.js";
import { buildIndex } from "./index.js";
import { type ProcessView, withLock } from "./lock.js";

/** The page size of a pull. The API answers 1 to 200 items, or about 8 MiB of ciphertext. */
const PAGE_LIMIT = 100;
/** After a 429 the push waits the seconds Retry-After names, at most this, and retries once. */
const WAIT_MAX_SECONDS = 60;
/** The most times one push sends an entry that puts a deleted note back: each time after the first needs the note to be deleted again meanwhile. */
const RESTORE_SENDS = 3;

export interface PullResult {
  /** Items the cache did not have. */
  added: number;
  /** Items the cache had at an older change. */
  changed: number;
  /** Items a tombstone removed from the cache. */
  deleted: number;
  /** The cursor after the pull. */
  cursor: number;
  /** Outbox entries this pull found in conflict. */
  conflicts: number;
  /** Outbox entries this pull found waiting on a note that was deleted on another device. */
  restores: number;
}

export interface SyncClock {
  /** The time of a pull or of a staged write. Default: the system clock. */
  now?: () => Date;
}

/** Pulls a vault's changes into its cache, as the only process syncing that vault. */
export async function pullVault(vaultId: string, proc: ProcessView, opts: SyncClock = {}): Promise<PullResult> {
  const cache = new VaultCache(vaultId);
  return withLock(cache.dir, proc, () => pullUnlocked(cache, opts));
}

/** Pulls into a cache whose folder the caller has locked. Needs no account key. */
export async function pullUnlocked(cache: VaultCache, opts: SyncClock = {}): Promise<PullResult> {
  const now = opts.now ?? (() => new Date());
  const result: PullResult = { added: 0, changed: 0, deleted: 0, cursor: 0, conflicts: 0, restores: 0 };
  let state = cache.state();
  let since = state.cursor;
  for (;;) {
    const page = await getChanges(cache.vaultId, since, PAGE_LIMIT);
    for (const change of page.items) applyChange(cache, change, result);
    state = { ...state, cursor: page.cursor, pulled_at: now().toISOString() };
    cache.saveState(state);
    result.cursor = page.cursor;
    if (!page.has_more) break;
    since = page.cursor;
  }

  // A staged write is based on a revision. When the server has moved its item on, the two
  // diverged while this machine was not looking, and the entry is marked from the item the cache holds.
  let conflicts = 0;
  let restores = 0;
  const outbox = state.outbox.map((entry) => {
    const marked = markedFromCache(cache, entry);
    if (marked.found === "conflict") conflicts += 1;
    if (marked.found === "restore") restores += 1;
    return marked.entry;
  });
  if (conflicts + restores > 0) cache.saveState({ ...state, outbox });
  result.conflicts = conflicts;
  result.restores = restores;
  return result;
}

/**
 * Marks an outbox entry from the item the cache holds for it, as a pull does and as the item in a
 * 409 body does. A tombstone means the note was deleted on another device after the edit was made:
 * that is no conflict, the entry puts the note back, and it is sent on the tombstone's revision. A
 * live item at another revision is a conflict. `found` says which of the two is news.
 */
function markedFromCache(cache: VaultCache, entry: PendingChange): { entry: PendingChange; found: "conflict" | "restore" | null } {
  const held = cache.item(entry.id);
  if (held === null) return { entry, found: null };
  if (held.kind === "deleted") {
    if (entry.state === "restore" && entry.base_revision === held.revision) return { entry, found: null };
    return { entry: { ...entry, state: "restore", base_revision: held.revision }, found: "restore" };
  }
  if (entry.state === "restore") return { entry: { ...entry, state: "conflict" }, found: "conflict" };
  if (entry.state === "conflict" || cachedRevision(held) === entry.base_revision) return { entry, found: null };
  return { entry: { ...entry, state: "conflict" }, found: "conflict" };
}

/** Stores a change the cache does not have, or has at a lower seq; counts it. */
function applyChange(cache: VaultCache, change: VaultChange, result: PullResult): void {
  const cached = cache.item(change.id);
  if (cached !== null && cachedSeq(cached) >= change.seq) return;
  cache.saveItem(change);
  if (change.deleted) {
    if (cached?.kind === "live") result.deleted += 1;
  } else if (cached === null) result.added += 1;
  else result.changed += 1;
}


const withoutEntry = (outbox: readonly PendingChange[], id: string): PendingChange[] => outbox.filter((entry) => entry.id !== id);

/** The outbox with `entry` in place of the one with its id, or added at its end. */
function withEntry(outbox: readonly PendingChange[], entry: PendingChange): PendingChange[] {
  return outbox.some((other) => other.id === entry.id) ? outbox.map((other) => (other.id === entry.id ? entry : other)) : [...outbox, entry];
}

/** The entries in the order they were staged. */
export function oldestFirst(outbox: readonly PendingChange[]): PendingChange[] {
  return [...outbox].sort((left, right) => left.sealed_at.localeCompare(right.sealed_at));
}

/**
 * Stages one write: the note is sealed here and now, under a fresh data key, and the
 * outbox holds the sealed container and nothing else. A second write for the same item
 * replaces the first, so two saves in a row never conflict with each other. A note
 * whose container would be over the API's limit is refused before it is sealed.
 */
export async function stageWrite(
  cache: VaultCache,
  account: UnlockedAccount,
  write: { id: string; baseRevision: number; content: string },
  opts: SyncClock = {},
): Promise<PendingChange> {
  const { path } = parseNote(write.content, write.id);
  const meta = noteMeta(path);
  const size = containerBytes(utf8Encode(write.content).length, meta);
  if (size > ITEM_MAX_CONTAINER_BYTES) {
    throw new Error(
      `The note is over the limit of ${ITEM_MAX_CONTAINER_BYTES} bytes once sealed (${size} bytes), so it was not saved. Shorten it and save it again.`,
    );
  }
  const sealed = await sealItem(utf8Encode(write.content), meta, account);
  try {
    // A write for an item this machine holds as deleted puts the note back: it goes out on the tombstone's revision.
    const held = cache.item(write.id);
    const restore = held?.kind === "deleted";
    const entry: PendingChange = {
      id: write.id,
      base_revision: restore ? held.revision : write.baseRevision,
      dek_wrapped: b64urlEncode(sealed.dekWrapped),
      blob: Buffer.from(sealed.container).toString("base64"),
      sealed_at: (opts.now ?? (() => new Date()))().toISOString(),
      state: restore ? "restore" : "pending",
    };
    const state = cache.state();
    cache.saveState({ ...state, outbox: withEntry(state.outbox, entry) });
    return entry;
  } finally {
    wipe(sealed.dataKey);
  }
}

/** The container and the wrapped key of an outbox entry, as the push sends them. */
function sealedParts(entry: Pick<PendingChange, "id" | "blob" | "dek_wrapped">): { container: Uint8Array; dekWrapped: Uint8Array } {
  const container = decodeStrictBase64(entry.blob);
  if (container === null) throw new CacheError(`The staged write for item ${entry.id} cannot be read.`);
  return { container, dekWrapped: b64urlDecode(entry.dek_wrapped) };
}

/** Opens a staged write and reads it as a note. */
export async function openEntry(entry: Pick<PendingChange, "id" | "blob" | "dek_wrapped">, account: UnlockedAccount): Promise<ReturnType<typeof parseNote>> {
  const { container, dekWrapped } = sealedParts(entry);
  const opened = await openOwnerItem(container, dekWrapped, account);
  return parseNote(utf8Decode(opened.plaintext), entry.id);
}


export interface PushDependencies {
  /** Unlocks the account key when the push first needs it: a conflict, or a new note whose path must be checked. */
  unlock?: () => Promise<UnlockedAccount>;
  /** Waits the seconds Retry-After names. Default: a timer. Injected, so no test sleeps. */
  wait?: (seconds: number) => Promise<void>;
  /** The clock. Default: the system clock. */
  now?: () => Date;
}

export interface PushResult {
  /** The entries the server accepted, with the revision it gave each. */
  pushed: { id: string; revision: number }[];
  /** Of `pushed`, the ones that put a deleted note back: it was deleted on another device, and an edit made here brings it back. */
  restored: { id: string; revision: number }[];
  /** The conflict copies made and accepted. */
  conflictCopies: { id: string; path: string }[];
  /** The entries dropped because the server's text and the local text were the same. */
  sameText: number;
  /** The entries still in the outbox when the push stopped. */
  waiting: number;
  /** Why the push stopped, as the sentence the CLI and the tools show. Absent when it ran to the end. */
  failure?: string;
}

/** Pushes a vault's outbox, as the only process syncing that vault: it pulls first. */
export async function pushVault(vaultId: string, proc: ProcessView, deps: PushDependencies = {}, only?: string): Promise<PushResult> {
  const cache = new VaultCache(vaultId);
  return withLock(cache.dir, proc, () => pushUnlocked(cache, deps, only));
}

type Sent =
  | { outcome: "pushed"; meta: VaultItemMeta }
  /** The server kept another version: the item as it is now, when the answer carried it. */
  | { outcome: "conflict"; current: VaultChange | null; message: string }
  /** Nothing was written and the push must stop. */
  | { outcome: "stopped"; message: string };

/** One answer of a PUT: a result, or the server's write limit with the seconds Retry-After named. */
type Attempt = Sent | { outcome: "limited"; seconds: number | null };

/** Why a push stops when a note it was putting back changed on the server once too often. */
const CHANGED_AGAIN = `The note changed again on the server while it was being put back; nothing was overwritten. ${KEPT_NOTE_SENTENCE}`;

/** Sends one entry with the revision it is based on. A 429 is waited for and tried once more. */
async function sendEntry(cache: VaultCache, entry: PendingChange, wait: (seconds: number) => Promise<void>): Promise<Sent> {
  const send = async (): Promise<Attempt> => {
    try {
      const { container, dekWrapped } = sealedParts(entry);
      return { outcome: "pushed", meta: await putItem(cache.vaultId, entry.id, { container, dekWrapped, expectedRevision: entry.base_revision }) };
    } catch (error) {
      if (!(error instanceof VaultClientError)) throw error;
      if (error.kind === "conflict") return { outcome: "conflict", current: error.current, message: error.message };
      if (error.kind !== "rate_limited") return { outcome: "stopped", message: error.message };
      return { outcome: "limited", seconds: error.retryAfterSeconds };
    }
  };
  const first = await send();
  if (first.outcome !== "limited") return first;
  await wait(Math.min(WAIT_MAX_SECONDS, first.seconds ?? WAIT_MAX_SECONDS));
  const second = await send();
  if (second.outcome !== "limited") return second;
  const seconds = second.seconds ?? first.seconds ?? WAIT_MAX_SECONDS;
  return { outcome: "stopped", message: `The server still limits writes: wait ${seconds} seconds, then run \`dropitx vault push\`. Nothing was sent. ${KEPT_NOTE_SENTENCE}` };
}

/**
 * Pushes into a cache whose folder the caller has locked: it pulls first, then sends
 * the outbox oldest first. With `only`, it sends that one entry and leaves the rest.
 * It stops at the first failure, keeping that entry and the ones after it.
 */
export async function pushUnlocked(cache: VaultCache, deps: PushDependencies = {}, only?: string): Promise<PushResult> {
  const now = deps.now ?? (() => new Date());
  const wait = deps.wait ?? ((seconds: number) => new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000)));
  let unlocking: Promise<UnlockedAccount> | null = null;
  /** The account key, unlocked once, the first time the push cannot do without it. */
  const key = async (): Promise<UnlockedAccount> => {
    if (!deps.unlock) throw new Error("This push needs the account key: a note is in conflict, or a new note's path must be checked.");
    unlocking ??= deps.unlock();
    return unlocking;
  };

  await pullUnlocked(cache, { now });
  let state: VaultState = cache.state();
  const result: PushResult = { pushed: [], restored: [], conflictCopies: [], sameText: 0, waiting: 0 };
  /** The paths of the copies this push made, so two of one note never share a path. */
  const taken = new Set<string>();

  for (const staged of oldestFirst(state.outbox)) {
    if (only !== undefined && staged.id !== only) continue;
    // The entry as the state holds it now (the pull may have marked it).
    let entry = state.outbox.find((other) => other.id === staged.id);
    if (entry === undefined) continue;

    if (entry.state === "pending" && entry.base_revision === 0) {
      // A new note must not take the path of a live one. Paths are inside the containers, so only the key can tell.
      const local = await openEntry(entry, await key());
      const holder = (await buildIndex(cache, await key())).noteAt(local.path);
      if (holder !== null && holder.id !== entry.id) {
        entry = { ...entry, state: "conflict" };
        state = { ...state, outbox: withEntry(state.outbox, entry) };
        cache.saveState(state);
      }
    }

    // Sent as it is until the server takes it or keeps another version. An entry that puts a
    // deleted note back is sent again when the answer shows a tombstone (the first one, or a newer
    // one), at most RESTORE_SENDS times.
    let stopped: string | null = null;
    let accepted = false;
    for (let sends = 1; entry.state !== "conflict"; sends += 1) {
      if (entry.state === "restore" && entry.base_revision < 1) {
        // The server restores an item only from a revision of 1 or more.
        stopped = `The server says the note was deleted but gives no revision to put it back from. Nothing was sent. ${KEPT_NOTE_SENTENCE}`;
        break;
      }
      const restoring = entry.state === "restore";
      const sent = await sendEntry(cache, entry, wait);
      if (sent.outcome === "stopped") {
        stopped = sent.message;
        break;
      }
      if (sent.outcome === "pushed") {
        state = { ...state, outbox: withoutEntry(state.outbox, entry.id) };
        cache.saveItem({ ...sent.meta, deleted: false, dek_wrapped: entry.dek_wrapped, blob: entry.blob });
        cache.saveState(state);
        result.pushed.push({ id: entry.id, revision: sent.meta.revision });
        if (restoring) result.restored.push({ id: entry.id, revision: sent.meta.revision });
        accepted = true;
        break;
      }
      // The server kept another version. What its item is now decides what the entry becomes: a
      // tombstone sends the text again on that revision (the first tombstone, or a newer one);
      // anything else is a conflict, as it is when the answer carries no item at all.
      let found: "conflict" | "restore" | null = null;
      if (sent.current) {
        cache.saveItem(sent.current);
        const marked = markedFromCache(cache, entry);
        entry = marked.entry;
        found = marked.found;
      }
      if (entry.state === "restore" && found === "restore" && sends < RESTORE_SENDS) {
        state = { ...state, outbox: withEntry(state.outbox, entry) };
        cache.saveState(state);
        continue;
      }
      if (entry.state === "restore") {
        stopped = CHANGED_AGAIN;
        break;
      }
      entry = { ...entry, state: "conflict" };
      state = { ...state, outbox: withEntry(state.outbox, entry) };
      cache.saveState(state);
    }
    if (stopped !== null) {
      result.failure = stopped;
      break;
    }
    // The server took the entry as it was: there is nothing left to settle for it.
    if (accepted) continue;

    // The server kept another version of the item. When both hold the same text nothing
    // is lost and nothing is copied; otherwise the local text becomes a conflict copy.
    const account = await key();
    const live = await buildIndex(cache, account);
    const local = await openEntry(entry, account);
    // The other version: the item under this id, or, for a new note, the live note that has its path.
    const server = live.byId.get(entry.id) ?? live.noteAt(local.path) ?? null;
    if (server !== null && sameNoteText(server.content, local.content)) {
      state = { ...state, outbox: withoutEntry(state.outbox, entry.id) };
      cache.saveState(state);
      result.sameText += 1;
      continue;
    }
    const isTaken = (path: string): boolean => live.hasPath(path) || taken.has(pathKey(path));
    const copy = conflictCopy(local, entry.id, now(), isTaken);
    const sealed = await sealItem(utf8Encode(copy.content), noteMeta(copy.path), account);
    let copyEntry: PendingChange;
    try {
      copyEntry = {
        id: newItemId(),
        base_revision: 0,
        dek_wrapped: b64urlEncode(sealed.dekWrapped),
        blob: Buffer.from(sealed.container).toString("base64"),
        sealed_at: now().toISOString(),
        state: "pending",
      };
    } finally {
      wipe(sealed.dataKey);
    }
    // The entry becomes the copy before the copy is sent: if that fails, the next push sends this copy, not a new one.
    state = { ...state, outbox: withEntry(withoutEntry(state.outbox, entry.id), copyEntry) };
    cache.saveState(state);
    const sent = await sendEntry(cache, copyEntry, wait);
    if (sent.outcome === "pushed") {
      state = { ...state, outbox: withoutEntry(state.outbox, copyEntry.id) };
      cache.saveItem({ ...sent.meta, deleted: false, dek_wrapped: copyEntry.dek_wrapped, blob: copyEntry.blob });
      cache.saveState(state);
      taken.add(pathKey(copy.path));
      result.conflictCopies.push({ id: copyEntry.id, path: copy.path });
      continue;
    }
    result.failure = sent.message;
    break;
  }
  result.waiting = state.outbox.length;
  return result;
}
