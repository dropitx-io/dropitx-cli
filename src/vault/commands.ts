/**
 * `dropitx vault …`: list, create, pull, push, status, put, get, search and backlinks.
 *
 * The key and the plain text never leave the machine: a push sends sealed containers,
 * and the cache on disk holds ciphertext only. A write is staged in the outbox before it
 * is sent, so a failed push never loses text; a write based on an old revision never
 * overwrites the server's item, and the local text becomes a conflict copy.
 *
 * The passphrase comes as it does for every command: `--key-stdin`, then
 * `DROPITX_PASSPHRASE`, then the hidden prompt. A command asks for it only at the moment
 * it needs it. `pull` and `push` of entries the server takes as they are need no key at
 * all; `list` and `status` never ask: they read names and note paths only when a
 * passphrase is given without a prompt.
 *
 * This module never touches `process`: it works through the `CliIO` and the few helpers
 * `program.ts` hands it (how to fail, how to unlock the account key).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidArgumentError, Option, type Command } from "commander";
import {
  type KeyFlags,
  type UnlockedAccount,
  fetchAccountKey,
  openOwnerItem,
  passphraseFromEnv,
  passphraseFromStdin,
  sealItem,
  unlockAccountKey,
} from "../account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode, utf8Encode, wipe } from "../crypto/index.js";
import { isValidUtf8 } from "../items.js";
import { type Paint, formatTable } from "../output.js";
import { decodeStrictBase64 } from "../page-reader.js";
import type { CliIO } from "../program.js";
import { terminalSafe } from "../terminal.js";
import { VaultCache, vaultsRoot } from "./cache.js";
import { type VaultSummary, VaultClientError, createVault, getAccount, listVaults } from "./client.js";
import { VAULT_NAME_META, isItemId, newItemId, normalizeVaultName, notePathProblem, preparePutText, samePath, vaultNameProblem } from "./format.js";
import { buildIndex, type NoteRecord, type VaultIndex } from "./index.js";
import { type ProcessView, withLock } from "./lock.js";
import { type PushResult, openEntry, pullUnlocked, pullVault, pushUnlocked, pushVault, stageWrite } from "./sync.js";

/** The account key of one command: unlocked the first time a step needs it. */
interface KeySource {
  get(): Promise<UnlockedAccount>;
}

/** What `program.ts` hands the vault commands, so this module never touches `process`. */
export interface VaultCommandContext {
  io: CliIO;
  paint: Paint;
  /** Prints the error (and usage hints) to stderr and exits 1. */
  fail: (message: string, ...hints: string[]) => never;
  /** Prints the error (and usage hints) to stderr and exits 2: the arguments cannot be right. */
  failUsage: (message: string, ...hints: string[]) => never;
  /** Unlocks the account key by the passphrase sources of the CLI, or fails. The caller wipes the key. */
  unlock: (flags: KeyFlags) => Promise<UnlockedAccount>;
  /** On a terminal `--key-stdin` would echo the passphrase: refuse it first. */
  refuseKeyStdinOnTerminal: (flags: KeyFlags) => void;
}

const KEY_STDIN = "Read the account passphrase from stdin (one line)";
const safe = terminalSafe;
const describe = (error: unknown): string => safe(error instanceof Error ? error.message : String(error));
const count = (value: string): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("A whole number of 1 or more.");
  return n;
};

export function registerVaultCommands(program: Command, ctx: VaultCommandContext): void {
  const { io, paint: p } = ctx;
  const line = (text = ""): void => io.out(`${text}\n`);
  const proc: ProcessView = { pid: io.pid, alive: io.alive };

  /** Runs one step and turns its failure into the command's error. */
  const orFail = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      return ctx.fail(`Error: ${describe(error)}`);
    }
  };

  /** The passphrase sources of the CLI, asked for the first time a step needs the key; the key is wiped when the command ends. */
  const withKey = async <T>(flags: KeyFlags, body: (key: KeySource) => Promise<T>): Promise<T> => {
    const held: { account: UnlockedAccount | null } = { account: null };
    let pending: Promise<UnlockedAccount> | null = null;
    const key: KeySource = {
      get: () => {
        if (held.account) return Promise.resolve(held.account);
        pending ??= ctx.unlock(flags).then((unlocked) => (held.account = unlocked));
        return pending;
      },
    };
    try {
      return await body(key);
    } finally {
      held.account?.wipe();
      held.account = null;
    }
  };

  /** A passphrase given without a prompt (`--key-stdin`, else the environment), or null when there is none: for the commands that never ask. */
  const withGivenKey = async <T>(flags: KeyFlags, body: (key: KeySource | null) => Promise<T>): Promise<T> => {
    ctx.refuseKeyStdinOnTerminal(flags);
    let account: UnlockedAccount | null = null;
    try {
      const passphrase = flags.keyStdin ? await orFail(() => passphraseFromStdin(io.stdin)) : passphraseFromEnv();
      if (passphrase !== undefined) account = await orFail(async () => unlockAccountKey(await fetchAccountKey(), passphrase as string));
      const unlocked = account;
      return await body(unlocked === null ? null : { get: async () => unlocked });
    } finally {
      account?.wipe();
      account = null;
    }
  };

  /** The name of a vault, opened with the account key: null for a vault without one, or one this key cannot open. */
  const vaultName = async (vault: VaultSummary, account: UnlockedAccount): Promise<string | null> => {
    const container = vault.name === null ? null : decodeStrictBase64(vault.name);
    if (container === null || vault.name_dek_wrapped === null) return null;
    try {
      return utf8Decode((await openOwnerItem(container, b64urlDecode(vault.name_dek_wrapped), account)).plaintext);
    } catch {
      return null;
    }
  };

  /** The vaults this machine has pulled: their folders under ~/.dropitx/vaults with a state file. */
  const localVaultIds = (): string[] => {
    try {
      return readdirSync(vaultsRoot()).filter((id) => isItemId(id) && existsSync(join(vaultsRoot(), id, "state.json")));
    } catch {
      return [];
    }
  };

  /**
   * The id of the vault the caller named, or of the account's one vault. An id needs no
   * lookup. Without one, and with the server out of reach, the one vault this machine
   * has pulled is used (the key may already be unlocked in a long-lived process).
   */
  const resolveVault = async (wanted: string | undefined, key: KeySource | null): Promise<string> => {
    if (wanted !== undefined && isItemId(wanted)) return wanted;
    let vaults: VaultSummary[];
    try {
      ({ vaults } = await listVaults());
    } catch (error) {
      const local = localVaultIds();
      if (error instanceof VaultClientError && error.kind === "network" && wanted === undefined && local.length === 1) return local[0]!;
      return ctx.fail(`Error: ${describe(error)}`);
    }
    if (wanted === undefined) {
      if (vaults.length === 1) return vaults[0]!.id;
      if (vaults.length === 0) return ctx.fail("Error: The account has no vault yet.", "Create one with `dropitx vault create <name>`.");
      return ctx.fail(`Error: The account has ${vaults.length} vaults: name the one you mean, by its id or its exact name.`, ...vaults.map((vault) => `  ${vault.id}`), "The names are in `dropitx vault list`.");
    }
    // A name is sealed: only the key can read it.
    if (key === null) {
      return ctx.fail(`Error: "${safe(wanted)}" is not a vault id.`, "To name a vault by its name, pass the passphrase: this command does not ask for it.");
    }
    const account = await key.get();
    for (const vault of vaults) if ((await vaultName(vault, account)) === wanted) return vault.id;
    return ctx.fail(`Error: No vault has the name "${safe(wanted)}".`);
  };

  /** Pulls (under the lock of the vault) and reads its notes. When the server cannot be reached and a local copy exists, that copy is read and a warning says so. */
  const syncedIndex = async (vaultId: string, account: UnlockedAccount): Promise<VaultIndex> => {
    const cache = new VaultCache(vaultId);
    try {
      return await withLock(cache.dir, proc, async () => {
        await pullUnlocked(cache);
        return buildIndex(cache, account);
      });
    } catch (error) {
      if (error instanceof VaultClientError && error.kind === "network" && existsSync(join(cache.dir, "state.json"))) {
        io.err(`${p.yellow(`Warning: the server could not be reached (${error.message}); this is the local copy as of the last pull.`)}\n`);
        return buildIndex(cache, account);
      }
      throw error;
    }
  };

  /** The note a path names, or the command's error. */
  const noteAt = (index: VaultIndex, path: string, vaultId: string): NoteRecord => {
    const note = index.noteAt(path);
    if (note === null) return ctx.fail(`Error: No note has the path "${safe(path)}" in vault ${vaultId}.`, 'Run `dropitx vault search ""` to list the notes.');
    return note;
  };

  /**
   * The arguments of a command whose vault may be left out: `<vault>` first when it is
   * named, and the account's one vault when it is not. `rest` is how many arguments
   * follow the vault.
   */
  const splitVault = (args: string[], rest: number, usage: string): { wanted: string | undefined; rest: string[] } => {
    if (args.length === rest) return { wanted: undefined, rest: args };
    if (args.length === rest + 1) return { wanted: args[0], rest: args.slice(1) };
    return ctx.failUsage(`Error: ${rest + 1} arguments at most: the vault, then ${rest}.`, usage);
  };

  /** What a save became, in one line. */
  const reportSave = (result: PushResult, path: string): void => {
    const copy = result.conflictCopies[0];
    if (copy) {
      line(`The note changed on the server. Your text is saved as a conflict copy: ${safe(copy.path)} (item ${copy.id}).`);
      return;
    }
    if (result.sameText > 0) {
      line("The server already has this text: nothing was sent.");
      return;
    }
    const pushed = result.pushed[0];
    if (pushed) line(`Saved ${safe(path)} (item ${pushed.id}, revision ${pushed.revision}).`);
  };

  const vault = program.command("vault").description("Encrypted vaults: pull, push and read notes (needs an API key and an account key).");

  vault
    .command("list")
    .description("List the vaults of the account. Names are shown when the passphrase is given with --key-stdin or DROPITX_PASSPHRASE; this command never asks.")
    .option("--key-stdin", KEY_STDIN)
    .action(async (flags: KeyFlags) =>
      withGivenKey(flags, async (key) => {
        const { vaults, vault_limit } = await orFail(() => listVaults());
        if (key === null) {
          io.out(formatTable("Vaults", ["Id"], vaults.map((each) => [each.id]), p));
          line(`${vaults.length} of ${vault_limit} vaults on this plan.`);
          line("Names are locked: pass the passphrase with --key-stdin, or set DROPITX_PASSPHRASE, to show them.");
          return;
        }
        const account = await key.get();
        const rows: string[][] = [];
        for (const each of vaults) rows.push([each.id, safe((await vaultName(each, account)) ?? "(no name)")]);
        io.out(formatTable("Vaults", ["Id", "Name"], rows, p));
        line(`${vaults.length} of ${vault_limit} vaults on this plan.`);
      }),
    );

  vault
    .command("create")
    .description("Create a vault with a name. The name is sealed on this machine: the server stores ciphertext only.")
    .argument("<name>", "The vault's name (at most 100 characters, on one line)")
    .option("--key-stdin", KEY_STDIN)
    .action(async (name: string, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const clean = normalizeVaultName(name);
      const problem = vaultNameProblem(clean);
      if (problem !== null) return ctx.failUsage(`Error: ${problem}`, "Usage: dropitx vault create <name>");
      await withKey(flags, async (key) => {
        const account = await key.get();
        const sealed = await orFail(() => sealItem(utf8Encode(clean), VAULT_NAME_META, account));
        try {
          const created = await orFail(() => createVault({ name: Buffer.from(sealed.container).toString("base64"), name_dek_wrapped: b64urlEncode(sealed.dekWrapped) }));
          line(p.green(`Vault created: ${created.id}`));
          line(`Name: ${safe(clean)}`);
        } finally {
          wipe(sealed.dataKey);
        }
      });
    });

  vault
    .command("pull")
    .description("Fetch a vault's changes to this machine. Never asks for the passphrase.")
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const result = await orFail(() => pullVault(target, proc));
        line(`Vault ${target}: ${result.added} new, ${result.changed} changed, ${result.deleted} deleted (cursor ${result.cursor}).`);
        line(`Local changes now in conflict: ${result.conflicts}.`);
      });
    });

  vault
    .command("push")
    .description("Send the writes waiting on this machine. A note that changed on the server is kept there, and the local text becomes a conflict copy.")
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const result = await orFail(() => pushVault(target, proc, { unlock: () => key.get() }));
        for (const copy of result.conflictCopies) line(`Conflict copy: ${safe(copy.path)} (item ${copy.id}).`);
        for (const pushed of result.pushed) line(`Pushed item ${pushed.id} (revision ${pushed.revision}).`);
        if (result.sameText > 0) line(`Same text already on the server: ${result.sameText} (nothing copied).`);
        if (result.pushed.length === 0 && result.conflictCopies.length === 0 && result.sameText === 0 && result.waiting === 0) line("Nothing to push.");
        line(`Still waiting: ${result.waiting}.`);
        if (result.failure !== undefined) ctx.fail(`Error: ${safe(result.failure)}`);
      });
    });

  vault
    .command("status")
    .description("Say where a vault stands: cursor, last pull, notes, waiting writes and storage. Never asks for the passphrase.")
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) =>
      withGivenKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const state = await orFail(async () => {
          const cache = new VaultCache(target);
          return withLock(cache.dir, proc, async () => {
            let live = 0;
            let deleted = 0;
            for (const id of cache.itemIds()) {
              if (cache.item(id)?.kind === "live") live += 1;
              else deleted += 1;
            }
            return { state: cache.state(), live, deleted, cache };
          });
        });
        const conflicts = state.state.outbox.filter((entry) => entry.state === "conflict").length;
        line(`Vault ${target}`);
        line(`Cursor: ${state.state.cursor}`);
        line(`Last pull: ${state.state.pulled_at ?? "never"}`);
        line(`Notes: ${state.live} live, ${state.deleted} deleted`);
        line(`Local changes: ${state.state.outbox.length - conflicts} waiting, ${conflicts} in conflict`);
        if (key === null) {
          const hint = "pass the passphrase (--key-stdin or DROPITX_PASSPHRASE) to tell";
          line(`Duplicate paths: ${hint}`);
          line(`Unsorted notes: ${hint}`);
        } else {
          const index = await orFail(async () => buildIndex(state.cache, await key.get()));
          line(`Duplicate paths: ${index.duplicates().length}`);
          line(`Unsorted notes: ${index.notes.filter((note) => note.unsorted).length}`);
          if (index.unreadable > 0) line(`Notes that cannot be opened: ${index.unreadable}`);
        }
        // The storage line is left out when the account cannot be read.
        await getAccount().then(
          (info) => line(`Storage: ${info.storage_used_bytes} of ${info.storage_limit_bytes} bytes used`),
          () => {},
        );
      }),
    );

  vault
    .command("put")
    .description("Save a note and send it. The file is the whole note text, as `get` prints it; without front matter the path is added. `-` reads stdin.")
    .usage("[vault] <path> <file>")
    .argument("[args...]", "The vault (an id or its exact name; left out when the account has one vault), the note's path like ideas/plan.md, and the file with its text or - for stdin")
    .option("--key-stdin", KEY_STDIN)
    .action(async (args: string[], flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const usage = "Usage: dropitx vault put [vault] <path> <file>";
      const { wanted, rest } = splitVault(args, 2, usage);
      const [path, file] = rest as [string, string];
      if (flags.keyStdin && file === "-") return ctx.failUsage("Error: With --key-stdin, stdin carries the passphrase: give a file argument instead.", usage);
      const notePath = path.normalize("NFC");
      const problem = notePathProblem(notePath);
      if (problem !== null) return ctx.failUsage(`Error: "${safe(notePath)}" is not a valid note path: ${problem}`, usage);
      let bytes: Buffer;
      try {
        bytes = file === "-" ? await readAll(io.stdin) : readFileSync(file);
      } catch (error) {
        return ctx.fail(`Error reading ${file}: ${describe(error)}`);
      }
      if (!isValidUtf8(bytes)) return ctx.fail("Error: That file is not UTF-8 text, so it cannot be a note.");
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const cache = new VaultCache(target);
        const outcome = await orFail(() =>
          withLock(cache.dir, proc, async (): Promise<PutOutcome> => {
            const index = await buildIndex(cache, account);
            const plan = await planWrite(cache, index, account, notePath);
            const prepared = preparePutText(bytes.toString("utf8"), notePath, plan.saveCount);
            if ("mismatch" in prepared) return { kind: "mismatch", path: prepared.mismatch };
            const entry = await stageWrite(cache, account, { id: plan.id, baseRevision: plan.baseRevision, content: prepared.content });
            return { kind: "saved", result: await pushUnlocked(cache, { unlock: () => key.get() }, entry.id) };
          }),
        );
        if (outcome.kind === "mismatch") {
          return ctx.failUsage(`Error: The file's front matter names another path: "${safe(outcome.path)}". Pass that path, or remove the path line from the file.`, usage);
        }
        if (outcome.result.failure !== undefined) ctx.fail(`Error: ${safe(outcome.result.failure)}`);
        reportSave(outcome.result, notePath);
      });
    });

  vault
    .command("get")
    .description("Print a note's stored text as it is, to stdout.")
    .usage("[vault] <path>")
    .argument("[args...]", "The vault (an id or its exact name; left out when the account has one vault) and the note's path")
    .option("--key-stdin", KEY_STDIN)
    .action(async (args: string[], flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const { wanted, rest } = splitVault(args, 1, "Usage: dropitx vault get [vault] <path>");
      const path = rest[0] as string;
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const index = await orFail(() => syncedIndex(target, account));
        const content = noteAt(index, path, target).content;
        // The note goes to the terminal as it is, byte for byte, as `get` writes a page.
        const write = io.writeBytes;
        if (write) write(utf8Encode(content));
        else io.out(content);
      });
    });

  vault
    .command("search")
    .description("Find text in the notes: in the title, the path, the tags and the body. An empty query lists every note.")
    .usage("[vault] <query>")
    .argument("[args...]", "The vault (an id or its exact name; left out when the account has one vault) and the text to find, or \"\" to list every note")
    .option("--tag <tag>", "Only the notes with this tag, or one nested under it")
    .addOption(new Option("--limit <n>", "At most this many notes").argParser(count))
    .option("--key-stdin", KEY_STDIN)
    .action(async (args: string[], flags: KeyFlags & { tag?: string; limit?: number }) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const { wanted, rest } = splitVault(args, 1, "Usage: dropitx vault search [vault] <query>");
      const query = rest[0] as string;
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const index = await orFail(() => syncedIndex(target, account));
        const { results, truncated } = index.search(query, { tag: flags.tag, limit: flags.limit });
        for (const { note, matches } of results) {
          const head = `${safe(note.path)}  ${safe(note.title)}`;
          if (matches.length === 0) line(head);
          for (const match of matches) {
            line(match.line === undefined ? `${head}  [${match.field}] ${safe(match.text)}` : `${head}  ${match.line}: ${safe(match.text)}`);
          }
        }
        if (truncated) io.err(`${p.dim("(more notes match: pass a higher --limit)")}\n`);
      });
    });

  vault
    .command("backlinks")
    .description("List the notes that link to one: the other note's path, the line number and the line.")
    .usage("[vault] <path>")
    .argument("[args...]", "The vault (an id or its exact name; left out when the account has one vault) and the note's path")
    .option("--key-stdin", KEY_STDIN)
    .action(async (args: string[], flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const { wanted, rest } = splitVault(args, 1, "Usage: dropitx vault backlinks [vault] <path>");
      const path = rest[0] as string;
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const index = await orFail(() => syncedIndex(target, account));
        noteAt(index, path, target);
        const links = index.backlinks(path);
        if (links.length === 0) line(`No notes link to ${safe(path)}.`);
        for (const link of links) line(`${safe(link.from.path)}  ${safe(link.from.title)}  ${link.line}: ${safe(link.text)}`);
      });
    });
}

/** How `put` ended: the file named another path, or the save was staged and pushed. */
type PutOutcome = { kind: "mismatch"; path: string } | { kind: "saved"; result: PushResult };

/** Reads a stream to the end. */
async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

/** The item a save of `path` is written for: the live note at that path, a new note staged earlier and not sent yet, or a new item. */
async function planWrite(
  cache: VaultCache,
  index: VaultIndex,
  account: UnlockedAccount,
  path: string,
): Promise<{ id: string; baseRevision: number; saveCount: number }> {
  const live = index.noteAt(path);
  // Every save raises the count by one; a note that has none gets 1.
  if (live) return { id: live.id, baseRevision: live.revision, saveCount: live.saveCount === null ? 1 : live.saveCount + 1 };
  for (const entry of cache.state().outbox) {
    if (entry.base_revision === 0 && samePath((await openEntry(entry, account)).path, path)) return { id: entry.id, baseRevision: 0, saveCount: 1 };
  }
  return { id: newItemId(), baseRevision: 0, saveCount: 1 };
}
