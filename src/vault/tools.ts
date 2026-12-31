/**
 * The vault tools of the MCP server: `vault_search`, `vault_read`, `vault_write` and
 * `vault_backlinks`. They work on an encrypted vault through the same service the CLI
 * commands use (src/vault/service.ts): nothing but sealed containers and ids go to the
 * server, and nothing decrypted is written to disk.
 *
 * `vault_search`, `vault_read` and `vault_backlinks` pull first and answer from the
 * index; when that pull fails on the network they answer from the local copy and say so
 * in `sync_error`. `vault_write` always sends an `expected_revision`: the caller's when
 * given, else the revision of the note in the cache. On a conflict the server's note
 * stays and the caller's text becomes a conflict copy, which the result names.
 *
 * A result carries note text because the caller asked for that note. It never carries a
 * key, a wrapped key or a container, and no error quotes a note.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type UnlockedAccount } from "../account-key.js";
import { utf8Encode } from "../crypto/index.js";
import { VaultCache } from "./cache.js";
import { isDxKey, isTag, MARKS, normalizeTags, notePathProblem, propertiesYamlBytes, PROPERTY_KEY_MAX_CODE_POINTS, serializeNote, tagFilterProblem, titleProblem } from "./format.js";
import { type NoteRecord, type VaultIndex, buildIndex } from "./index.js";
import { type ProcessView, withLock } from "./lock.js";
import { type KeySource, VaultChoiceError, findVaultId, openVault, planSave } from "./service.js";
import { pullUnlocked, pushUnlocked, type Repaired, stageWrite, verifyUnlocked } from "./sync.js";

/** What the server hands the vault tools: how a tool answers, and the sentence every description ends with. */
export interface VaultToolHelpers {
  /** A tool body as one text block of 2-space JSON; any thrown error becomes an isError result. */
  json: (name: string, body: () => Promise<unknown>) => Promise<CallToolResult>;
  /** The sentence that ends the description of every tool that returns text from the vault. */
  notice: string;
}

export interface VaultToolOptions {
  /** Unlocks the account key when a tool first needs it. */
  accountKey: () => Promise<UnlockedAccount>;
  /** The account key when it is already unlocked, to read vault names without asking for a passphrase. */
  unlockedKey: () => UnlockedAccount | null;
  /** This process, for the lock of a vault folder. */
  process: ProcessView;
  helpers: VaultToolHelpers;
}

/** The limits of the arguments (docs/vault-item-format.md for the path and the tags, the rest this package's). */
const TEXT_MAX = 1024;
const BODY_MAX_BYTES = 8 * 1024 * 1024;
const TAGS_MAX = 100;
const TAG_MAX = 256;
const PROPERTIES_MAX_BYTES = 64 * 1024;
const BACKLINKS_MAX = 200;

const count = (n: number): string => n.toLocaleString("en-US");

/** Refuses a string argument over its limit, before any request is made. */
function limited(name: string, value: string | undefined, max: number): void {
  if (value !== undefined && value.length > max) throw new Error(`${name} is over ${count(max)} characters.`);
}

export function registerVaultTools(server: McpServer, options: VaultToolOptions): void {
  const { helpers } = options;
  const key: KeySource = { get: () => options.accountKey() };
  /** Reads vault names only from a key that is already unlocked: listing vaults never asks for a passphrase. */
  const listedKey: KeySource = {
    get: () => {
      const current = options.unlockedKey();
      return current === null ? Promise.reject(new Error("The account key is not unlocked.")) : Promise.resolve(current);
    },
  };
  /** The index of each vault this process read, kept while the cache does not change. */
  const indexes = new Map<string, { signature: string; index: VaultIndex }>();
  const queues = new Map<string, Promise<unknown>>();

  /** One job at a time on a vault in this process: the lock file cannot tell two calls of one process apart. */
  const oneAtATime = <T>(vaultId: string, job: () => Promise<T>): Promise<T> => {
    const turn = (queues.get(vaultId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(job);
    queues.set(vaultId, turn);
    return turn;
  };

  type Chosen = { vaultId: string } | { ask: Record<string, unknown> };

  /** The vault the caller named, or the account's one; else the list of vaults and a request to name one. */
  const which = async (wanted: string | undefined): Promise<Chosen> => {
    try {
      return { vaultId: await findVaultId(wanted, key, listedKey) };
    } catch (error) {
      if (error instanceof VaultChoiceError) {
        return { ask: { error: `${error.message} Pass it as \`vault\`.`, vaults: error.vaults } };
      }
      throw error;
    }
  };

  const syncError = (message: string | null): Record<string, string> => (message === null ? {} : { sync_error: message });

  /** Pulls the vault and answers from its index, with the push-backs the opening made: every result carries them. */
  const opened = (vaultId: string): Promise<{ index: VaultIndex; syncError: string | null; repaired: Repaired[] }> =>
    oneAtATime(vaultId, async () => openVault(vaultId, await key.get(), options.process, indexes));

  /** The note of a path, or an error that names the path the caller passed. */
  const noteAt = (index: VaultIndex, path: string): NoteRecord => {
    const note = index.noteAt(path);
    if (note === null) throw new Error(`No note has the path "${path}" in that vault.`);
    return note;
  };

  /** Checks what `vault_write` was given against the limits, before any request is made. */
  const checkedWrite = (a: { vault?: string; path: string; body: string; title?: string; tags?: unknown; properties?: unknown; expected_revision?: number }): void => {
    limited("vault", a.vault, TEXT_MAX);
    limited("path", a.path, TEXT_MAX);
    const problem = notePathProblem(a.path.normalize("NFC"));
    if (problem !== null) throw new Error(`"${a.path}" is not a valid note path: ${problem}`);
    // A title is stored as it was given or not at all (the format document, section 6): one that document refuses is never written, and never replaced.
    if (a.title !== undefined && a.title !== "") {
      const refused = titleProblem(a.title);
      if (refused !== null) throw new Error(refused);
    }
    const bodyBytes = utf8Encode(a.body).length;
    if (bodyBytes > BODY_MAX_BYTES) throw new Error(`body is over 8 MiB of UTF-8 (${count(bodyBytes)} bytes).`);
    if (a.tags !== undefined) {
      const tags = a.tags;
      if (!Array.isArray(tags) || tags.length > TAGS_MAX) throw new Error(`At most ${TAGS_MAX} tags.`);
      for (const tag of tags) {
        if (typeof tag !== "string" || tag.length > TAG_MAX) throw new Error(`A tag is at most ${TAG_MAX} characters.`);
        if (!isTag(tag.normalize("NFC"))) throw new Error(`"${tag}" is not a valid tag.`);
      }
    }
    if (a.properties !== undefined) {
      const properties = a.properties;
      if (typeof properties !== "object" || properties === null || Array.isArray(properties)) throw new Error("properties must be an object.");
      for (const key of Object.keys(properties)) {
        if (Array.from(key).length > PROPERTY_KEY_MAX_CODE_POINTS) throw new Error(`A property key is at most ${PROPERTY_KEY_MAX_CODE_POINTS} characters.`);
        if (key === "path" || key === "title" || key === "tags") throw new Error("properties cannot hold path, title or tags: they are the note's own.");
        if (isDxKey(key)) throw new Error("properties cannot hold a key that starts with dx-: those belong to the format.");
      }
      const bytes = propertiesYamlBytes(properties as Record<string, unknown>);
      if (bytes > PROPERTIES_MAX_BYTES) throw new Error(`properties are over 64 KiB as YAML (${count(bytes)} bytes).`);
    }
    if (a.expected_revision !== undefined && (!Number.isInteger(a.expected_revision) || a.expected_revision < 0)) {
      throw new Error("expected_revision must be 0 or a whole revision number.");
    }
  };

  server.registerTool(
    "vault_search",
    {
      description: `Search the notes of an encrypted vault. The notes are decrypted on this machine; the server stores ciphertext only.

    Args:
        vault: Optional vault id or exact name. Left out when the account has one vault.
        query: Text to find, case-insensitively, in the title, the path, the tags and
            the body (at most 1,024 characters). An empty query lists every note.
        tag: Only the notes with this tag, or one nested under it (a valid tag:
            at most 100 characters).
        limit: At most this many notes (1 to 100, default 20).

    Returns:
        Dict with vault, results (one per note: path, title, tags, revision,
        updated_at, marked (a mark is on the note: see vault_read), and matches: a
        list of {field, line?, text}), truncated, and pushed_back (the versions
        this call pushed back over a refused one on the server: a list of
        {id, path, revision}, empty when there was none). With sync_error when the
        pull failed on the network and the local copy was searched.
        When vault is left out and the account has more than one, the result is
        {error, vaults, pushed_back}: pass one of them.

${helpers.notice}
`,
      inputSchema: { vault: z.string().optional(), query: z.string(), tag: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) },
    },
    (a) =>
      helpers.json("vault_search", async () => {
        limited("vault", a.vault, TEXT_MAX);
        limited("query", a.query, TEXT_MAX);
        // A tag filter is a tag: at most 100 code points. A longer one is refused before it reaches the notes' tags.
        const refused = a.tag === undefined ? null : tagFilterProblem(a.tag);
        if (refused !== null) throw new Error(refused);
        const vault = await which(a.vault);
        if ("ask" in vault) return { ...vault.ask, pushed_back: [] };
        const { index, syncError: sync, repaired } = await opened(vault.vaultId);
        const { results, truncated } = index.search(a.query, { tag: a.tag, limit: a.limit });
        return {
          vault: vault.vaultId,
          // A change to the vault is never only on the terminal: what this call pushed back is in the result.
          pushed_back: repaired,
          results: results.map(({ note, matches }) => ({
            path: note.path,
            title: note.title,
            tags: note.tags,
            revision: note.revision,
            updated_at: note.updatedAt,
            marked: note.marked,
            matches: matches.map(({ field, line, text }) => ({ field, ...(line === undefined ? {} : { line }), text })),
          })),
          truncated,
          ...syncError(sync),
        };
      }),
  );

  server.registerTool(
    "vault_read",
    {
      description: `Read one note of an encrypted vault: its title, tags, properties, body and revision.

    Args:
        vault: Optional vault id or exact name. Left out when the account has one vault.
        path: The note's path, like ideas/plan.md.

    Returns:
        Dict with path, title, tags, properties, body, content (the stored text: the
        front matter and the body), revision, updated_at, conflict_copy_of (the item id
        this note is a conflict copy of, by its dx-conflict-copy-of key, or null) and
        marks (what marks the note, in the names of the format: ${MARKS.join(", ")};
        saved-without-note-id means an older build saved it without its note id, so
        other clients do not show it until vault_write saves it again), and
        pushed_back (the versions this call pushed back over a refused one on the
        server: a list of {id, path, revision}, empty when there was none). Pass
        revision to vault_write as expected_revision, so a write that would overwrite a
        change made elsewhere becomes a conflict copy instead. With sync_error when the
        pull failed on the network and the local copy was read.

${helpers.notice}
`,
      inputSchema: { vault: z.string().optional(), path: z.string() },
    },
    (a) =>
      helpers.json("vault_read", async () => {
        limited("vault", a.vault, TEXT_MAX);
        limited("path", a.path, TEXT_MAX);
        const vault = await which(a.vault);
        if ("ask" in vault) return { ...vault.ask, pushed_back: [] };
        const { index, syncError: sync, repaired } = await opened(vault.vaultId);
        const note = noteAt(index, a.path);
        return {
          pushed_back: repaired,
          path: note.path,
          title: note.title,
          tags: note.tags,
          properties: note.properties,
          body: note.body,
          content: note.content,
          revision: note.revision,
          updated_at: note.updatedAt,
          conflict_copy_of: note.conflictCopyOf,
          // The note's `marks`, in the names the description lists.
          marks: note.marks,
          ...syncError(sync),
        };
      }),
  );

  server.registerTool(
    "vault_write",
    {
      description: `Write one note of an encrypted vault. The note is sealed on this machine and sent with the revision it is based on, so it never overwrites a change made elsewhere: when the note changed there, the server's note stays and this text is saved as a conflict copy. A note that was deleted on another device is put back by an edit made here.

    Args:
        vault: Optional vault id or exact name. Left out when the account has one vault.
        path: The note's path, like ideas/plan.md (a relative path that ends in .md).
        body: The note's body, as Markdown (at most 8 MiB).
        title: Optional title: at most 255 characters, on one line, with no
            whitespace at its ends. Omitted, a note that already has one keeps it;
            an empty string leaves the note with no title.
        tags: Optional list of tags (at most 100). Omitted, the note keeps its own.
        properties: Optional object of other front matter keys (each key at most
            200 characters; at most 64 KiB as YAML). It cannot hold path, title or
            tags. Omitted, the note keeps its own.
        expected_revision: Optional revision this write is based on, as vault_read
            answered it. Omitted, the revision of the note on this machine is sent.

    Returns:
        Dict with path, item_id, revision and pushed. When the write put a deleted note
        back, restored_after_delete is true, with restored_path when another note
        has the path and the note got the next free one. When pushed is false, error says
        why and holds a sentence: a conflict also has conflict true,
        conflict_copy_path (where this text is now) and current_revision (the server's);
        a conflict copy the server did not take is a conflict too, with kept true: it
        stays on this machine at conflict_copy_path and is never pushed (read it with
        vault_read; to get it to the server, write it again under that path);
        a note the server refused is kept on this machine for \`dropitx vault push\`;
        a note whose item the server holds no row for any more is kept on this machine
        with recreate_next_run true: the next push creates it again;
        a note whose change on the server could not be taken, because the trash of the
        vault is full, keeps its text on this machine, marked, and a later push sends it.
        Every result carries pushed_back: the versions this write pushed back over a
        refused one on the server (a list of {id, path, revision}), empty when there
        was none. Beside it every result carries notes_behind: every note of the vault
        the trash still leaves behind (a list of {id, path}), empty when there is none,
        so the caller can tell the user.
        When vault is left out and the account has more than one, the result is
        {error, vaults, pushed_back}.

${helpers.notice}
`,
      inputSchema: {
        vault: z.string().optional(),
        path: z.string(),
        body: z.string(),
        title: z.string().optional(),
        tags: z.array(z.unknown()).optional(),
        properties: z.record(z.string(), z.unknown()).optional(),
        expected_revision: z.number().int().optional(),
      },
    },
    (a) =>
      helpers.json("vault_write", async () => {
        checkedWrite(a);
        const vault = await which(a.vault);
        if ("ask" in vault) return { ...vault.ask, pushed_back: [], notes_behind: [] };
        const path = a.path.normalize("NFC");
        const tags = a.tags === undefined ? undefined : normalizeTags((a.tags as string[]).map((tag) => tag.normalize("NFC")));
        const properties = a.properties as Record<string, unknown> | undefined;
        const account = await key.get();
        const cache = new VaultCache(vault.vaultId);
        // One lock for the whole save: the note is found, staged and sent under it.
        const outcome = await oneAtATime(vault.vaultId, () =>
          withLock(cache.dir, options.process, async () => {
            // What the cache holds is checked first: the write is planned on versions that passed.
            const checked = await verifyUnlocked(cache, account);
            let index = await buildIndex(cache, account);
            let current = index.noteAt(path);
            // A revision was named for a note this machine has not pulled yet.
            if (current === null && a.expected_revision !== undefined && a.expected_revision > 0) {
              await pullUnlocked(cache);
              await verifyUnlocked(cache, account);
              index = await buildIndex(cache, account);
              current = index.noteAt(path);
            }
            if (current === null && a.expected_revision !== undefined && a.expected_revision > 0) {
              throw new Error(`expected_revision ${a.expected_revision} was given, but no note has the path "${a.path}".`);
            }
            const plan = await planSave(cache, index, account, path);
            const baseRevision = a.expected_revision ?? plan.baseRevision;
            const content = serializeNote(
              {
                path,
                title: a.title ?? (current?.titleIsSet ? current.title : null),
                tags: tags ?? current?.frontTags ?? [],
                properties: properties ?? current?.properties ?? {},
                saveCount: plan.saveCount,
                conflictCopyOf: current?.conflictCopyOf ?? null,
              },
              a.body,
            );
            const entry = await stageWrite(cache, account, { id: plan.id, baseRevision, content, ...(plan.replacesKept === undefined ? {} : { replacing: plan.replacesKept }) });
            // This write, and each push-back the check staged: each is sent once, in this call.
            const pushed = await pushUnlocked(cache, { unlock: () => key.get(), keyAtHand: true }, [entry.id, ...checked.staged.map((back) => back.id)]);
            // After the push the cache holds the server's item, when there is one under this id.
            return { plan, baseRevision, pushed, now: cache.item(plan.id) };
          }),
        );
        indexes.delete(vault.vaultId);
        const { plan, baseRevision, pushed, now } = outcome;
        // What this call pushed back over a refused version is in the result, whatever else the write did, and so are the notes of the vault the trash still leaves behind: the caller can tell the user.
        const facts = { path, item_id: plan.id, revision: baseRevision, pushed: false, pushed_back: pushed.repaired, notes_behind: pushed.behind ?? [] };
        // A kept copy is a conflict too: the text is on this machine at `conflict_copy_path`, and is never pushed.
        const kept = pushed.kept[0];
        if (kept !== undefined && kept.because !== "concurrent" && pushed.failure !== undefined) return { ...facts, conflict: true, conflict_copy_path: kept.path, kept: true, error: pushed.failure };
        if (pushed.failure !== undefined) return { ...facts, error: pushed.failure };
        // The trash could not take the text the note had before a change from the server: nothing was copied and nothing was sent for it (section 9).
        const left = pushed.notCarried[0];
        if (left !== undefined) return { ...facts, error: "The trash of this vault is full, so nothing was copied and nothing was sent for this note. Its text stays on this machine and the note is marked; a later push sends it once the trash has room: a copy leaves it 30 days after it came." };
        // A copy of the server's text (a concurrent edit) is not this write's conflict.
        const copy = pushed.conflictCopies.find((made) => made.because !== "concurrent");
        if (copy) {
          const saved = `Nothing was overwritten: this text is saved as a conflict copy at "${copy.path}".`;
          // A copy is made over a live note only: the revision it is at now, or none when another note took the path.
          const changedTo = now?.kind === "live" ? now.item.revision : null;
          const why = copy.because === "path-taken" ? `A note with this path is already on the server (this machine had not pulled it). ${saved}` : changedTo === null ? `Another note already has this path. ${saved}` : `The note changed on the server (now revision ${changedTo}). ${saved}`;
          return { ...facts, conflict: true, conflict_copy_path: copy.path, current_revision: revisionOf(now), error: why };
        }
        // The server holds no row for the item (404 item_not_found on a replace): the text stays here, and the next push creates it again.
        if (pushed.recreate.some((again) => again.id === plan.id)) {
          return { ...facts, recreate_next_run: true, error: "The server holds no item for this note any more: nothing was sent. The text is kept on this machine, and `dropitx vault push` creates it again." };
        }
        if (pushed.sameText > 0) {
          return { ...facts, conflict: false, current_revision: revisionOf(now), error: "The server already has this text: nothing was sent." };
        }
        const revision = pushed.pushed[0]?.revision ?? baseRevision;
        const brought = pushed.restored[0];
        return { path, item_id: plan.id, revision, pushed: true, pushed_back: pushed.repaired, notes_behind: pushed.behind ?? [], ...(brought ? { restored_after_delete: true } : {}), ...(brought?.path === undefined ? {} : { restored_path: brought.path }) };
      }),
  );

  server.registerTool(
    "vault_backlinks",
    {
      description: `List the notes of an encrypted vault that link to one note.

    Args:
        vault: Optional vault id or exact name. Left out when the account has one vault.
        path: The note's path, like ideas/plan.md.

    Returns:
        Dict with path, pushed_back (the versions this call pushed back over a refused
        one on the server: a list of {id, path, revision}, empty when there was none),
        and backlinks: at most 200 of {from_path, from_title, line, text},
        one for each [[link]] in another note that resolves to this one. A link is
        unresolved, and so not listed, when no note matches it or when two do. With
        sync_error when the pull failed on the network and the local copy was read.

${helpers.notice}
`,
      inputSchema: { vault: z.string().optional(), path: z.string() },
    },
    (a) =>
      helpers.json("vault_backlinks", async () => {
        limited("vault", a.vault, TEXT_MAX);
        limited("path", a.path, TEXT_MAX);
        const vault = await which(a.vault);
        if ("ask" in vault) return { ...vault.ask, pushed_back: [] };
        const { index, syncError: sync, repaired } = await opened(vault.vaultId);
        const note = noteAt(index, a.path);
        return {
          pushed_back: repaired,
          path: note.path,
          backlinks: index
            .backlinks(a.path)
            .slice(0, BACKLINKS_MAX)
            .map((link) => ({ from_path: link.from.path, from_title: link.from.title, line: link.line, text: link.text })),
          ...syncError(sync),
        };
      }),
  );
}

/** The revision of the server's item under an id; null when it has none. */
function revisionOf(cached: ReturnType<VaultCache["item"]>): number | null {
  if (cached === null) return null;
  return cached.kind === "live" ? cached.item.revision : cached.revision;
}
