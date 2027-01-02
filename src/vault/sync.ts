/**
 * Pull, the check and push: how a vault's cache follows the server, how what the server
 * answers is looked at before it is trusted, and how the writes this machine staged reach
 * the server.
 *
 * Every write is staged first: the note is sealed here under a fresh data key and the
 * sealed container is what the outbox holds. A push pulls, then sends each entry with the
 * revision it is based on. A write based on an old revision never overwrites the
 * server's item: the server answers 409 and keeps its version, and the local text
 * becomes a conflict copy, a new item under a new id. A note deleted on another device
 * is no conflict: the edit is sent on the tombstone's revision, which puts the note back
 * under its own id. The only other way an entry leaves the outbox is a push the server
 * accepted, or the same text on both sides.
 *
 * The check (the format document, section 9, "The save count"): what the server answered
 * is not shown or searched until the key has looked at it. A version is refused
 * when it does not open or its container's meta is not a note's, when its save count is
 * missing or has another form, when the
 * count is lower than the highest one this machine synced for the item, or when it equals
 * that count in another container. With a version of this machine's own for the item, that
 * version goes back over the refused one, once per refused container; with none, the
 * refused one is kept aside. A pull needs no key, so the check runs after it, in every
 * command that has the key, and on the item in a 409 body.
 *
 * The trash (section 9, "Deletes", and "When a version from the server takes the note"):
 * a tombstone carries no proof, so the last version this machine synced of the item is
 * kept, as ciphertext. The same for that last version when a version from the server takes
 * the note with another text: the copy is written first, and only then does the version
 * take the note, which is marked. Each copy stays 30 days from the day it came to the
 * trash, and a vault keeps at most 1,000 copies and 1 GiB of them. When the trash cannot
 * take a copy that a change from the server needs, the change is not carried out: the note
 * keeps its text and is marked, and each run looks at the change again. Only the user
 * brings a copy back.
 *
 * Conflicts (section 9, "Conflicts"): a conflict always makes a copy. When an edit of ours
 * meets another valid live version of the note, the server's version keeps the item and our
 * text becomes a conflict copy. No line merge is made: a save count cannot prove which text
 * a save started from, since a version of another lineage can carry a higher count. A merge
 * is not safe until the format can prove it.
 *
 * Marks (section 9): the state keeps for each item what happened to its note, and a read
 * shows them with it. Most stay, as what happened: a refused version was met, the note came
 * back after a delete, an edit became a conflict copy. Those that tell of a wait end with
 * the wait (WAITING_MARKS): a 409 body left for the next run is marked until that run
 * settles the entry.
 */
import { type UnlockedAccount, openOwnerItem, sealItem } from "../account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode, utf8Encode, wipe } from "../crypto/index.js";
import { decodeStrictBase64 } from "../page-reader.js";
import { CacheError, type CachedItem, CONTAINERS_KEPT, REFETCH_MAX_PER_RUN, VaultCache, cachedRevision, cachedSeq, containerSha256, type PendingChange, type TrashAnswer, type TrashCopy, type VaultState, withContainer, withoutId } from "./cache.js";
import { type ChangesPage, KEPT_NOTE_SENTENCE, VaultClientError, getChanges, getItem, putItem, type VaultChange, type VaultItem, type VaultItemMeta } from "./client.js";
import { ITEM_MAX_CONTAINER_BYTES, type Mark, type Note, WAITING_MARKS, conflictCopy, nextFreePath, containerBytes, newItemId, noteMeta, parseNote, pathKey, preparePutText, sameNoteText, scalarText, serializeNote, splitNoteText } from "./format.js";
import { buildIndex, openNoteItem, readServerItem, readStoredItem, type VaultIndex } from "./index.js";
import { type ProcessView, withLock } from "./lock.js";

/** The page size of a pull. The API answers 1 to 200 items, or about 8 MiB of ciphertext. */
const PAGE_LIMIT = 100;
/** Default hold in seconds when a 429 carries no readable Retry-After header. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;
/**
 * Rule 19 (the format document, section 11): a client sends at most three requests to
 * push one item in one sync run, whatever the server answers.
 */
export const MAX_REQUESTS_PER_ITEM = 3;

/** A push-back the server took: this machine's version went back over a refused one. The path is that version's, when the push could read it. */
export interface Repaired {
  id: string;
  path: string | null;
  revision: number;
  /** The conflict copy made of the server's text, when the version this machine's went back over was a concurrent edit (section 9). */
  copy?: { id: string; path: string };
  /** Set when our text was pushed over a valid version that had the text our edit started from (rule 2 of Conflicts): no copy was made. */
  over?: "concurrent";
}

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
  /** When a key was at hand: the push-backs the server took over what the pull brought. */
  repaired: Repaired[];
  /**
   * When a key was at hand: the notes whose version from the server was not taken, because
   * the trash could not take the text this machine had (section 9). Each keeps its text and
   * is marked, and each run looks at its change again.
   */
  stopped: { id: string; path: string }[];
  /** The lines about files of the trash that this run skipped: a file that is not a copy, a copy that cannot be read. Set only when there are some. */
  warnings?: string[];
}

/** The most pages one pull reads. A pull that reaches it stops and says to run `pull` again, so a server that keeps answering "more" never keeps a pull for good. */
export const PULL_MAX_PAGES = 10_000;

export interface SyncClock {
  /** The time of a pull or of a staged write. Default: the system clock. */
  now?: () => Date;
  /** The most pages one pull reads. Default: PULL_MAX_PAGES. */
  maxPages?: number;
}

/**
 * Pulls a vault's changes into its cache, as the only process syncing that vault. With
 * `keyAtHand` (a key that needs no prompt), the check runs on what the pull brought, and a
 * refused version met with a version of this machine's own is pushed back at once.
 */
export async function pullVault(vaultId: string, proc: ProcessView, opts: SyncClock & { keyAtHand?: () => Promise<UnlockedAccount> } = {}): Promise<PullResult> {
  const cache = new VaultCache(vaultId);
  return withLock(cache.dir, proc, async () => {
    const result = await pullUnlocked(cache, opts);
    if (opts.keyAtHand) {
      const account = await opts.keyAtHand();
      const found = await verifyUnlocked(cache, account, opts);
      // The notes whose change was not taken are named for the command: their paths are in the index.
      if (found.stopped.length > 0) {
        const index = await buildIndex(cache, account);
        result.stopped = found.stopped.map((id) => ({ id, path: index.byId.get(id)?.path ?? "" }));
      }
      const staged = found.staged.map((back) => back.id);
      if (staged.length > 0) result.repaired = (await pushPulled(cache, { unlock: async () => account, keyAtHand: true, now: opts.now }, staged)).repaired;
    }
    const said = cache.takeSkippedFiles();
    if (said.length > 0) result.warnings = said;
    return result;
  });
}

/** Pulls into a cache whose folder the caller has locked. Needs no account key. Before the changes are read, the trash is walked (a copy more than 30 days past the day it came goes), and a delete that a stopped run left half done is carried out. */
/** Marks every outbox entry that is not kept with `mark`. */
function markOutbox(state: VaultState, mark: Mark, onlyIds?: ReadonlySet<string>): VaultState {
  let marks = state.marks;
  let changed = false;
  for (const entry of state.outbox) {
    if (entry.state === "kept") continue;
    if (onlyIds !== undefined && !onlyIds.has(entry.id)) continue;
    marks = marksWith(marks, entry.id, mark);
    changed = true;
  }
  return changed ? { ...state, marks } : state;
}

/** Seconds remaining on an active 429 hold at `at`, or null when no hold is active or it has passed. */
function holdSecondsLeft(state: VaultState, at: Date): { until: string; seconds: number } | null {
  if (state.writeHoldUntil === undefined) return null;
  const untilMs = Date.parse(state.writeHoldUntil);
  if (Number.isNaN(untilMs) || at.getTime() >= untilMs) return null;
  return { until: state.writeHoldUntil, seconds: Math.max(1, Math.ceil((untilMs - at.getTime()) / 1000)) };
}

/** Computes the ISO timestamp until which writes are held from a 429 Retry-After value. */
function holdUntilFromRetryAfter(seconds: number | null, at: Date): string {
  const waitSeconds = seconds !== null && Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER_SECONDS;
  const maxDateMs = 8_640_000_000_000_000;
  return new Date(Math.min(maxDateMs, at.getTime() + waitSeconds * 1000)).toISOString();
}

/** Sentence shown when a 429 hold stops a write. */
function rateLimitedMessage(seconds: number | null): string {
  return `The server limits writes: wait ${seconds ?? DEFAULT_RETRY_AFTER_SECONDS} seconds, then run \`dropitx vault push\`. Nothing was sent. ${KEPT_NOTE_SENTENCE}`;
}

/** Marks waiting outbox entries on a pull failure that section 9 requires marking (400, 401, 403, 404 vault_not_found, 429), then returns the error message; returns null for errors that leave everything untouched (network, 5xx). */
function markPullFailure(cache: VaultCache, error: VaultClientError): string | null {
  const mark: Mark | null =
    error.kind === "bad_request"
      ? "server-refused"
      : error.kind === "auth" || error.kind === "no_key"
        ? "auth-required"
        : error.kind === "team_key" || error.kind === "scope"
          ? "key-not-allowed"
          : error.kind === "vault_not_found"
            ? "vault-not-found"
            : error.kind === "rate_limited"
              ? "rate-limited"
              : null;
  if (mark === null) return null;
  const state = cache.state();
  const next = markOutbox(state, mark);
  if (next !== state) cache.saveState(next);
  return error.message;
}

export async function pullUnlocked(cache: VaultCache, opts: SyncClock = {}): Promise<PullResult> {
  const now = opts.now ?? (() => new Date());
  const maxPages = opts.maxPages ?? PULL_MAX_PAGES;
  const result: PullResult = { added: 0, changed: 0, deleted: 0, cursor: 0, conflicts: 0, restores: 0, repaired: [], stopped: [] };
  // The trash is looked at before any change is held and before the cursor moves: a refusal about the trash then leaves the pull with nothing changed.
  purgeTrash(cache, now());
  // A delete that a stopped run left half done is carried out before the pages are read: every command pulls first, so the next command heals it, with or without a key.
  result.deleted += healHeldDeletes(cache, now());
  let state = cache.state();
  let since = state.cursor;
  const seenInPull = new Set<string>();
  for (let pages = 1; ; pages += 1) {
    let page: ChangesPage;
    try {
      page = await getChanges(cache.vaultId, since, PAGE_LIMIT);
    } catch (error) {
      if (error instanceof VaultClientError) {
        const markedMessage = markPullFailure(cache, error);
        if (markedMessage !== null) throw new VaultClientError(markedMessage, error.kind, error);
      }
      throw error;
    }
    for (const change of page.items) {
      seenInPull.add(change.id);
      applyChange(cache, change, result, now);
    }
    // A page that says there is more must move the cursor forward: on one that does not, asking again would
    // fetch the same page forever. The items of the page are kept (the cache takes each change by its seq); the cursor stays.
    if (page.has_more && page.cursor <= since) {
      throw new VaultClientError(`The server says there are more changes but its cursor does not move (after ${since} it answers ${page.cursor}). The pull stopped after that page. Run \`dropitx vault pull\` again.`, "bad_answer");
    }
    // The state is read again: a tombstone of the page remembered the container this machine had before the delete.
    state = { ...cache.state(), cursor: page.cursor, pulled_at: now().toISOString() };
    cache.saveState(state);
    result.cursor = page.cursor;
    if (!page.has_more) break;
    if (pages >= maxPages) {
      throw new Error(`The pull stopped after ${maxPages} pages, and the server says there are more changes (cursor ${page.cursor}). Run \`dropitx vault pull\` again to bring the rest.`);
    }
    since = page.cursor;
  }

  // Section 9, "Deletes": any item whose server change could not be carried out earlier (e.g. trash full) is asked for again via GET /items/{id}, at most 100 in one run, oldest waiting first.
  await refetchItems(cache, result, now, seenInPull);
  state = cache.state();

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

/** Stores a change the cache does not have, or has at a lower seq; counts it. When a tombstone's trash copy cannot be written (full trash or write failure), the delete is not carried out: the note stays accepted, is marked trash-full, and the item is queued for re-read. */
function applyChange(cache: VaultCache, change: VaultChange, result: PullResult, now: () => Date): void {
  const cached = cache.item(change.id);
  if (cached !== null && cachedSeq(cached) >= change.seq) {
    clearRefetch(cache, change.id);
    return;
  }
  if (change.deleted) {
    if (onTombstone(cache, change.id, now())) {
      holdItem(cache, change);
      clearRefetch(cache, change.id);
      if (cached?.kind === "live") result.deleted += 1;
    } else {
      queueRefetch(cache, change.id, now);
    }
    return;
  }
  holdItem(cache, change);
  if (cached === null) result.added += 1;
  else result.changed += 1;
}

/**
 * Stores a change as the server answered it. A live version that arrives over a tombstone
 * is remembered in the state: the last synced state on this machine for the item was a
 * tombstone, and the check marks the note "back after a delete" when it takes that version
 * (section 9, "Versions that did not see each other"). The list is saved first, so a run
 * that stops midway leaves the fact or nothing, never the one without the other.
 */
function holdItem(cache: VaultCache, change: VaultChange): void {
  const held = cache.item(change.id);
  if (held?.kind === "deleted" && !change.deleted) {
    const state = cache.state();
    if (state.cameBack?.includes(change.id) !== true) cache.saveState({ ...state, cameBack: [...(state.cameBack ?? []), change.id] });
  }
  cache.saveItem(change);
}

/** How long the trash keeps a copy, from the day it came to the trash. */
export const TRASH_DAYS = 30;
const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;

/** Records an item id as waiting to be re-read from the server, preserving its earliest waiting time. */
function queueRefetch(cache: VaultCache, id: string, now: () => Date): void {
  const state = cache.state();
  const existing = state.refetch?.[id];
  if (existing !== undefined) return;
  cache.saveState({ ...state, refetch: { ...(state.refetch ?? {}), [id]: now().toISOString() } });
}

/** Removes an item id from the refetch queue once its change has been carried out. */
function clearRefetch(cache: VaultCache, id: string): void {
  const state = cache.state();
  if (state.refetch?.[id] === undefined) return;
  const rest = { ...state.refetch };
  delete rest[id];
  const { refetch: _old, ...without } = state;
  cache.saveState(Object.keys(rest).length === 0 ? without : { ...without, refetch: rest });
}

/**
 * Re-reads items whose server change could not be carried out earlier (section 9, "Deletes"):
 * at most REFETCH_MAX_PER_RUN (100) items in one run, oldest waiting first. A failed read
 * changes nothing for that item and leaves it waiting for the next run.
 */
async function refetchItems(cache: VaultCache, result: PullResult, now: () => Date, seenInPull: ReadonlySet<string>): Promise<void> {
  const initial = cache.state().refetch;
  if (initial === undefined) return;
  const ordered = Object.entries(initial)
    .sort(([idA, atA], [idB, atB]) => atA.localeCompare(atB) || idA.localeCompare(idB))
    .slice(0, REFETCH_MAX_PER_RUN);
  for (const [id] of ordered) {
    if (seenInPull.has(id)) {
      // Already received in the changes pages of this run: applyChange already processed it.
      continue;
    }
    let fetched: VaultChange;
    try {
      fetched = await getItem(cache.vaultId, id);
    } catch (error) {
      if (error instanceof VaultClientError) {
        if (error.kind === "vault_not_found") {
          const markedMessage = markPullFailure(cache, error);
          if (markedMessage !== null) throw new VaultClientError(markedMessage, error.kind, error);
        }
        // A failed read (network, 5xx, 404 item_not_found, etc.) changes nothing for this item: it stays waiting for the next run.
        continue;
      }
      throw error;
    }
    if (fetched.deleted) {
      if (onTombstone(cache, id, now())) {
        holdItem(cache, fetched);
        clearRefetch(cache, id);
        result.deleted += 1;
      }
    } else {
      const cached = cache.item(id);
      if (cached === null || cachedSeq(cached) < fetched.seq) {
        holdItem(cache, fetched);
        clearRefetch(cache, id);
        if (cached === null) result.added += 1;
        else result.changed += 1;
      } else {
        clearRefetch(cache, id);
      }
    }
  }
}

/**
 * What a tombstone leaves of an item: the last version this machine synced goes to the
 * trash first, with the day it came, and only when that copy is on disk (or already in the
 * trash) are the accepted version and any kept-aside version removed (section 9, "Deletes").
 * Returns true when the delete was carried out, or false when the trash could not take the
 * copy (in which case the note stays accepted and is marked `trash-full`).
 */
function onTombstone(cache: VaultCache, id: string, now: Date): boolean {
  const accepted = cache.accepted(id);
  if (accepted !== null) {
    const answer = cache.addTrashCopy(accepted, "delete", now);
    if (answer === "failed") {
      const state = cache.state();
      cache.saveState({ ...state, marks: marksWith(state.marks, id, "trash-full") });
      return false;
    }
    const state = cache.state();
    // Remember the container before deleting, without prematurely adding it when the tombstone itself arrives on a fresh pull (replay check uses state.containers only for future live versions; keep the container remembered just as before).
    cache.saveState({ ...state, containers: { ...state.containers, [id]: withContainer(state.containers[id], containerSha256(accepted) ?? "") }, marks: marksWithout(state.marks, id, "trash-full") });
  }
  cache.removeAccepted(id);
  cache.removeRefused(id);
  return true;
}

/**
 * Carries out every delete that a stopped run left half done: the item's held answer is a
 * tombstone while its note is still accepted, because `holdItem` wrote and the run stopped
 * before `onTombstone`. If the trash cannot take the copy, the delete waits and the note is
 * marked `trash-full` (and queued for re-read if not already queued).
 */
function healHeldDeletes(cache: VaultCache, now: Date): number {
  let carried = 0;
  for (const id of cache.itemIds()) {
    if (cache.item(id)?.kind !== "deleted" || cache.accepted(id) === null) continue;
    if (onTombstone(cache, id, now)) {
      clearRefetch(cache, id);
      carried += 1;
    }
  }
  return carried;
}

/** At each pull: a trash copy more than 30 days past the day it came to the trash is deleted. */
function purgeTrash(cache: VaultCache, now: Date): void {
  for (const id of cache.trashIds()) {
    const copies = cache.trashCopies(id);
    // The folder of an item that holds no copy any more.
    if (copies.length === 0) cache.removeTrash(id);
    for (const copy of copies) {
      const hash = containerSha256(copy.item);
      if (hash !== null && now.getTime() - Date.parse(copy.cameAt) > TRASH_MS) cache.removeTrashCopy(id, hash);
    }
  }
}

/**
 * Marks an outbox entry from the item the cache holds for it, as a pull does. A tombstone
 * means the note was deleted on another device: that is no conflict, the entry puts the
 * note back, and it is sent on the tombstone's revision. A live item at another revision
 * is a conflict. An entry that pushes this machine's version back over a refused one
 * (`answers`) is the check's to manage, not the pull's. `found` says what is news.
 */
function markedFromCache(cache: VaultCache, entry: PendingChange): { entry: PendingChange; found: "conflict" | "restore" | null } {
  // A kept copy is settled: it is never sent.
  if (entry.state === "kept") return { entry, found: null };
  const held: CachedItem | null = cache.item(entry.id);
  if (held === null) return { entry, found: null };
  const pushingBack = entry.state === "restore" && entry.answers !== undefined;
  if (held.kind === "deleted") {
    // On a tombstone the refused containers the entry may have answered are gone from the server.
    if (entry.state === "restore" && entry.base_revision === held.revision && !pushingBack) return { entry, found: null };
    const { answers: _answered, ...rest } = entry;
    return { entry: { ...rest, state: "restore", base_revision: held.revision }, found: "restore" };
  }
  if (pushingBack) return { entry, found: null };
  if (entry.state === "restore") return { entry: { ...entry, state: "conflict" }, found: "conflict" };
  if (entry.state === "conflict" || cachedRevision(held) === entry.base_revision) return { entry, found: null };
  return { entry: { ...entry, state: "conflict" }, found: "conflict" };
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
 * The note text with another save count, and nothing else changed. When the front matter
 * names a path that is not a valid note path, the note is filed under `path` and the rest
 * of the block stays as it is, as a first save through an editor keeps it.
 */
function withSaveCount(content: string, path: string, count: number): string {
  const prepared = preparePutText(content, path, count);
  if ("content" in prepared) return prepared.content;
  const { block, body } = splitNoteText(content);
  if (block === null) return serializeNote({ path, saveCount: count }, body);
  const filed = /^path:.*$/m.test(block) ? block.replace(/^path:.*$/m, `path: ${scalarText(path)}`) : `path: ${scalarText(path)}\n${block}`;
  const counted = /^dx-save-count:.*$/m.test(filed) ? filed.replace(/^dx-save-count:.*$/m, `dx-save-count: ${count}`) : `dx-save-count: ${count}\n${filed}`;
  return `---\n${counted}\n---\n${body}`;
}

/**
 * The byte length of the container a note text takes once sealed under the meta of its
 * path. Rule 5 of the format: the size is computed before anything is sealed, everywhere
 * a text is sealed.
 */
const sealedSize = (content: string, path: string, id: string): number => containerBytes(utf8Encode(content).length, noteMeta(path, id));

/** A note text whose container would be over the API's limit for one item: refused before it is sealed (rule 5). `size` is what the container would be. */
export class NoteTooLargeError extends Error {
  constructor(
    message: string,
    readonly size: number,
  ) {
    super(message);
    this.name = "NoteTooLargeError";
  }
}

/**
 * Seals one version and makes it the outbox entry for it. Every version this machine seals
 * carries `dx-save-count`: the highest count it has synced for the item, plus one. A text
 * whose count is missing or lower than that gets it written in. A note whose container
 * would be over the API's limit is refused before it is sealed.
 */
async function sealEntry(
  cache: VaultCache,
  account: UnlockedAccount,
  write: { id: string; baseRevision: number; content: string; state: PendingChange["state"]; answers?: string[]; sealedAt?: string; above?: number[] },
  now: () => Date,
): Promise<PendingChange> {
  // The highest count this machine has seen for the item, and any count the version must be saved above (section 9, "The save count").
  const highest = Math.max(cache.state().counts[write.id] ?? 0, ...(write.above ?? []));
  const parsed = parseNote(write.content, write.id);
  const count = parsed.saveCount !== null && parsed.saveCount > highest ? parsed.saveCount : highest + 1;
  const content = count === parsed.saveCount ? write.content : withSaveCount(write.content, parsed.path, count);
  const meta = noteMeta(parsed.path, write.id);
  const size = sealedSize(content, parsed.path, write.id);
  if (size > ITEM_MAX_CONTAINER_BYTES) {
    throw new NoteTooLargeError(`The note is over the limit of ${ITEM_MAX_CONTAINER_BYTES} bytes once sealed (${size} bytes), so it was not saved. Shorten it and save it again.`, size);
  }
  const sealed = await sealItem(utf8Encode(content), meta, account);
  try {
    const entry: PendingChange = {
      id: write.id,
      base_revision: write.baseRevision,
      dek_wrapped: b64urlEncode(sealed.dekWrapped),
      blob: Buffer.from(sealed.container).toString("base64"),
      has_id: true,
      sealed_at: write.sealedAt ?? now().toISOString(),
      state: write.state,
      save_count: count,
    };
    if (write.answers !== undefined) entry.answers = write.answers;
    return entry;
  } finally {
    wipe(sealed.dataKey);
  }
}

/**
 * Stages one write: the note is sealed here and now, under a fresh data key, and the
 * outbox holds the sealed container and nothing else. A second write for the same item
 * replaces the first, so two saves in a row never conflict with each other, and continues
 * it: it keeps the version that edit started from, and is a conflict for the push to settle
 * when the note moved on since. A write for
 * an item this machine holds as deleted goes out on the tombstone's revision, which puts
 * the note back; one that still answers a refused version keeps answering it. An edit of an
 * accepted version keeps that version sealed with it: it tells an edit from a conflict when
 * the server hands a container back.
 */
export async function stageWrite(
  cache: VaultCache,
  account: UnlockedAccount,
  write: { id: string; baseRevision: number; content: string; replacing?: string },
  opts: SyncClock = {},
): Promise<PendingChange> {
  const held = cache.item(write.id);
  const previous = cache.state().outbox.find((other) => other.id === write.id);
  const pushingBack = previous?.state === "restore" && previous.answers !== undefined;
  const overTombstone = !pushingBack && held?.kind === "deleted";
  // The entry waits as a create: the server holds no row for the id (a 404 `item_not_found` on a replace), and the next run sends the version as a create (section 9). The save continues that create, whatever revision the note here is at.
  const recreating = previous !== undefined && previous.state === "pending" && previous.base_revision === 0 && previous.answers === undefined && previous.is_copy !== true;
  const entry = await sealEntry(
    cache,
    account,
    {
      id: write.id,
      baseRevision: pushingBack ? previous.base_revision : overTombstone ? held.revision : recreating ? 0 : write.baseRevision,
      content: write.content,
      state: pushingBack || overTombstone ? "restore" : "pending",
      ...(pushingBack ? { answers: previous.answers } : {}),
    },
    opts.now ?? (() => new Date()),
  );
  // The entry keeps the version the edit started from: the accepted one at the revision it is based on.
  const accepted = cache.accepted(write.id);
  if (!recreating && previous?.base_blob !== undefined && previous.base_dek_wrapped !== undefined && entry.state === "pending") {
    // A save that replaces a write still waiting continues that edit: it started from the version that write started from, not from one accepted since. When the note moved on since, it is a conflict for the push to settle: sent as it stands, it would write over a change the edit never saw.
    entry.base_blob = previous.base_blob;
    entry.base_dek_wrapped = previous.base_dek_wrapped;
    if (accepted === null || accepted.revision !== previous.base_revision) entry.state = "conflict";
  } else if (accepted !== null && accepted.revision === entry.base_revision && entry.state === "pending") {
    entry.base_blob = accepted.blob;
    entry.base_dek_wrapped = accepted.dek_wrapped;
  }
  const state = cache.state();
  // The kept copy this save replaces is dropped in the same state write as the new entry: the two are never on disk one without the other.
  const keptAside = write.replacing === undefined ? state.outbox : state.outbox.filter((other) => !(other.id === write.replacing && other.state === "kept"));
  cache.saveState({ ...state, outbox: withEntry(keptAside, entry) });
  return entry;
}

/** The container and the wrapped key of an outbox entry, as the push sends them. */
function sealedParts(entry: Pick<PendingChange, "id" | "blob" | "dek_wrapped">): { container: Uint8Array; dekWrapped: Uint8Array } {
  const container = decodeStrictBase64(entry.blob);
  if (container === null) throw new CacheError(`The staged write for item ${entry.id} cannot be read.`);
  return { container, dekWrapped: b64urlDecode(entry.dek_wrapped) };
}

/** Opens a staged write and reads it as a note. */
export async function openEntry(entry: Pick<PendingChange, "id" | "blob" | "dek_wrapped">, account: UnlockedAccount): Promise<ReturnType<typeof parseNote>> {
  const opened = await openWaiting(entry, account);
  return parseNote(utf8Decode(opened.plaintext), entry.id);
}

/** The container of a staged write, opened. One without an id was staged by an older build; one with another note's id is not this note's write. */
async function openWaiting(entry: Pick<PendingChange, "id" | "blob" | "dek_wrapped">, account: UnlockedAccount): ReturnType<typeof openOwnerItem> {
  const { container, dekWrapped } = sealedParts(entry);
  const opened = await openOwnerItem(container, dekWrapped, account);
  if (opened.meta.id !== undefined && opened.meta.id !== entry.id) throw new CacheError(`The change waiting for item ${entry.id} is sealed as another note, so it was not read.`);
  return opened;
}

/**
 * A write an older build staged, sealed again before it is sent: the same text under a
 * meta that names its item, and everything else of the entry as it was. Null when the
 * text is over the limit for one item once the id is counted (rule 5).
 */
async function underItsId(account: UnlockedAccount, entry: PendingChange): Promise<PendingChange | null> {
  const opened = await openWaiting(entry, account);
  const meta = noteMeta(opened.meta.name, entry.id);
  if (containerBytes(opened.plaintext.length, meta) > ITEM_MAX_CONTAINER_BYTES) return null;
  const sealed = await sealItem(opened.plaintext, meta, account);
  try {
    return { ...entry, dek_wrapped: b64urlEncode(sealed.dekWrapped), blob: Buffer.from(sealed.container).toString("base64"), has_id: true };
  } finally {
    wipe(sealed.dataKey);
  }
}

/** A conflict copy the check staged of the server's text: the text of a version the server held, kept as a note of its own. */
export interface StagedCopy {
  id: string;
  path: string;
  /** True when the copy cannot be synced (rule 5): it stays on this machine and is never sent. */
  kept: boolean;
}

/** What the check found, for the command that ran it to say. */
export interface VerifyResult {
  /** The items whose version on the server the check refused, each once. */
  refused: string[];
  /** Of those, the ones kept aside: this machine has no version of its own for the item. */
  aside: string[];
  /**
   * The items whose push-back was staged now: over a refused version, or over a concurrent
   * edit (section 9). This machine's text goes back; the path is that text's. `copy` is the
   * conflict copy staged of the server's version, when it was a concurrent edit.
   */
  staged: { id: string; path: string; copy?: StagedCopy; over?: "concurrent" }[];
  /** Of those, the ones met with nothing to send: the refused container was answered already, the server reports no revision to replace, or this machine's version is over the limit once saved again (rule 5). */
  unanswered: string[];
  /** Of those, the ones ignored because the note's last synced state is a tombstone: the trash copy stays, and nothing is sent. */
  ignored: string[];
  /**
   * The items whose version from the server was not taken as the note, because the trash
   * could not take the text this machine had (section 9): each note keeps its text and is
   * marked, and each run looks at its change again.
   */
  stopped: string[];
}

/** What the check decided on one item. `refused` says whether the version could not be read. */
type Verdict =
  | { kind: "nothing" }
  | { kind: "accepted" }
  | { kind: "replayed" }
  | { kind: "aside" }
  | { kind: "ignored" }
  /**
   * A newer version was not taken as the note: the trash could not take the text this
   * machine had, which goes to the trash first (section 9). The note keeps its text and is
   * marked, and nothing is sent.
   */
  | { kind: "stopped" }
  | { kind: "unanswered"; refused: boolean; copy?: StagedCopy }
  /** `copy` is a conflict copy staged of the server's text; `over` is set when our text was pushed over a valid version that had the text our edit started from (rule 2 of Conflicts), with no copy. */
  | { kind: "pushing"; path: string; refused: boolean; copy?: StagedCopy; over?: "concurrent" };

/** What one pass of the check holds while it runs. */
interface Pass {
  /** The state as the pass holds it: read once, and saved at its end. */
  state: VaultState;
  /** Says whether a path is taken for a conflict copy: by a live note, or by a copy the pass staged. */
  isTaken: () => Promise<(path: string) => boolean>;
  /** Says that the pass staged a conflict copy at `path`. */
  filed: (path: string) => void;
}

/** How many items the check accepts before it saves the state. */
const STATE_SAVE_EVERY = 100;

/**
 * The check on one item, with the key (the format document, section 9), before a live
 * version of the item is shown or searched, in a pull and in a 409 body alike. The
 * cases are tried in the order the document names them:
 *
 * 1. A version that cannot be read is refused: it does not open, its text cannot be read as
 *    a note, or its save count is missing or has another form (`refuse`). The count is no
 *    reason to refuse.
 * 2. A container this machine already synced, back at another revision, is a replay (`replay`).
 * 3. A valid version in a container not in the list, with a count over the highest seen for
 *    the id, or for an id never seen, is newer: it is accepted and becomes the note. The
 *    text this machine had goes to the trash first, when the version has another text; when
 *    the trash cannot take it, the version is not taken (`stopped`). When the last synced
 *    state on this device was a tombstone, the note is marked: back after a delete.
 * 4. A valid version in a container not in the list, with a count lower than the highest or
 *    equal to it in another container, is a concurrent edit (`concurrent`).
 *
 * Nothing is done for an item the cache does not hold live, or that is at a revision this
 * machine already synced.
 */
async function checkItem(cache: VaultCache, account: UnlockedAccount, id: string, now: () => Date, pass: Pass): Promise<Verdict> {
  const { state } = pass;
  const held = cache.item(id);
  if (held?.kind !== "live") return { kind: "nothing" };
  const item = held.item;
  const accepted = cache.accepted(id);
  // A run that stopped between two saves of the check leaves an accepted file without its count. The accepted
  // version carries the count and the container: both are read again and saved at once, so nothing seen is lost.
  if (accepted !== null && state.counts[id] === undefined) {
    const recovered = (await readStoredItem(accepted, account))?.saveCount ?? null;
    if (recovered !== null) {
      state.counts = { ...state.counts, [id]: recovered };
      state.containers = { ...state.containers, [id]: withContainer(state.containers[id], containerSha256(accepted) ?? "") };
      cache.saveState(state);
    }
  }
  // An item handed back at a revision this machine already synced is not a change.
  if (accepted !== null && accepted.revision === item.revision) {
    // A run that took the version and stopped before it saved the state: the note's mark is set now.
    if (state.cameBack?.includes(id) === true) {
      noteCameBack(state, id);
      cache.saveState(state);
    }
    return { kind: "nothing" };
  }
  if (accepted === null && cache.refused(id)?.blob === item.blob) return { kind: "aside" };
  const hash = containerSha256(item);
  const opened = hash === null ? null : await openNoteItem(item, account);
  if (opened !== null && opened.id !== id) return anotherNote(cache, id, item, state);
  const note = opened?.note ?? null;
  const count = note?.saveCount ?? null;
  if (note === null || count === null || hash === null) return refuse(cache, account, id, item, hash, now, pass);
  if ((state.containers[id] ?? []).includes(hash)) return replay(cache, id, item, state);
  const answering = state.outbox.find((entry) => entry.id === id && (entry.answers ?? []).includes(hash));
  if (answering !== null && answering !== undefined) {
    // This very container is already answered by an entry that waits for the push (rule 2 of Conflicts, or a concurrent edit): the version is neither taken as the note nor copied again.
    const staged = state.outbox.find((entry) => entry.copy_of === hash);
    const oursPath = (await openEntry(answering, account)).path;
    if (staged !== undefined) return { kind: "pushing", path: oursPath, refused: false, copy: { id: staged.id, path: (await openEntry(staged, account)).path, kept: staged.state === "kept" } };
    return { kind: "pushing", path: oursPath, refused: false, over: "concurrent" };
  }
  if (count > (state.counts[id] ?? 0)) {
    // Rule 2 of Conflicts holds on this road too: when the version has the text the waiting edit started from, the edit is pushed over it, and the version does not take the note.
    const settled = await overBase(cache, account, id, item, note, hash, now, pass);
    if (settled !== null) return settled;
    // "When a valid version from the server takes the note and its text is another text: ... the container of the last version it synced goes to the trash, as ciphertext, for its 30 days; and the note is marked: an earlier text is in the trash. The trash copy is written first: the version takes the note, and the note gets that mark, only when the copy is on disk." (section 9)
    const kept = await keepEarlierText(cache, account, state, id, accepted, note.content, waitingEdit(state.outbox, id), now);
    if (kept === "stopped" || kept === "unreadable") return { kind: "stopped" };
    // A stop of an earlier run, when the trash was full, is over now.
    state.marks = kept === "kept" ? marksWith(marksWithout(state.marks, id, "trash-full"), id, "earlier-text-in-trash") : marksWithout(state.marks, id, "trash-full");
    // "When the last synced state on this device was a tombstone, this is how the note comes back, the note is then marked: back after a delete" (section 9). Asked before the count of this version is counted as seen: after that, nothing tells a note that comes back from one seen for the first time.
    if (afterDelete(cache, state, id, accepted)) noteCameBack(state, id);
    cache.saveAccepted(item);
    cache.removeRefused(id);
    // An entry that waited to push this machine's version back is no longer the check's: the server's version is good now.
    state.counts = { ...state.counts, [id]: count };
    state.containers = { ...state.containers, [id]: withContainer(state.containers[id], hash) };
    state.outbox = state.outbox.map((entry) => (entry.id === id && entry.answers !== undefined ? withoutAnswers({ ...entry, state: "conflict" }) : entry));
    return { kind: "accepted" };
  }
  return concurrent(cache, account, id, item, note, hash, now, pass);
}

/** The edit of an item that waits in the outbox and is not a push-back: a version of this machine's own, which is never dropped. Undefined when there is none. */
function waitingEdit(outbox: readonly PendingChange[], id: string): PendingChange | undefined {
  return outbox.find((entry) => entry.id === id && entry.answers === undefined && (entry.state === "restore" || entry.base_revision > 0));
}

/**
 * What follows a version that cannot be read (section 9). With a version of this machine's
 * own for the item, the accepted one or an edit of it waiting in the outbox, that version
 * goes back over the refused one, once per refused container: the entry is staged and saved
 * before this returns. A refused container this machine answered already gets nothing. An
 * item whose last synced state is a tombstone is never pushed over: the refused version is
 * ignored, the trash copy stays, and the note is marked. A replace goes out only from a
 * revision of 1 or more: with less, nothing is sent and the note is marked. With neither
 * a version of this machine's nor a tombstone, the refused version is kept aside.
 */
async function refuse(cache: VaultCache, account: UnlockedAccount, id: string, item: VaultItem, hash: string | null, now: () => Date, pass: Pass): Promise<Verdict> {
  const { state } = pass;
  const accepted = cache.accepted(id);
  const waiting = waitingEdit(state.outbox, id);
  const own = accepted !== null || waiting !== undefined;
  if (own && hash !== null && (state.containers[id] ?? []).includes(hash)) return { kind: "unanswered", refused: true };
  if (!own) {
    // An item whose last synced state is a tombstone is never pushed over by this rule: the refused version is ignored, the trash copy stays, and the note is marked (section 9).
    if (afterDelete(cache, state, id, accepted)) {
      state.marks = marksWith(state.marks, id, "refused-version-ignored");
      cache.saveState(state);
      return { kind: "ignored" };
    }
    cache.saveRefused(item);
    return { kind: "aside" };
  }
  // A push-back is a replace: it goes out only from a revision of 1 or more. "With 0 or no revision it sends nothing and marks the note."
  if (hash === null || item.revision < 1) {
    state.marks = marksWith(state.marks, id, "no-revision-to-replace");
    cache.saveState(state);
    return { kind: "unanswered", refused: true };
  }
  // This machine's version is the note it holds, or an edit of it that continues it, keeping it as the base. An edit that waits in conflict with the note did not start from it: sent back over the refused one it would write over the note, and its lines would be gone. It becomes a conflict copy, as it was going to, and the note goes back.
  let edit = waiting;
  if (accepted !== null && waiting?.state === "conflict" && waiting.base_blob !== accepted.blob) {
    const staged = await stageCopy(account, await openEntry(waiting, account), id, now, await pass.isTaken());
    pass.filed(staged.path);
    state.outbox = withEntry(withoutEntry(state.outbox, id), staged.entry);
    edit = undefined;
    // The edit became a conflict copy: the note says so (section 9).
    state.marks = marksWith(state.marks, id, "your-edit-is-a-conflict-copy");
  }
  const ours = edit === undefined ? await readStoredItem(accepted as VaultItem, account) : await openEntry(edit, account);
  if (ours === null) return { kind: "unanswered", refused: true };
  const answers = [...new Set([...(state.outbox.find((entry) => entry.id === id)?.answers ?? []), hash])];
  const entry = await stageAnswer(cache, account, id, item.revision, answers, ours.content, now, state);
  if (entry === null) return { kind: "unanswered", refused: true };
  state.outbox = withEntry(state.outbox, entry);
  state.marks = { ...state.marks, [id]: withMark(state.marks[id], "refused-version") };
  cache.saveState(state);
  return { kind: "pushing", path: ours.path, refused: true };
}

/**
 * The entry that puts this machine's text back over a version the server holds: the text
 * sealed again with a count one over the highest seen for the id, on the revision the
 * server reports, answering the given containers. An entry that already waits for the id
 * and has that count goes back as it is. Null when the text would be over the limit once
 * saved again (rule 5).
 */
async function stageAnswer(cache: VaultCache, account: UnlockedAccount, id: string, revision: number, answers: string[], content: string, now: () => Date, state: VaultState, serverCount?: number): Promise<PendingChange | null> {
  const existing = state.outbox.find((entry) => entry.id === id);
  // The count is one over the highest of any count seen for the id, the count of a version this machine holds and has not pushed (an edit, not an answer and not a copy), and the count of the valid version from the server that made the save (section 9, "The save count").
  const above = state.outbox.filter((entry) => entry.id === id && entry.answers === undefined && entry.is_copy !== true).map((entry) => entry.save_count ?? 0);
  if (serverCount !== undefined) above.push(serverCount);
  const wanted = Math.max(state.counts[id] ?? 0, ...above) + 1;
  try {
    if (existing === undefined) return await sealEntry(cache, account, { id, baseRevision: revision, state: "restore", answers, content, above }, now);
    // An entry that already answers is the version saved once more: with a count at or above the one wanted, it goes back as it is.
    if (existing.answers !== undefined && (existing.save_count ?? 0) >= wanted) return { ...existing, state: "restore", base_revision: revision, answers };
    return await sealEntry(cache, account, { id, baseRevision: revision, state: "restore", answers, content, above, sealedAt: existing.sealed_at }, now);
  } catch (error) {
    // Rule 5: this machine's version, saved again with its next count, would be over the limit.
    if (error instanceof NoteTooLargeError) return null;
    throw error;
  }
}

/**
 * A replay (format document, section 9): a container this machine already synced, handed
 * back at another revision. It gets nothing: it is never shown. The
 * revision is remembered, so that this machine's next push for the id uses it: the accepted
 * version, which is that text or a later one, takes that revision, and an entry of the
 * outbox takes it as its base and keeps its state. The pull has no key, so it called an
 * entry of the id a conflict as soon as the revision moved. When the server holds no change
 * the entry has not seen, it is what it was: an edit again when the accepted version is the
 * one the edit started from, and an edit over a delete when the note is in the trash.
 */
function replay(cache: VaultCache, id: string, item: VaultItem, state: VaultState, mark: "replayed-version" | "another-note" = "replayed-version"): Verdict {
  const accepted = cache.accepted(id);
  if (accepted !== null && accepted.revision !== item.revision) cache.saveAccepted({ ...accepted, revision: item.revision, seq: item.seq, updated_at: item.updated_at });
  state.marks = { ...state.marks, [id]: withMark(state.marks[id], mark) };
  state.outbox = state.outbox.map((entry) => {
    if (entry.id !== id || entry.state === "kept") return entry;
    // A create is never re-aimed at a version of another note, so it cannot write over one: its 409 makes it a conflict copy with a new id.
    if (mark === "another-note" && entry.base_revision === 0) return entry;
    const again = conflictUndone(entry, accepted, cache.trash(id) !== null);
    return { ...entry, base_revision: item.revision, ...(again === null ? {} : { state: again }) };
  });
  cache.saveState(state);
  return { kind: "replayed" };
}

/**
 * A version whose meta has no id, or another than the id it came under (format document,
 * section 9, "A container of another note"). It gets nothing, as a replay: never shown,
 * kept or answered. A note this machine holds is marked and remembers the revision, so
 * its next push uses it; for one it does not hold, nothing is recorded.
 */
function anotherNote(cache: VaultCache, id: string, item: VaultItem, state: VaultState): Verdict {
  const held = cache.accepted(id) !== null || cache.refused(id) !== null || cache.trash(id) !== null || state.counts[id] !== undefined || state.marks[id] !== undefined || state.outbox.some((entry) => entry.id === id);
  return held ? replay(cache, id, item, state, "another-note") : { kind: "replayed" };
}

/**
 * What an entry the pull called a conflict is again, now that the server holds a replay
 * and so no change the entry has not seen: null when it stays a conflict. With no accepted
 * version and the note in the trash, it was an edit over a delete. With an accepted version
 * that is the one the edit started from, it was an edit.
 */
function conflictUndone(entry: PendingChange, accepted: VaultItem | null, trashed: boolean): PendingChange["state"] | null {
  if (entry.state !== "conflict") return null;
  if (accepted === null) return trashed ? "restore" : null;
  return entry.base_blob !== undefined && accepted.blob === entry.base_blob ? "pending" : null;
}

/**
 * A concurrent edit (format document, section 9, "Versions that did not see each other"): a
 * valid version in a container this device never synced, with a count lower than the highest
 * seen for the id, or equal to it in another container. It is never refused and never
 * dropped, and it never replaces a text this device holds.
 *
 * - After a delete it brings the note back: it is the note, the device counts on from
 *   its count, and the note is marked: back after a delete. The trash copy stays. An
 *   edit of ours that waited to put the note back becomes a conflict copy, as any
 *   conflict does.
 * - On a note this device holds, its own text stays, whether that is an edit of ours that
 *   is not pushed or the last version this device synced. With the same text, the version
 *   is this device's own: nothing is saved, no copy and no new mark, and only the
 *   revision is remembered. With an edit of ours and the text that edit started from,
 *   rule 2 of Conflicts holds (`overBase`): the edit is saved once more and pushed over,
 *   and no copy is made.
 * - Otherwise our text is saved once more and pushed on the revision the server reports
 *   (only from a revision of 1 or more), and the other version's text becomes a conflict
 *   copy, once per container. A copy that cannot be synced is kept on this machine.
 */
async function concurrent(cache: VaultCache, account: UnlockedAccount, id: string, item: VaultItem, note: Note, hash: string, now: () => Date, pass: Pass): Promise<Verdict> {
  const { state } = pass;
  const accepted = cache.accepted(id);
  const waiting = waitingEdit(state.outbox, id);
  /** The version is the note, and the device remembers `count` as the highest it synced for the id. */
  const takeAsTheNote = (count: number): void => {
    cache.saveAccepted(item);
    cache.removeRefused(id);
    state.counts = { ...state.counts, [id]: count };
    state.containers = { ...state.containers, [id]: withContainer(state.containers[id], hash) };
  };
  if (accepted === null) {
    // After a delete the device counts on from the version's count (section 9, "After a delete, the note can come back"), and the note is marked: back after a delete. That the count is not over the highest seen says a version of the item was synced here before, and none is held now: the last synced state was a tombstone.
    takeAsTheNote(note.saveCount as number);
    noteCameBack(state, id);
    if (waiting !== undefined) {
      const { base_blob: _blob, base_dek_wrapped: _dek, ...edit } = waiting;
      state.outbox = withEntry(state.outbox, { ...edit, state: "conflict", base_revision: item.revision });
    }
    return { kind: "accepted" };
  }
  // The text this device holds: the edit it has not pushed, or the last version it synced (section 9, "On a note this device holds, its own text stays").
  const ours = waiting !== undefined ? await openEntry(waiting, account) : await readStoredItem(accepted, account);
  if (ours === null) {
    // Nothing can be read of our text: nothing can be said of the two, and nothing is sent.
    cache.saveState(state);
    return { kind: "unanswered", refused: false };
  }
  if (sameNoteText(ours.content, note.content)) {
    // The version is this device's own text: nothing is saved, no copy and no new mark. The note is kept as it is, and only the revision the server reports is remembered.
    cache.saveAccepted({ ...accepted, revision: item.revision, seq: item.seq, updated_at: item.updated_at });
    state.containers = { ...state.containers, [id]: withContainer(state.containers[id], hash) };
    if (waiting !== undefined) {
      // The edit goes on as the edit it is, on that revision, when it started from the version this device holds.
      const again = conflictUndone(waiting, accepted, false);
      state.outbox = withEntry(state.outbox, { ...waiting, base_revision: item.revision, ...(again === null ? {} : { state: again }) });
    }
    cache.saveState(state);
    return { kind: "accepted" };
  }
  const settled = await overBase(cache, account, id, item, note, hash, now, pass);
  if (settled !== null) return settled;
  // Otherwise our text is saved once more and pushed over, and the other version's text becomes a conflict copy, once per container: the copy remembers the container.
  state.marks = { ...state.marks, [id]: withMark(state.marks[id], "concurrent-edit") };
  const existing = state.outbox.find((entry) => entry.id === id);
  let copy: StagedCopy | undefined;
  const stagedBefore = state.outbox.find((entry) => entry.copy_of === hash);
  if (stagedBefore === undefined) {
    const staged = await stageCopy(account, note, id, now, await pass.isTaken(), hash);
    pass.filed(staged.path);
    copy = { id: staged.entry.id, path: staged.path, kept: staged.kept };
    state.outbox = withEntry(state.outbox, staged.entry);
  } else {
    // A pass that meets the version again, before the push sent the copy: the same copy goes with the push-back.
    copy = { id: stagedBefore.id, path: (await openEntry(stagedBefore, account)).path, kept: stagedBefore.state === "kept" };
  }
  /** Nothing more can be sent for the id: the copy is staged, and that is saved. */
  const nothingToSend = (): Verdict => {
    cache.saveState(state);
    return { kind: "unanswered", refused: false, copy };
  };
  // A push-back is a replace: it goes out only from a revision of 1 or more. "With 0 or no revision it sends nothing and marks the note."
  if (item.revision < 1) {
    state.marks = marksWith(state.marks, id, "no-revision-to-replace");
    return nothingToSend();
  }
  const answers = [...new Set([...(existing?.answers ?? []), hash])];
  const entry = await stageAnswer(cache, account, id, item.revision, answers, ours.content, now, state, note.saveCount as number);
  if (entry === null) return nothingToSend();
  state.outbox = withEntry(state.outbox, entry);
  cache.saveState(state);
  return { kind: "pushing", path: ours.path, refused: false, copy, over: "concurrent" };
}

/**
 * Rule 2 of Conflicts (section 9): the version from the server has the text the waiting
 * edit started from, which is the last version this device synced and still holds.
 * Nothing changed for the edit: it is saved once more, above the highest of any count
 * seen, its own count and the count of that version, and pushed over that version. No
 * copy is made, and that container is remembered as answered. Null when the rule does
 * not hold.
 */
async function overBase(cache: VaultCache, account: UnlockedAccount, id: string, item: VaultItem, note: Note, hash: string, now: () => Date, pass: Pass): Promise<Verdict | null> {
  const { state } = pass;
  const waiting = waitingEdit(state.outbox, id);
  const accepted = cache.accepted(id);
  // A replace goes out only from a revision of 1 or more.
  if (waiting === undefined || accepted === null || item.revision < 1) return null;
  const base = await readStoredItem(accepted, account);
  if (base === null || !sameNoteText(base.content, note.content)) return null;
  const edit = await openEntry(waiting, account);
  if (edit === null) return null;
  const entry = await stageAnswer(cache, account, id, item.revision, [hash], edit.content, now, state, note.saveCount as number);
  if (entry === null) {
    // Rule 5: saved again with its next count, the edit would be over the limit, so nothing is sent for it.
    cache.saveState(state);
    return { kind: "unanswered", refused: false };
  }
  state.outbox = withEntry(state.outbox, entry);
  cache.saveState(state);
  return { kind: "pushing", path: edit.path, refused: false, over: "concurrent" };
}

/** A conflict copy staged in the outbox, sealed: its entry, its path and text, and whether it can be sent. */
interface StagedCopyEntry {
  entry: PendingChange;
  path: string;
  content: string;
  /** The size of the copy's container once sealed. */
  size: number;
  kept: boolean;
}

/**
 * A conflict copy of a version's text (format document, section 9): a new item with that
 * text, a save count of 1, the name of a conflict copy and `dx-conflict-copy-of` set to
 * `originId`. It is sealed and staged in the outbox, for the push to send. The size comes
 * first, as before any save (rule 5): over the limit for one item, it is kept, sealed, as a
 * note that is not pushed.
 */
async function stageCopy(account: UnlockedAccount, note: Note, originId: string, now: () => Date, isTaken: (path: string) => boolean, copiedFrom?: string): Promise<StagedCopyEntry> {
  const copy = conflictCopy(note, originId, now(), isTaken);
  const id = newItemId();
  const size = sealedSize(copy.content, copy.path, id);
  const kept = size > ITEM_MAX_CONTAINER_BYTES;
  const sealed = await sealItem(utf8Encode(copy.content), noteMeta(copy.path, id), account);
  try {
    const entry: PendingChange = {
      id,
      has_id: true,
      base_revision: 0,
      dek_wrapped: b64urlEncode(sealed.dekWrapped),
      blob: Buffer.from(sealed.container).toString("base64"),
      sealed_at: now().toISOString(),
      state: kept ? "kept" : "pending",
      save_count: 1,
      is_copy: true,
      ...(kept ? { kept_because: "too-large" as const } : {}),
      ...(copiedFrom === undefined ? {} : { copy_of: copiedFrom }),
    };
    return { entry, path: copy.path, content: copy.content, size, kept };
  } finally {
    wipe(sealed.dataKey);
  }
}

/** An entry without the refused containers it answered. */
function withoutAnswers(entry: PendingChange): PendingChange {
  const { answers: _answered, ...rest } = entry;
  return rest as PendingChange;
}

/** A list of marks with `mark` in it, once. */
function withMark(marks: readonly Mark[] | undefined, mark: Mark): Mark[] {
  return marks?.includes(mark) === true ? [...marks] : [...(marks ?? []), mark];
}

/** The marks of every item with those of `id` holding each of `marks`, once. */
function marksWith(all: Record<string, Mark[]>, id: string, ...marks: Mark[]): Record<string, Mark[]> {
  return { ...all, [id]: marks.reduce((list, mark) => withMark(list, mark), all[id]) };
}

/** The marks of every item without those of `id` that told of a wait: the wait is over. An item left with no mark has no key. */
function marksSettled(all: Record<string, Mark[]>, id: string): Record<string, Mark[]> {
  const marks = all[id];
  if (marks === undefined || !marks.some((mark) => WAITING_MARKS.has(mark))) return all;
  const rest = marks.filter((mark) => !WAITING_MARKS.has(mark));
  const next = { ...all };
  if (rest.length === 0) delete next[id];
  else next[id] = rest;
  return next;
}

/** The marks of every item without those of `id` that are among `marks`. An item left with no mark has no key. The same object when there was nothing to remove. */
function marksWithout(all: Record<string, Mark[]>, id: string, ...marks: Mark[]): Record<string, Mark[]> {
  const held = all[id];
  if (held === undefined) return all;
  const rest = held.filter((mark) => !marks.includes(mark));
  if (rest.length === held.length) return all;
  const next = { ...all };
  if (rest.length === 0) delete next[id];
  else next[id] = rest;
  return next;
}

/**
 * The text this machine had for an item goes to the trash before a version from the server
 * takes the note with another text (section 9, "When a version from the server takes the
 * note"): the container of the last version this machine synced, as ciphertext. Nothing is
 * to be kept when there is no such version (a first version, or a note that comes back
 * after a delete: the copy of the delete is in the trash already), or when the version has
 * the same text as the note had, the save count line left out: nothing is replaced. The
 * text the note had is the edit this machine holds and has not pushed, when it has one,
 * and otherwise the last version it synced.
 *
 * Answers `kept` when the copy is on disk or was in the trash already, and `none` when
 * nothing was to be kept. Answers `stopped` when the trash could not take the copy: then
 * the version does not take the note, the device keeps the text it has, and the note is
 * marked (here, and the state is saved): the trash is full. The other marks are the
 * caller's to set.
 */
async function keepEarlierText(
  cache: VaultCache,
  account: UnlockedAccount,
  state: VaultState,
  id: string,
  accepted: VaultItem | null,
  taken: string,
  waiting: PendingChange | undefined,
  now: () => Date,
): Promise<"kept" | "none" | "unreadable" | "stopped"> {
  if (accepted === null) return "none";
  const earlier = await readStoredItem(accepted, account);
  // Section 9 ("Deletes"): a container of this device that does not open never goes to the trash; the note stays unpushed and is marked unreadable, and the server change does not take the note.
  if (earlier === null) {
    state.marks = marksWith(state.marks, id, "unreadable-local");
    cache.saveState(state);
    return "unreadable";
  }
  const shown = waiting === undefined ? earlier : ((await openEntry(waiting, account)) ?? earlier);
  if (sameNoteText(shown.content, taken)) return "none";
  if (cache.addTrashCopy(accepted, "replaced", now()) !== "failed") return "kept";
  state.marks = marksWith(state.marks, id, "trash-full");
  cache.saveState(state);
  return "stopped";
}

/**
 * Whether the last synced state of an item on this device was a tombstone, now that a
 * live version of it is here: the state remembers that the version arrived over the
 * tombstone, or the device synced a version of the item before and holds none now, or it
 * keeps the delete's trash copy.
 */
function afterDelete(cache: VaultCache, state: VaultState, id: string, accepted: VaultItem | null): boolean {
  return state.cameBack?.includes(id) === true || (accepted === null && (state.counts[id] !== undefined || cache.trash(id) !== null));
}

/**
 * The note comes back after a delete (section 9, "Versions that did not see each other"):
 * it is marked so, and the item leaves the list of those that came back. The state is the
 * caller's to save.
 */
function noteCameBack(state: VaultState, id: string): void {
  state.cameBack = withoutId(state.cameBack, id);
  state.marks = marksWith(state.marks, id, "back-after-delete");
}

/**
 * The check on everything the cache holds, with the key: what a command runs after a pull,
 * under the lock of the vault's folder. It stages the push-backs and the copies of
 * concurrent versions, and says which; sending them is the push's part. The state is read
 * once and saved at most once per STATE_SAVE_EVERY accepted items, and once at the end of
 * the pass. A run that stops between two saves loses nothing: an accepted file without its
 * count is looked at again.
 */
export async function verifyUnlocked(cache: VaultCache, account: UnlockedAccount, opts: SyncClock = {}): Promise<VerifyResult> {
  const now = opts.now ?? (() => new Date());
  const result: VerifyResult = { refused: [], aside: [], staged: [], unanswered: [], ignored: [], stopped: [] };
  const state = cache.state();
  /** Accepted items whose count is not saved yet. */
  let unsaved = 0;
  const save = (): void => {
    if (unsaved === 0) return;
    cache.saveState(state);
    unsaved = 0;
  };
  /** Where a conflict copy may be filed: no live note has the path, and no copy staged in this pass. The index is built when it is first needed. */
  let live: VaultIndex | null = null;
  const filed = new Set<string>();
  const pass: Pass = {
    state,
    isTaken: async () => {
      live ??= await buildIndex(cache, account);
      return (path: string) => live?.hasPath(path) === true || filed.has(pathKey(path));
    },
    filed: (path: string) => void filed.add(pathKey(path)),
  };
  for (const id of cache.itemIds()) {
    const verdict = await checkItem(cache, account, id, now, pass);
    if (verdict.kind === "nothing" || verdict.kind === "replayed") continue;
    // The trash could not take the text the note had (or local container unreadable): its change is not taken, the note is marked, and the state was saved there.
    if (verdict.kind === "stopped") {
      if (state.marks[id]?.includes("trash-full")) queueRefetch(cache, id, now);
      result.stopped.push(id);
      continue;
    }
    if (verdict.kind === "accepted") {
      if (state.refetch?.[id] !== undefined) clearRefetch(cache, id);
      unsaved += 1;
      if (unsaved >= STATE_SAVE_EVERY) save();
      continue;
    }
    // A push-back, or a concurrent edit with a copy, saved the whole state as it staged its entries, counts accepted in this pass included.
    if (verdict.kind === "aside" || verdict.kind === "ignored") {
      result.refused.push(id);
      if (verdict.kind === "aside") result.aside.push(id);
      else result.ignored.push(id);
      continue;
    }
    // A push-back, or a concurrent edit with a copy, saved the whole state as it staged its entries, counts accepted in this pass included.
    if (verdict.kind === "pushing" || verdict.copy !== undefined) unsaved = 0;
    if (verdict.refused) result.refused.push(id);
    if (verdict.kind === "unanswered") result.unanswered.push(id);
    else result.staged.push({ id, path: verdict.path, ...(verdict.copy === undefined ? {} : { copy: verdict.copy }), ...(verdict.copy === undefined && verdict.over !== undefined ? { over: verdict.over } : {}) });
  }
  save();
  return result;
}

export interface PushDependencies {
  /** Unlocks the account key when the push first needs it: the check on what it pulled or on the item in a 409 answer, a conflict, or a new note whose path must be checked. */
  unlock?: () => Promise<UnlockedAccount>;
  /**
   * True when a key is at hand that needs no prompt: the push checks what it pulled before
   * it sends anything, and files an edit over a tombstone at the next free path. Without
   * one, that edit goes out as it was sealed: a path is inside the container.
   */
  keyAtHand?: boolean;
  /** Unused (429 no longer sleeps or retries; kept optional so existing callers stay compatible). */
  wait?: (seconds: number) => Promise<void>;
  /** The clock. Default: the system clock. */
  now?: () => Date;
}

export interface PushResult {
  /** The entries the server accepted, with the revision it gave each. */
  pushed: { id: string; revision: number }[];
  /** Of `pushed`, the ones that were conflict copies: made in this push, or left waiting by an earlier one. */
  pushedCopies: string[];
  /**
   * Of `pushed`, the ones that put a deleted note back: it was deleted on another device,
   * and an edit made here brings it back. `path` is there when the note got the next free
   * path, because another live note on this device had its own (section 9).
   */
  restored: { id: string; revision: number; path?: string }[];
  /** Of `pushed`, the ones that put this machine's version back over a refused one on the server. */
  repaired: Repaired[];
  /** Conflict copies that are never sent, kept on this machine: the server refused their create, or they are too large to sync. */
  kept: { id: string; path: string; because: "changed" | "path-taken" | "concurrent" }[];
  /**
   * The conflict copies made and accepted. `because` says whose text became a copy and
   * why: `changed`, the local text, because the note changed on the server; `path-taken`,
   * the local text, because a note with the same path was already there and this machine had
   * not pulled it; `concurrent`, the server's text of a concurrent edit, while this
   * machine's own text stayed the note.
   */
  conflictCopies: { id: string; path: string; because: "changed" | "path-taken" | "concurrent" }[];
  /** The entries dropped because the server's text and the local text were the same. */
  sameText: number;
  /** The entries the server holds no row for any more (404 `item_not_found` on a replace): each is kept and sent as a create by the next push. */
  recreate: { id: string }[];
  /**
   * The entries this push left waiting, because the trash could not take the text their
   * note had before a change from the server (section 9): for them nothing was copied and
   * nothing was sent. Each note keeps its text and is marked, and a later push carries out
   * the rule once the trash has room. The other entries went.
   */
  notCarried: { id: string; path: string }[];
  /**
   * Every note of the vault the trash still leaves behind (section 9), with its path when
   * the key could read it: each keeps its text and is marked, and a later run takes its
   * change once the trash has room. A command that was asked to change something says them
   * and fails, whatever this run sent. A marked id whose note is gone has nothing to take
   * any more, and is not behind.
   */
  behind?: { id: string; path: string | null }[];
  /** The entries still in the outbox when the push stopped, to be sent by a later push. A kept copy is not among them. */
  waiting: number;
  /** Why the push stopped, as the sentence the CLI and the tools show. Absent when it ran to the end. */
  failure?: string;
  /** The lines about files of the trash that this run skipped: a file that is not a copy, a copy that cannot be read. Set only when there are some. */
  warnings?: string[];
}

type Sent =
  | { outcome: "pushed"; meta: VaultItemMeta }
  /** The server kept another version: the item as it is now, when the answer carried it. */
  | { outcome: "conflict"; current: VaultChange | null; message: string }
  /** Nothing was written and the push must stop. `errorKind` names a section 9 API error that needs its own mark/hold. */
  | { outcome: "stopped"; message: string; errorKind?: VaultClientError["kind"]; retryAfterSeconds?: number | null }
  /** The server holds no row for the id (404 `item_not_found` on a replace): the version is kept, and the next run sends it as a create. */
  | { outcome: "no-row" };

/** Why a push stops when a note it was putting back changed on the server once too often. */
const CHANGED_AGAIN = `The note changed again on the server while it was being put back; nothing was overwritten. ${KEPT_NOTE_SENTENCE}`;
/** Why a push stops when the server would not take the create of a conflict copy. The copy is named, so the user finds it on this machine. */
const COPY_KEPT = (path: string): string => `The conflict copy "${path}" was not saved: the server already holds another note under that item. It is kept on this machine and is not pushed again.`;
/** Why a push stops at a conflict copy that cannot be synced: its container would be over the limit for one item (rule 5). */
const TOO_LARGE_COPY = (size: number, path: string): string => `The conflict copy "${path}" is too large to sync: once sealed it would be ${size} bytes, over the limit of ${ITEM_MAX_CONTAINER_BYTES} bytes for one item. It is kept on this machine and is not pushed.`;

/**
 * A failure of the network that stops a push, with the kept sentence at its end: what
 * waits in the outbox still waits, and `push` sends it when the server can be reached.
 */
function networkStopped(error: VaultClientError): VaultClientError {
  // Wrapped once already: the sentence is not said twice.
  if (error.message.includes(KEPT_NOTE_SENTENCE)) return error;
  return new VaultClientError(`${error.message.replace(/[.?!]?$/, ".")} ${KEPT_NOTE_SENTENCE}`, error.kind, {
    status: error.status,
    code: error.code,
    numbers: error.numbers,
    current: error.current,
    currentRevision: error.currentRevision,
    retryAfterSeconds: error.retryAfterSeconds,
  });
}

/**
 * Sends one entry with the revision it is based on. On 429, returns immediately with the
 * Retry-After seconds (section 9: no sleep, no retry; the run ends and writes wait until
 * that time in later runs).
 */
async function sendEntry(cache: VaultCache, entry: PendingChange): Promise<Sent> {
  try {
    const { container, dekWrapped } = sealedParts(entry);
    return { outcome: "pushed", meta: await putItem(cache.vaultId, entry.id, { container, dekWrapped, expectedRevision: entry.base_revision }) };
  } catch (error) {
    if (!(error instanceof VaultClientError)) throw error;
    if (error.kind === "conflict") return { outcome: "conflict", current: error.current, message: error.message };
    // A replace the server answers 404 item_not_found: it holds no row for the id (section 9, "Other answers to a write").
    if (error.kind === "item_not_found" && entry.base_revision > 0) return { outcome: "no-row" };
    if (error.kind === "rate_limited") return { outcome: "stopped", message: rateLimitedMessage(error.retryAfterSeconds), errorKind: "rate_limited", retryAfterSeconds: error.retryAfterSeconds };
    if (error.kind === "network") return { outcome: "stopped", message: networkStopped(error).message, errorKind: "network" };
    return { outcome: "stopped", message: error.message, errorKind: error.kind };
  }
}

/**
 * The server took an entry: the item it holds is now the accepted version, the count of
 * that version is one this machine synced, and the container this machine pushed and the
 * refused containers the entry answered are remembered for the id. Returns the state
 * without the entry.
 */
function recordTaken(cache: VaultCache, entry: PendingChange, meta: VaultItemMeta): VaultState {
  const item: VaultItem = { ...meta, deleted: false, dek_wrapped: entry.dek_wrapped, blob: entry.blob };
  cache.saveItem(item);
  cache.saveAccepted(item);
  cache.removeRefused(entry.id);
  // The trash keeps what it holds: a copy that came back stays for the rest of its 30 days (section 9, "Deletes").
  const state = cache.state();
  const counts = { ...state.counts };
  if (entry.save_count !== null && entry.save_count > (counts[entry.id] ?? 0)) counts[entry.id] = entry.save_count;
  // The refused containers the entry answered come first: this machine met them before it pushed the answer.
  const containers = { ...state.containers, [entry.id]: withContainer(state.containers[entry.id], ...(entry.answers ?? []), containerSha256(entry) ?? "") };
  // A mark that told of a wait for the entry is gone with the wait. So is the memory of a version that came back over a tombstone: the item is live by this machine's own push now.
  const next: VaultState = { ...state, counts, containers, outbox: withoutEntry(state.outbox, entry.id), marks: marksSettled(state.marks, entry.id), cameBack: withoutId(state.cameBack, entry.id) };
  cache.saveState(next);
  return next;
}

/** Pushes a vault's outbox, as the only process syncing that vault: it pulls first. */
export async function pushVault(vaultId: string, proc: ProcessView, deps: PushDependencies = {}, only?: readonly string[]): Promise<PushResult> {
  const cache = new VaultCache(vaultId);
  return withLock(cache.dir, proc, () => pushUnlocked(cache, deps, only));
}

/**
 * Pulls, then pushes: what `dropitx vault push` does. With `only`, it sends those entries
 * and leaves the rest. The check on what the pull brought is the push's, when a key is at hand.
 */
export async function pushUnlocked(cache: VaultCache, deps: PushDependencies = {}, only?: readonly string[]): Promise<PushResult> {
  try {
    await pullUnlocked(cache, { now: deps.now });
  } catch (error) {
    // The pull of a push that fails on the network stops the push: nothing was sent, and everything in the outbox stays.
    if (error instanceof VaultClientError && error.kind === "network") throw networkStopped(error);
    // Section 9: 400, 401, 403, 404 vault_not_found or 429 on pull already marked the waiting entries; return the failure cleanly.
    if (error instanceof VaultClientError && (error.kind === "bad_request" || error.kind === "auth" || error.kind === "no_key" || error.kind === "team_key" || error.kind === "scope" || error.kind === "vault_not_found" || error.kind === "rate_limited")) {
      const state = cache.state();
      return {
        pushed: [],
        pushedCopies: [],
        restored: [],
        repaired: [],
        kept: [],
        conflictCopies: [],
        sameText: 0,
        recreate: [],
        notCarried: [],
        waiting: state.outbox.filter((entry) => entry.state !== "kept").length,
        failure: error.message,
      };
    }
    throw error;
  }
  const result = await pushPulled(cache, deps, only);
  const said = cache.takeSkippedFiles();
  if (said.length > 0) result.warnings = said;
  return result;
}

/**
 * Pushes into a cache whose folder the caller has locked and that was pulled already: the
 * outbox oldest first, including the push-backs the check stages meanwhile. With a key at
 * hand, what the cache holds is checked before anything is sent; a caller that ran the
 * check itself passes no such key. With `only`, it sends those entries and leaves the rest.
 * It stops at the first failure, keeping that entry and the ones after it.
 */
export async function pushPulled(cache: VaultCache, deps: PushDependencies = {}, only?: readonly string[]): Promise<PushResult> {
  const now = deps.now ?? (() => new Date());
  let unlocking: Promise<UnlockedAccount> | null = null;
  /** The account key, unlocked once, the first time the push cannot do without it. */
  const key = async (): Promise<UnlockedAccount> => {
    if (!deps.unlock) throw new Error("This push needs the account key: a note is in conflict, or a new note's path must be checked.");
    unlocking ??= deps.unlock();
    return unlocking;
  };

  let state: VaultState = cache.state();
  const result: PushResult = { pushed: [], pushedCopies: [], restored: [], repaired: [], kept: [], conflictCopies: [], sameText: 0, recreate: [], notCarried: [], waiting: 0 };
  // Section 9: a 429 Retry-After hold holds across runs until its time passes.
  const initialHold = holdSecondsLeft(state, now());
  if (initialHold !== null) {
    state = markOutbox(state, "rate-limited");
    cache.saveState(state);
    result.failure = rateLimitedMessage(initialHold.seconds);
    result.waiting = state.outbox.filter((entry) => entry.state !== "kept").length;
    return result;
  }
  if (state.writeHoldUntil !== undefined) {
    const { writeHoldUntil: _expired, ...cleared } = state;
    state = cleared;
    cache.saveState(state);
  }
  /** The entries that are new notes whose path a live note already has: their copy is not about a change on the server. */
  const pathTaken = new Set<string>();
  /** The paths of the copies this push made, so two of one note never share a path. */
  const taken = new Set<string>();
  /** The path of this machine's version for each push-back, as the check read it, so the result can name it. */
  const paths = new Map<string, string>();
  /** The push-backs the check stages during this push. Each is sent in it, even when `only` names other entries: a refused version is answered at once, and a concurrent edit gets its copy. */
  const stagedHere = new Set<string>();
  /** The conflict copies the check staged of the server's text: by the id of the push-back they belong to, and by their own id. */
  const copies = new Map<string, StagedCopy>();
  const copyById = new Map<string, StagedCopy>();
  /** The push-backs that went over a valid version with the text our edit started from (rule 2 of Conflicts): no copy was made, and the sentence says so. */
  const overs = new Set<string>();
  /** The items whose change from the server was not taken, because the trash could not take the text the note had: for them no rule that needs that copy is carried out in this push (section 9). */
  const stopped = new Set<string>();
  /** Notes a copy the check staged with the push-back it belongs to: it is sent in this push, or said to be kept. */
  const stagedCopy = (of: string, copy: StagedCopy): void => {
    copies.set(of, copy);
    copyById.set(copy.id, copy);
    taken.add(pathKey(copy.path));
    if (copy.kept) result.kept.push({ id: copy.id, path: copy.path, because: "concurrent" });
    else stagedHere.add(copy.id);
  };
  /** The edits over a tombstone that went out at another path, and that path: the result names them. */
  const movedPaths = new Map<string, string>();
  /** The check, once, the first time it is needed: what was pulled is looked at before anything is sent over it or copied over it. */
  let checked = false;
  const check = async (account: UnlockedAccount): Promise<void> => {
    if (checked) return;
    checked = true;
    const found = await verifyUnlocked(cache, account, { now });
    for (const id of found.stopped) stopped.add(id);
    for (const back of found.staged) {
      paths.set(back.id, back.path);
      stagedHere.add(back.id);
      if (back.copy !== undefined) stagedCopy(back.id, back.copy);
      if (back.over === "concurrent") overs.add(back.id);
    }
    state = cache.state();
    // A push-back staged earlier and still waiting has its path read now, so the result can name it.
    for (const entry of state.outbox) {
      if (entry.answers !== undefined && !paths.has(entry.id)) paths.set(entry.id, (await openEntry(entry, account)).path);
    }
  };
  if (deps.keyAtHand) await check(await key());

  const sent = new Set<string>();
  let failure: string | null = null;
  for (;;) {
    failure = null;
    // A kept copy is never sent. Entries previously refused with 400 or 413 item_too_large are kept on this machine and not sent again automatically (section 9).
    const next = oldestFirst(state.outbox).find((entry) => {
      if (entry.state === "kept" || sent.has(entry.id)) return false;
      if (only !== undefined && !only.includes(entry.id) && !stagedHere.has(entry.id)) return false;
      const marks = state.marks[entry.id] ?? [];
      return !marks.includes("server-refused") && !marks.includes("item-too-large");
    });
    if (next === undefined) {
      if (only === undefined && failure === null) {
        const skippedRefused = oldestFirst(state.outbox).find((entry) => {
          const marks = state.marks[entry.id] ?? [];
          return entry.state !== "kept" && marks.includes("server-refused");
        });
        if (skippedRefused !== undefined) failure = `The server refused the request for item ${skippedRefused.id}. ${KEPT_NOTE_SENTENCE}`;
      }
      break;
    }
    sent.add(next.id);
    let entry = state.outbox.find((other) => other.id === next.id)!;

    if (entry.is_copy !== true && entry.state === "pending" && entry.base_revision === 0) {
      // A new note must not take the path of a live one. Paths are inside the containers, so only the
      // key can tell, and the notes it is checked against are the accepted ones: the check runs first.
      const account = await key();
      await check(account);
      const local = await openEntry(entry, account);
      const holder = (await buildIndex(cache, account)).noteAt(local.path);
      if (holder !== null && holder.id !== entry.id) {
        pathTaken.add(entry.id);
        entry = { ...entry, state: "conflict" };
        state = { ...state, outbox: withEntry(state.outbox, entry) };
        cache.saveState(state);
      }
    }
    /** Set once the edit over a tombstone was looked at: its count and its path are right. */
    let filed = false;
    /** The requests this run sent for the item: at most MAX_REQUESTS_PER_ITEM, whatever the server answered (rule 19). */
    let spent = 0;
    /** Rule 19: the item has no request left in this run. The last 409 body is left for the next run: its revision is kept, and the note is marked. */
    const leftForNextRun = (): string => {
      state = { ...state, marks: { ...state.marks, [entry.id]: withMark(state.marks[entry.id], "left-for-next-run") }, outbox: withEntry(state.outbox, entry) };
      cache.saveState(state);
      return CHANGED_AGAIN;
    };
    settle: for (;;) {
      // Sent as it is until the server takes it or keeps another version. An entry that puts a
      // deleted note back is sent again when the answer shows a tombstone (the first one, or a newer
      // one), as long as the item has a request left in this run (rule 19).
      while (entry.state !== "conflict") {
        if (entry.state === "restore" && entry.base_revision < 1) {
          // The server restores an item only from a revision of 1 or more: nothing is sent, and the note is marked (section 9).
          state = { ...state, outbox: withEntry(state.outbox, entry), marks: marksWith(state.marks, entry.id, "no-revision-to-replace") };
          cache.saveState(state);
          failure = `The server says the note was deleted but gives no revision to put it back from. Nothing was sent. ${KEPT_NOTE_SENTENCE}`;
          break settle;
        }
        // An edit that goes back over a tombstone carries a count one over the highest one seen: it
        // may have been staged before a higher count was synced. With a key at hand it also goes
        // out at the next free path when another live note on this device has its own (section 9).
        // Without one, the sealed entry goes as it is: a path is inside the container, and none can be seen.
        if (entry.state === "restore" && entry.answers === undefined && !filed) {
          filed = true;
          const raise = (entry.save_count ?? 0) < (state.counts[entry.id] ?? 0) + 1;
          if (raise || deps.keyAtHand === true) {
            const account = await key();
            const local = await openEntry(entry, account);
            const live = await buildIndex(cache, account);
            const holder = live.noteAt(local.path);
            const path = holder !== null && holder.id !== entry.id ? nextFreePath(local.path, live.notes.map((other) => other.path)) : local.path;
            if (path !== local.path) movedPaths.set(entry.id, path);
            if (path !== local.path || raise) {
              entry = await sealEntry(cache, account, { id: entry.id, baseRevision: entry.base_revision, content: path === local.path ? local.content : withSaveCount(local.content, path, entry.save_count ?? 0), state: "restore", sealedAt: entry.sealed_at }, now);
              state = { ...state, outbox: withEntry(state.outbox, entry) };
              cache.saveState(state);
            }
          }
        }
        if (entry.has_id !== true) {
          const sealed = await underItsId(await key(), entry);
          if (sealed === null) {
            // Over the limit with the id: nothing is sent. Its text goes the way of a conflict, to a copy that is kept here.
            entry = { ...entry, state: "conflict" };
            state = { ...state, outbox: withEntry(state.outbox, entry) };
            cache.saveState(state);
            break;
          }
          entry = sealed;
          state = { ...state, outbox: withEntry(state.outbox, entry) };
          cache.saveState(state);
        }
        const sentBase = entry.base_revision;
        const restoring = entry.state === "restore" && entry.answers === undefined;
        const answered = await sendEntry(cache, entry);
        spent += 1;
        if (answered.outcome === "stopped") {
          const kind = answered.errorKind;
          if (kind === "rate_limited") {
            const until = holdUntilFromRetryAfter(answered.retryAfterSeconds ?? null, now());
            state = markOutbox({ ...state, outbox: withEntry(state.outbox, entry), writeHoldUntil: until }, "rate-limited");
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "bad_request") {
            state = { ...state, outbox: withEntry(state.outbox, entry), marks: marksWith(state.marks, entry.id, "server-refused") };
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "auth" || kind === "no_key") {
            state = markOutbox({ ...state, outbox: withEntry(state.outbox, entry) }, "auth-required");
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "team_key" || kind === "scope") {
            state = markOutbox({ ...state, outbox: withEntry(state.outbox, entry) }, "key-not-allowed");
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "vault_not_found") {
            state = markOutbox({ ...state, outbox: withEntry(state.outbox, entry) }, "vault-not-found");
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "storage_limit") {
            state = { ...state, outbox: withEntry(state.outbox, entry), marks: marksWith(state.marks, entry.id, "storage-limit") };
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "item_too_large") {
            state = { ...state, outbox: withEntry(state.outbox, entry), marks: marksWith(state.marks, entry.id, "item-too-large") };
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          if (kind === "item_limit") {
            state = { ...state, outbox: withEntry(state.outbox, entry), marks: marksWith(state.marks, entry.id, "vault-full") };
            cache.saveState(state);
            failure = answered.message;
            break settle;
          }
          failure = answered.message;
          break settle;
        }
        if (answered.outcome === "no-row") {
          // The server holds no row for the id: the version stays, and the next run sends it as a create (section 9, "Other answers to a write").
          entry = { ...entry, state: "pending", base_revision: 0 };
          state = { ...state, outbox: withEntry(state.outbox, entry) };
          cache.saveState(state);
          // What the cache held as the server's last answer is gone with the row: left there, it would read as a change.
          cache.removeItem(entry.id);
          result.recreate.push({ id: entry.id });
          break settle;
        }
        if (answered.outcome === "pushed") {
          state = recordTaken(cache, entry, answered.meta);
          clearRefetch(cache, entry.id);
          result.pushed.push({ id: entry.id, revision: answered.meta.revision });
          if (entry.is_copy === true) result.pushedCopies.push(entry.id);
          if (restoring) {
            // The edit was made here after the note was deleted on another device, and it puts the note back: the note is marked so (section 9).
            state = { ...state, marks: marksWith(state.marks, entry.id, "edited-here-after-delete-elsewhere") };
            cache.saveState(state);
            result.restored.push({ id: entry.id, revision: answered.meta.revision, ...(movedPaths.has(entry.id) ? { path: movedPaths.get(entry.id) } : {}) });
          }
          if (entry.answers !== undefined) {
            const copy = copies.get(entry.id);
            result.repaired.push({ id: entry.id, path: paths.get(entry.id) ?? null, revision: answered.meta.revision, ...(copy === undefined ? {} : { copy: { id: copy.id, path: copy.path } }), ...(copy === undefined && overs.has(entry.id) ? { over: "concurrent" as const } : {}) });
          }
          // A conflict copy the check staged of the server's text.
          const staged = copyById.get(entry.id);
          if (entry.is_copy === true && staged !== undefined) result.conflictCopies.push({ id: entry.id, path: staged.path, because: "concurrent" });
          break settle;
        }
        // The server kept another version. The item in the answer is checked first, then what it is
        // decides what the entry becomes: a tombstone sends the text again on that revision, a
        // refused live version gets this machine's version back over it, anything else is a conflict.
        if (answered.current) {
          if (answered.current.deleted) {
            if (onTombstone(cache, entry.id, now())) {
              holdItem(cache, answered.current);
              clearRefetch(cache, entry.id);
            } else {
              queueRefetch(cache, entry.id, now);
            }
          } else {
            holdItem(cache, answered.current);
            // One item, checked on the state as it is on disk now; an accepted version's count is saved with it.
            const held = cache.state();
            const account = await key();
            const verdict = await checkItem(cache, account, entry.id, now, {
              state: held,
              isTaken: async () => {
                const live = await buildIndex(cache, account);
                return (path: string) => live.hasPath(path) || taken.has(pathKey(path));
              },
              filed: (path: string) => void taken.add(pathKey(path)),
            });
            if (verdict.kind === "accepted") {
              cache.saveState(held);
              clearRefetch(cache, entry.id);
            }
            if (verdict.kind === "stopped") {
              // The trash could not take the text the note had (or local container unreadable), so the server's version is not taken, and nothing is sent for the note (section 9). The entry stays as it was; the other entries go on.
              if (cache.state().marks[entry.id]?.includes("trash-full")) queueRefetch(cache, entry.id, now);
              stopped.add(entry.id);
              result.notCarried.push({ id: entry.id, path: (await openEntry(entry, account)).path });
            }
            if (verdict.kind === "pushing") {
              clearRefetch(cache, entry.id);
              paths.set(entry.id, verdict.path);
              stagedHere.add(entry.id);
              if (verdict.copy !== undefined) stagedCopy(entry.id, verdict.copy);
              if (verdict.over === "concurrent") overs.add(entry.id);
            }
          }
          state = cache.state();
          entry = state.outbox.find((other) => other.id === entry.id) ?? entry;
        }
        // A rule that waits for room in the trash was not carried out: no copy and no push for this note.
        if (stopped.has(entry.id)) break settle;
        const marked = markedFromCache(cache, entry);
        entry = marked.entry;
        // The check met a replay and gave the entry the revision the server reports: the entry goes out again on it, as long as the item has a request left.
        if (entry.state === "pending" && entry.base_revision !== sentBase && entry.base_revision === cachedRevision(cache.item(entry.id))) {
          if (spent < MAX_REQUESTS_PER_ITEM) {
            state = { ...state, outbox: withEntry(state.outbox, entry) };
            cache.saveState(state);
            continue;
          }
          failure = leftForNextRun();
          break settle;
        }
        if (entry.state === "restore" && entry.base_revision !== sentBase) {
          if (spent < MAX_REQUESTS_PER_ITEM) {
            state = { ...state, outbox: withEntry(state.outbox, entry) };
            cache.saveState(state);
            continue;
          }
          failure = leftForNextRun();
          break settle;
        }
        if (entry.state === "restore") {
          failure = leftForNextRun();
          break settle;
        }
        entry = { ...entry, state: "conflict" };
        state = { ...state, outbox: withEntry(state.outbox, entry) };
        cache.saveState(state);
      }

      // The server kept another version of the item. When both hold the same text nothing
      // is lost and nothing is copied; otherwise the local text becomes a conflict copy.
      const account = await key();
      await check(account);
      const fresh = state.outbox.find((other) => other.id === entry.id);
      if (fresh === undefined) break;
      // The check may have made the entry something to send: a push-back, or a restore.
      if (fresh.state !== "conflict") {
        entry = fresh;
        continue;
      }
      entry = fresh;
      // The server's version did not take the note, because the trash could not take the text this machine had: the third rule of Conflicts is not carried out either, no copy and no push. The entry stays, and a later push carries it out once the trash has room (section 9).
      if (stopped.has(entry.id)) {
        result.notCarried.push({ id: entry.id, path: (await openEntry(entry, account)).path });
        break;
      }
      const live = await buildIndex(cache, account);
      const local = await openEntry(entry, account);
      // The other version: the item under this id, or, for a new note, the live note that has its path.
      const server = live.byId.get(entry.id) ?? live.noteAt(local.path) ?? null;
      if (server !== null && sameNoteText(server.content, local.content)) {
        state = { ...state, outbox: withoutEntry(state.outbox, entry.id), marks: marksSettled(state.marks, entry.id) };
        cache.saveState(state);
        result.sameText += 1;
        break;
      }
      // A conflict copy is made once (section 9, "A create that gets a 409"): another device holds that id, so the copy stays here as a note that is not pushed.
      if (entry.is_copy === true) {
        state = { ...state, outbox: withEntry(state.outbox, { ...entry, state: "kept" }) };
        cache.saveState(state);
        result.kept.push({ id: entry.id, path: local.path, because: "concurrent" });
        failure = COPY_KEPT(local.path);
        break;
      }

      // A conflict always makes a copy (section 9, "Conflicts"), with a base or without, on the same lines or on different ones. No line merge is tried: a save count cannot prove which text a save started from, since a version of another lineage can carry a higher count, and merged with it every line it never saw is lost. The server's version keeps the item and our text becomes the copy.
      const isTaken = (path: string): boolean => live.hasPath(path) || taken.has(pathKey(path));
      // The size comes first, as before any save (rule 5). Over the limit the copy is never sent: it is kept, sealed, as a note that is not pushed.
      const { entry: copyEntry, path: copyPath, content: copyContent, size, kept: tooLarge } = await stageCopy(account, local, entry.id, now, isTaken);
      const copy = { path: copyPath, content: copyContent };
      // The entry becomes the copy before the copy is sent: if that fails, the next push sends this copy, not a new one.
      // When the entry was an edit of a note this machine synced, that note says where the edit went: "When the edit becomes a conflict copy, the note is marked: your edit is a conflict copy" (section 9). A new note has no note of its id here to carry a mark.
      const marks = entry.is_copy !== true && entry.base_revision > 0 ? marksWith(marksSettled(state.marks, entry.id), entry.id, "your-edit-is-a-conflict-copy") : marksSettled(state.marks, entry.id);
      state = { ...state, outbox: withEntry(withoutEntry(state.outbox, entry.id), copyEntry), marks };
      cache.saveState(state);
      if (tooLarge) {
        result.kept.push({ id: copyEntry.id, path: copy.path, because: pathTaken.has(entry.id) ? "path-taken" : "changed" });
        failure = TOO_LARGE_COPY(size, copy.path);
        break;
      }
      const created = await sendEntry(cache, copyEntry);
      if (created.outcome === "pushed") {
        state = recordTaken(cache, copyEntry, created.meta);
        taken.add(pathKey(copy.path));
        result.conflictCopies.push({ id: copyEntry.id, path: copy.path, because: pathTaken.has(entry.id) ? "path-taken" : "changed" });
        break;
      }
      if (created.outcome === "stopped") {
        const kind = created.errorKind;
        if (kind === "rate_limited") {
          const until = holdUntilFromRetryAfter(created.retryAfterSeconds ?? null, now());
          state = markOutbox({ ...cache.state(), writeHoldUntil: until }, "rate-limited");
          cache.saveState(state);
        } else if (kind === "bad_request") {
          state = { ...cache.state(), marks: marksWith(cache.state().marks, copyEntry.id, "server-refused") };
          cache.saveState(state);
        } else if (kind === "auth" || kind === "no_key") {
          state = markOutbox(cache.state(), "auth-required");
          cache.saveState(state);
        } else if (kind === "team_key" || kind === "scope") {
          state = markOutbox(cache.state(), "key-not-allowed");
          cache.saveState(state);
        } else if (kind === "vault_not_found") {
          state = markOutbox(cache.state(), "vault-not-found");
          cache.saveState(state);
        } else if (kind === "storage_limit") {
          state = { ...cache.state(), marks: marksWith(cache.state().marks, copyEntry.id, "storage-limit") };
          cache.saveState(state);
        } else if (kind === "item_too_large") {
          state = { ...cache.state(), marks: marksWith(cache.state().marks, copyEntry.id, "item-too-large") };
          cache.saveState(state);
        } else if (kind === "item_limit") {
          state = { ...cache.state(), marks: marksWith(cache.state().marks, copyEntry.id, "vault-full") };
          cache.saveState(state);
        }
        failure = created.message;
        break;
      }
      // A conflict copy is made once. A 409 means the id exists on the server: with the copy's text, the
      // push went through and the answer was lost, so the item is adopted; with another text, another
      // device holds that id, and the copy stays here as a note that is not pushed.
      if (created.outcome === "conflict" && created.current !== null) {
        const theirs = created.current.deleted ? null : await readServerItem(created.current, account);
        if (theirs !== null && sameNoteText(theirs.content, copy.content)) {
          state = recordTaken(cache, copyEntry, created.current);
          taken.add(pathKey(copy.path));
          result.conflictCopies.push({ id: copyEntry.id, path: copy.path, because: pathTaken.has(entry.id) ? "path-taken" : "changed" });
          break;
        }
        cache.saveItem(created.current);
        state = { ...cache.state(), outbox: withEntry(cache.state().outbox, { ...copyEntry, state: "kept" }) };
        cache.saveState(state);
        result.kept.push({ id: copyEntry.id, path: copy.path, because: pathTaken.has(entry.id) ? "path-taken" : "changed" });
        failure = COPY_KEPT(copy.path);
        break;
      }
      // The server holds no row for a replace only, so a create never gets that answer: should it, the copy waits like any entry the server did not take.
      failure = created.outcome === "no-row" ? `The server holds no item ${copyEntry.id} any more: the copy waits on this machine, and \`dropitx vault push\` sends it again.` : created.message;
      break;
    }
    if (failure !== null) {
      result.failure = failure;
      break;
    }
  }
  // The notes this machine still keeps behind for a full trash (section 9): a command that was asked to change something says them and fails, whatever this run sent. A marked id whose note is gone has nothing to take any more, and is not behind.
  const behind = Object.entries(cache.state().marks).filter(([, marks]) => marks.includes("trash-full")).map(([id]) => id).filter((id) => cache.item(id)?.kind === "live");
  if (behind.length > 0) {
    const account = deps.unlock === undefined ? null : await key();
    const index = account === null ? null : await buildIndex(cache, account);
    result.behind = behind.map((id) => ({ id, path: index?.byId.get(id)?.path ?? null }));
  }
  // A kept copy is not waiting: it is never sent.
  result.waiting = state.outbox.filter((entry) => entry.state !== "kept").length;
  return result;
}

/** How bringing a deleted note back from the trash ended. */
export type RestoreOutcome =
  /**
   * The note is back, under its own id: its path (the next free one when another live note
   * had that of the trash copy), the revision the server gave it, and `copy` when an edit
   * of the note was waiting to put it back: that edit became a conflict copy.
   */
  | { kind: "back"; path: string; revision: number; copy?: { id: string; path: string }; keptCopies?: KeptCopies }
  /**
   * The item is live again, and the live text on this device is the text of the trash
   * copy, line for line with the save count left out: there is nothing to bring back
   * (section 9, "Deletes"). The live note stays, and the copy stays in the trash for
   * the rest of its 30 days.
   */
  | { kind: "same-text" }
  /**
   * The item is live on this device with another text (another device brought the note
   * back, or changed it), so the trash copy did not replace it: it became a conflict copy,
   * a new item `id` at `path`. `why` says which copy it was made from. `revision` is the
   * one the server gave it, null when it was not taken; then `failure` says why, and the
   * copy waits on this machine.
   */
  | { kind: "copied"; id: string; path: string; revision: number | null; why: TrashCopy["why"]; failure?: string; keptCopies?: KeptCopies }
  /** The trash holds nothing for the id. */
  | { kind: "missing" }
  /** The item changed on the server after its tombstone, so it is live there, at this revision when the answer said it. The entry stays. */
  | { kind: "changed"; revision: number | null }
  /** The server reports the tombstone without a revision to bring the note back from. Nothing was sent, and the entry stays. */
  | { kind: "no-revision" }
  /** Nothing was written, and the entry stays: the sentence says why. */
  | { kind: "failed"; message: string };

/** Said with a restore when the trash holds more copies of the item than the one it brought back: how many there are, and the day the last of them leaves the trash. */
export interface KeptCopies {
  count: number;
  until: string;
}

/** Said of a restore the server did not take: the note is in the trash, not in the outbox. */
const STAYS_IN_TRASH = "The note stays in the trash: run `dropitx vault restore` again later.";

/**
 * Brings a deleted note back from the trash (the format document, section 9, "Deletes").
 * The vault is pulled first, so the item is as the server holds it now, and looked at with
 * the key: a valid version that brought the note back is the note here. Then the last
 * version is sealed again with the next save count and pushed once, on the revision of its
 * tombstone: the API restores the item. When another live note on this device has the path
 * of the trash copy, the restored note gets the next free path. When the note is back on
 * this device already, the trash copy does not replace it: it becomes a conflict copy
 * (`copyTrashed`), unless the live text is the text of the copy: then there is nothing
 * to bring back (`same-text`). An edit of the note that waits to put it back becomes a conflict copy
 * first, so the restore never drops it. When the server did not take a restore, the entry
 * stays in the trash and nothing else is made for it: no copy, and no entry in the outbox.
 */
export async function restoreTrashed(cache: VaultCache, account: UnlockedAccount, id: string, deps: PushDependencies = {}): Promise<RestoreOutcome> {
  const now = deps.now ?? (() => new Date());
  await pullUnlocked(cache, { now });
  await verifyUnlocked(cache, account, { now });
  // Every copy can be brought back. Of several copies of the item, this command brings back the copy of the delete, the last that came; else the last copy that came.
  const copies = cache.trashCopies(id);
  let trashed: TrashCopy | undefined;
  for (const copy of copies) if (copy.why === "delete") trashed = copy;
  trashed ??= copies[copies.length - 1];
  if (trashed === undefined) return { kind: "missing" };
  // When the trash holds more copies than the one this command brings back, the command says so: the others can be brought back by no command, and each leaves the trash 30 days after it came.
  const keptCopies: KeptCopies | undefined = copies.length > 1 ? { count: copies.length, until: new Date(Date.parse(copies[copies.length - 1]!.cameAt) + TRASH_MS).toISOString().slice(0, 10) } : undefined;
  const held = cache.item(id);
  // No item record and a trash copy: the server said it holds no row for the id (404 item_not_found), so the note comes back as a new item.
  const asCreate = held === null;
  if (held?.kind === "deleted" && held.revision < 1) {
    // A restore from the trash is a replace: it is sent only from a revision of 1 or more. "With 0 or no revision it sends nothing and marks the note."
    cache.saveState({ ...cache.state(), marks: marksWith(cache.state().marks, id, "no-revision-to-replace") });
    return { kind: "no-revision" };
  }
  const note = await readStoredItem(trashed.item, account);
  if (note === null) return { kind: "failed", message: `The trashed copy of the note cannot be opened, so it was not brought back. ${STAYS_IN_TRASH}` };
  const activeHold = holdSecondsLeft(cache.state(), now());
  if (activeHold !== null) {
    return { kind: "failed", message: `${rateLimitedMessage(activeHold.seconds)} ${STAYS_IN_TRASH}` };
  }
  if (held !== null && held.kind === "live") {
    // The item is live on the server. The note is back on this device only when a version of it could be read and was taken as the note.
    const live = cache.accepted(id);
    if (live === null) {
      // A version with another note's id, or none, is never taken, so the item cannot take the text back: it comes back as a conflict copy.
      const theirs = await openNoteItem(held.item, account);
      if (theirs === null || theirs.id === id) return { kind: "changed", revision: held.item.revision };
      return copyTrashed(cache, account, id, note, trashed.why, { now, keptCopies });
    }
    // The live text is the text of the trash copy, line for line with the save count left out: there is nothing to bring back, and the copy stays.
    const liveNote = await readStoredItem(live, account);
    if (liveNote !== null && sameNoteText(liveNote.content, note.content)) return { kind: "same-text" };
    return copyTrashed(cache, account, id, note, trashed.why, { now, keptCopies });
  }
  // Another live note on this device may have the path of the trash copy: the restored note gets the next free path.
  const live = await buildIndex(cache, account);
  const path = live.hasPath(note.path) ? nextFreePath(note.path, live.notes.map((other) => other.path)) : note.path;
  // An edit of this note that waits to put it back is not dropped by the restore: it becomes a conflict copy, as when a version from another device brings the note back (section 9).
  const waiting = waitingEdit(cache.state().outbox, id);
  let copy: { id: string; path: string } | undefined;
  if (waiting !== undefined) {
    const staged = await stageCopy(account, await openEntry(waiting, account), id, now, (other: string) => live.hasPath(other));
    // The edit became a conflict copy: the note that comes back says so (section 9).
    const state = cache.state();
    cache.saveState({ ...state, outbox: withEntry(withoutEntry(state.outbox, id), staged.entry), marks: marksWith(marksSettled(state.marks, id), id, "your-edit-is-a-conflict-copy") });
    copy = { id: staged.entry.id, path: staged.path };
  }
  const count = (cache.state().counts[id] ?? 0) + 1;
  let entry: PendingChange;
  try {
    entry = await sealEntry(cache, account, { id, baseRevision: held?.kind === "deleted" ? held.revision : 0, state: asCreate ? "pending" : "restore", content: path === note.path ? note.content : withSaveCount(note.content, path, count) }, now);
  } catch (error) {
    // Rule 5: saved again with its next count, the note would be over the limit for one item.
    if (error instanceof NoteTooLargeError) {
      return { kind: "failed", message: `The note is over the limit of ${ITEM_MAX_CONTAINER_BYTES} bytes once saved again with its next save count (${error.size} bytes), so it was not brought back. ${STAYS_IN_TRASH}` };
    }
    throw error;
  }
  const sent = await sendEntry(cache, entry);
  if (sent.outcome === "no-row") {
    // The server holds no row for the id (404 item_not_found): what this machine holds stays, and the next run sends the version as a create.
    cache.removeItem(id);
    return { kind: "failed", message: `The server holds no item ${id} any more. Run \`dropitx vault restore\` again: the note then comes back as a new item. ${STAYS_IN_TRASH}` };
  }
  if (sent.outcome === "conflict") {
    // The item is not at its tombstone's revision any more: the cache holds what it is now.
    if (sent.current) holdItem(cache, sent.current);
    return { kind: "changed", revision: sent.current?.revision ?? null };
  }
  if (sent.outcome === "stopped") {
    if (sent.errorKind === "rate_limited") {
      const until = holdUntilFromRetryAfter(sent.retryAfterSeconds ?? null, now());
      cache.saveState(markOutbox({ ...cache.state(), writeHoldUntil: until }, "rate-limited"));
    }
    const said = sent.message.replaceAll("`dropitx vault push`", "`dropitx vault restore`").replace(KEPT_NOTE_SENTENCE, "").trimEnd();
    return { kind: "failed", message: `${said} ${STAYS_IN_TRASH}` };
  }
  recordTaken(cache, entry, sent.meta);
  // The trash copy stays in the trash for the rest of its 30 days (section 9, "Deletes").
  // The copy goes out now, as the copies the check stages do. One the server or the network refuses waits for a later push.
  if (copy !== undefined) {
    try {
      await pushPulled(cache, { unlock: async () => account, now }, [copy.id]);
    } catch {
      // The push stopped on the network: the copy is safe in the outbox.
    }
  }
  return { kind: "back", path, revision: sent.meta.revision, ...(copy === undefined ? {} : { copy }), ...(keptCopies === undefined ? {} : { keptCopies }) };
}

/**
 * The note is back on this device already, because another device brought it back, so the
 * trash copy does not replace it (format document, section 9, "Deletes"): it becomes a
 * conflict copy, a new item with the name of one, and goes out as any copy. The trash
 * copy stays in the trash for the rest of its 30 days.
 */
async function copyTrashed(cache: VaultCache, account: UnlockedAccount, id: string, note: Note, why: TrashCopy["why"], deps: Pick<PushDependencies, "now"> & { keptCopies?: KeptCopies }): Promise<RestoreOutcome> {
  const now = deps.now ?? (() => new Date());
  const live = await buildIndex(cache, account);
  const staged = await stageCopy(account, note, id, now, (path: string) => live.hasPath(path));
  cache.saveState({ ...cache.state(), outbox: withEntry(cache.state().outbox, staged.entry) });
  // The trash copy stays in the trash for the rest of its 30 days (section 9, "Deletes").
  const copied = (taken: { revision: number | null; failure?: string }): RestoreOutcome => ({ kind: "copied", id: staged.entry.id, path: staged.path, why, ...(deps.keptCopies === undefined ? {} : { keptCopies: deps.keptCopies }), ...taken });
  // Over the limit for one item (rule 5): kept as a note that is not pushed.
  if (staged.kept) return copied({ revision: null, failure: TOO_LARGE_COPY(staged.size, staged.path) });
  const pushed = await pushPulled(cache, { unlock: async () => account, now }, [staged.entry.id]);
  return copied({ revision: pushed.pushed.find((taken) => taken.id === staged.entry.id)?.revision ?? null, ...(pushed.failure === undefined ? {} : { failure: pushed.failure }) });
}
