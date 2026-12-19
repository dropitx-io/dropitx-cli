/**
 * What the CLI commands and the MCP tools share to work on a vault: finding the vault
 * the caller means, pulling it and reading its notes, and planning a save. Nothing here
 * prints or picks an exit code. A caller that passes something unusable gets a
 * VaultUsageError, and each shell says it its own way.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type UnlockedAccount, openOwnerItem } from "../account-key.js";
import { b64urlDecode, utf8Decode } from "../crypto/index.js";
import { decodeStrictBase64 } from "../page-reader.js";
import { VaultCache, vaultsRoot } from "./cache.js";
import { type VaultSummary, VaultClientError, listVaults } from "./client.js";
import { isItemId, newItemId, pathCollision, samePath } from "./format.js";
import { type VaultIndex, buildIndex } from "./index.js";
import { type ProcessView, withLock } from "./lock.js";
import { type Repaired, openEntry, pullUnlocked, pushPulled, verifyUnlocked } from "./sync.js";

/** The account key, unlocked by the caller the first time a step needs it. Null when the caller has no source (a command that never asks). */
export interface KeySource {
  get(): Promise<UnlockedAccount>;
}

/** What the caller passed cannot be used: an exit of 2 for the CLI, an error result for a tool. */
export class VaultUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultUsageError";
  }
}

/** The caller must say which vault: the account has none, or more than one. The vaults are listed with their names where the key could read them. */
export class VaultChoiceError extends VaultUsageError {
  constructor(
    message: string,
    readonly vaults: { id: string; name: string | null }[],
  ) {
    super(message);
    this.name = "VaultChoiceError";
  }
}

/** The name of a vault, opened with the account key: null for a vault without one, or one this key cannot open. */
export async function vaultName(vault: Pick<VaultSummary, "name" | "name_dek_wrapped">, account: UnlockedAccount): Promise<string | null> {
  const container = vault.name === null ? null : decodeStrictBase64(vault.name);
  if (container === null || vault.name_dek_wrapped === null) return null;
  try {
    return utf8Decode((await openOwnerItem(container, b64urlDecode(vault.name_dek_wrapped), account)).plaintext);
  } catch {
    return null;
  }
}

/** The vaults with their names; a name is null when there is none or no key was given to read it. */
export async function namedVaults(vaults: readonly VaultSummary[], key: KeySource | null): Promise<{ id: string; name: string | null }[]> {
  const account = key === null ? null : await key.get();
  const out: { id: string; name: string | null }[] = [];
  for (const vault of vaults) out.push({ id: vault.id, name: account === null ? null : await vaultName(vault, account) });
  return out;
}

/** The vaults this machine has pulled: their folders under ~/.dropitx/vaults with a state file. */
function localVaultIds(): string[] {
  try {
    const root = vaultsRoot();
    return readdirSync(root).filter((id) => isItemId(id) && existsSync(join(root, id, "state.json")));
  } catch {
    return [];
  }
}

/**
 * The id of the vault the caller named, or of the account's one vault. An id needs no
 * lookup. Without one, and with the server out of reach, the one vault this machine
 * has pulled is used (its key may already be unlocked in a long-lived process).
 * `listKey` reads the names of the vaults when the caller must choose one: a key that
 * is already unlocked, so listing never asks for a passphrase.
 */
export async function findVaultId(wanted: string | undefined, key: KeySource | null, listKey: KeySource | null = key): Promise<string> {
  if (wanted !== undefined && isItemId(wanted)) return wanted;
  let vaults: VaultSummary[];
  try {
    ({ vaults } = await listVaults());
  } catch (error) {
    const local = localVaultIds();
    if (error instanceof VaultClientError && error.kind === "network" && wanted === undefined && local.length === 1) return local[0]!;
    throw error;
  }
  if (wanted === undefined) {
    if (vaults.length === 1) return vaults[0]!.id;
    if (vaults.length === 0) throw new VaultChoiceError("The account has no vault yet. Create one with `dropitx vault create <name>`.", []);
    let listed: { id: string; name: string | null }[];
    try {
      listed = await namedVaults(vaults, listKey);
    } catch {
      // The key for the list is one that must not be asked for: the ids are enough.
      listed = vaults.map((vault) => ({ id: vault.id, name: null }));
    }
    throw new VaultChoiceError(`Which vault? The account has ${vaults.length} vaults: name the one you mean, by its id or its exact name.`, listed);
  }
  // A name is sealed: only the key can read it.
  if (key === null) throw new VaultUsageError("To name a vault by its name, pass the passphrase with --key-stdin or DROPITX_PASSPHRASE: this command does not ask for it. Or name the vault by its id.");
  const account = await key.get();
  for (const vault of vaults) if ((await vaultName(vault, account)) === wanted) return vault.id;
  throw new VaultUsageError(`No vault has the name "${wanted}".`);
}

/** An index of the vault read after a pull and the check. `syncError` is set when the pull failed on the network and the local copy was read instead. */
export interface OpenedVault {
  index: VaultIndex;
  syncError: string | null;
  /** The push-backs the server took while opening: this machine's version went back over a refused one. */
  repaired: Repaired[];
  /** The lines about files of the trash that this opening skipped: a file that is not a copy, a copy that cannot be read. Set only when there are some. */
  warnings?: string[];
}

/**
 * Pulls the vault (under the lock of its folder), checks what the pull brought, pushes
 * this machine's version back over a refused one when it meets it, and reads its notes.
 * When the server cannot be reached and a local copy exists, that copy is read and
 * `syncError` says so. `reuse` keeps the index of an opening that changed nothing, so a
 * long-lived process does not decrypt the whole vault again for every call.
 */
export async function openVault(vaultId: string, account: UnlockedAccount, proc: ProcessView, reuse?: Map<string, { signature: string; index: VaultIndex }>): Promise<OpenedVault> {
  const cache = new VaultCache(vaultId);
  /** Reads the notes, or keeps the index read from the same cache content. Any change moves the cursor, the outbox or a count. */
  const read = async (): Promise<VaultIndex> => {
    const state = cache.state();
    const signature = `${state.cursor}|${state.outbox.map((entry) => `${entry.id}${entry.sealed_at}${entry.state}`).join(",")}|${JSON.stringify(state.counts)}`;
    const kept = reuse?.get(vaultId);
    const index = kept?.signature === signature ? kept.index : await buildIndex(cache, account);
    reuse?.set(vaultId, { signature, index });
    return index;
  };
  try {
    return await withLock(cache.dir, proc, async () => {
      await pullUnlocked(cache);
      const staged = (await verifyUnlocked(cache, account)).staged.map((back) => back.id);
      // A read command pushes in this one case: a refused version met with the key already unlocked.
      const repaired = staged.length === 0 ? [] : (await pushPulled(cache, { unlock: async () => account, keyAtHand: true }, staged)).repaired;
      const opened: OpenedVault = { index: await read(), syncError: null, repaired };
      const said = cache.takeSkippedFiles();
      if (said.length > 0) opened.warnings = said;
      return opened;
    });
  } catch (error) {
    if (error instanceof VaultClientError && error.kind === "network" && existsSync(join(cache.dir, "state.json"))) {
      // What the cache holds can still be checked: that takes the key, not the server. A push-back it stages waits for the next push.
      return await withLock(cache.dir, proc, async () => {
        await verifyUnlocked(cache, account);
        const opened: OpenedVault = { index: await read(), syncError: error.message, repaired: [] };
        const said = cache.takeSkippedFiles();
        if (said.length > 0) opened.warnings = said;
        return opened;
      });
    }
    throw error;
  }
}

/** What a save of a path is written for. */
export interface SavePlan {
  id: string;
  /** The revision the save is based on; 0 for a new note. */
  baseRevision: number;
  /** The save count the version is sealed with: the highest count synced for the item, plus one. */
  saveCount: number;
  /** Set when the path is a kept copy's (a conflict copy that is never sent): the note is saved as a new one, and the kept copy gives way to the save. */
  replacesKept?: string;
}

/**
 * The item a save of `path` is written for, from the cache as it is now: the live note
 * at that path (the same path after NFC and full case folding, so a second note with one
 * path is never made), or an edit of it already staged and not sent yet (a new note, or
 * one that waits to put a deleted note back), or a new item.
 */
export async function planSave(cache: VaultCache, index: VaultIndex, account: UnlockedAccount, path: string): Promise<SavePlan> {
  // A note is a file: it cannot sit where a live note is a folder, nor be a folder of one.
  const clash = pathCollision(path, index.notes.map((note) => note.path));
  if (clash !== null) {
    throw new VaultUsageError(`"${path}" cannot be a note while "${clash}" is one: a path cannot be both a file and a folder.`);
  }
  const counts = cache.state().counts;
  const live = index.noteAt(path);
  // A kept copy is a note of this machine only, and its item id may be another note's on the server: saving its path again makes a new note there.
  if (live?.kept === true) return { id: newItemId(), baseRevision: 0, saveCount: 1, replacesKept: live.id };
  if (live) {
    // The version the server took is gone again (a 404 `item_not_found` on a replace): the entry waits as a create, and this save continues it, on no revision (section 9, "Other answers to a write").
    const waiting = cache.state().outbox.find((entry) => entry.id === live.id && entry.state === "pending" && entry.base_revision === 0 && entry.answers === undefined && entry.is_copy !== true);
    if (waiting !== undefined) return { id: live.id, baseRevision: 0, saveCount: Math.max(counts[live.id] ?? 0, live.saveCount ?? 0) + 1 };
    return { id: live.id, baseRevision: live.revision, saveCount: Math.max(counts[live.id] ?? 0, live.saveCount ?? 0) + 1 };
  }
  for (const entry of cache.state().outbox) {
    if (entry.state === "conflict" || (entry.state === "pending" && entry.base_revision !== 0)) continue;
    const staged = await openEntry(entry, account);
    if (!samePath(staged.path, path)) continue;
    if (entry.state === "pending") return { id: entry.id, baseRevision: 0, saveCount: 1 };
    // An edit that waits to put a deleted note back, or to push this machine's version back over a
    // refused one, is the note at that path now: the next edit of the path is the same item, not a
    // second note beside it.
    return { id: entry.id, baseRevision: entry.base_revision, saveCount: (counts[entry.id] ?? 0) + 1 };
  }
  return { id: newItemId(), baseRevision: 0, saveCount: 1 };
}
