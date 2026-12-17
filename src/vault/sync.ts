/**
 * Pull and push: how a vault's cache follows the server, and how the writes this
 * machine staged reach it. Nothing here is plain text: a pull moves containers, and a
 * push sends the containers the outbox already holds.
 *
 * A pull brings the pages of changes after the cache's cursor, applies an item when it
 * is new or its seq is higher than the cached one, and saves the cursor and the time of
 * the pull after each page. A run that stops midway leaves the cache at a page it
 * finished, and the next pull goes on from there to the same state.
 */
import { VaultCache, cachedRevision, cachedSeq } from "./cache.js";
import { getChanges, type VaultChange } from "./client.js";
import { type ProcessView, withLock } from "./lock.js";

/** The page size of a pull. The API answers 1 to 200 items, or about 8 MiB of ciphertext. */
const PAGE_LIMIT = 100;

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
}

export interface SyncClock {
  /** The time of a pull. Default: the system clock. */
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
  const result: PullResult = { added: 0, changed: 0, deleted: 0, cursor: 0, conflicts: 0 };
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

  // A staged write is based on a revision. When the server has moved its item to
  // another one, the two diverged while this machine was not looking.
  let conflicts = 0;
  const outbox = state.outbox.map((entry) => {
    if (entry.state === "conflict") return entry;
    if (cachedRevision(cache.item(entry.id)) === entry.base_revision) return entry;
    conflicts += 1;
    return { ...entry, state: "conflict" as const };
  });
  if (conflicts > 0) cache.saveState({ ...state, outbox });
  result.conflicts = conflicts;
  return result;
}

/** Stores a change the cache does not have, or has at a lower seq; counts it. */
function applyChange(cache: VaultCache, change: VaultChange, result: PullResult): void {
  const cached = cache.item(change.id);
  if (cachedSeq(cached) >= change.seq) return;
  cache.saveItem(change);
  if (change.deleted) {
    if (cached?.kind === "live") result.deleted += 1;
  } else if (cached === null) result.added += 1;
  else result.changed += 1;
}
