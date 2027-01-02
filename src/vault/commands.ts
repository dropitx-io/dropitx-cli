/**
 * `dropitx vault …`: list, create, pull, push, status, put, get, search, backlinks, trash
 * and restore.
 *
 * The key and the plain text never leave the machine: a push sends sealed containers,
 * and the cache on disk holds ciphertext only. A write is staged in the outbox before it
 * is sent, so a failed push never loses text; a write based on an old revision never
 * overwrites the server's item: when the note changed on the server, the server's note
 * stays and the local text becomes a conflict copy. An edit of a note that was deleted
 * on another device puts the note back.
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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidArgumentError, Option, type Command } from "commander";
import {
  type KeyFlags,
  type UnlockedAccount,
  fetchAccountKey,
  openOwnerItem,
  passphraseFromEnv,
  passphraseFromStdin,
  passphraseInEnv,
  sealItem,
  unlockAccountKey,
} from "../account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode, utf8Encode, wipe } from "../crypto/index.js";
import { isValidUtf8 } from "../items.js";
import { type Paint, formatTable } from "../output.js";
import { decodeStrictBase64 } from "../page-reader.js";
import type { CliIO } from "../program.js";
import { terminalSafe } from "../terminal.js";
import { VaultCache, containerSha256 } from "./cache.js";
import { createVault, getAccount, listVaults } from "./client.js";
import { isItemId, MARKS, MARK_TEXT, type Mark, marksText, OTHER_VERSION_MARKS, VAULT_NAME_META, normalizeVaultName, notePathProblem, preparePutText, tagFilterProblem, vaultNameProblem, visibleEscapes } from "./format.js";
import { buildIndex, type NoteRecord, readStoredItem, type VaultIndex } from "./index.js";
import { type ProcessView, withLock } from "./lock.js";
import { type KeySource, type OpenedVault, VaultChoiceError, VaultUsageError, findVaultId, openVault, planSave, vaultName } from "./service.js";
import { type PushResult, type Repaired, pullVault, pushPulled, pushUnlocked, pushVault, restoreTrashed, stageWrite, TRASH_DAYS, verifyUnlocked } from "./sync.js";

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
/** A string the CLI shows: without control characters, and with a format character as a visible escape. */
const safe = (text: string): string => visibleEscapes(terminalSafe(text));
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

  /** Runs one step and turns its failure into the command's error. What the caller passed wrongly is left to `sayIt`. */
  const orFail = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      if (error instanceof VaultUsageError) throw error;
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

  /** Says a failure of the service the CLI's way: a bad argument exits 2, and when the caller must choose a vault the vaults are listed. */
  const sayIt = (error: unknown): never => {
    if (error instanceof VaultChoiceError) {
      return ctx.failUsage(`Error: ${error.message}`, ...error.vaults.map((vault) => (vault.name === null ? `  ${vault.id}` : `  ${vault.id}  ${safe(vault.name)}`)));
    }
    if (error instanceof VaultUsageError) return ctx.failUsage(`Error: ${error.message}`);
    return ctx.fail(`Error: ${describe(error)}`);
  };

  /** The id of the vault the caller named, or of the account's one vault. */
  const resolveVault = async (wanted: string | undefined, key: KeySource | null): Promise<string> => {
    try {
      return await findVaultId(wanted, key);
    } catch (error) {
      return sayIt(error);
    }
  };

  /**
   * The id of the vault the caller named, for a command that never asks for the passphrase.
   * A vault's name is sealed: only the key can read it. So a vault named by its name needs
   * the passphrase given without a prompt (`--key-stdin`, `DROPITX_PASSPHRASE`); without one
   * the command is a usage error that says how to name a vault. `given` says whether one
   * was, as the command started: the environment is read once, and not after that.
   */
  const resolveVaultWithoutAsking = async (wanted: string | undefined, given: boolean, key: KeySource | null, command: "pull" | "status" | "trash" | "trash remove", usage: string): Promise<string> => {
    if (wanted !== undefined && !isItemId(wanted) && !given) {
      return ctx.failUsage(
        `Error: To name a vault by its name, pass the passphrase with --key-stdin or DROPITX_PASSPHRASE: \`dropitx vault ${command}\` never asks for it. Or name the vault by its id, as \`dropitx vault list\` shows it.`,
        usage,
      );
    }
    return resolveVault(wanted, key);
  };

  /**
   * Says what each push-back did. The server's version was refused, because it could not
   * be read, or it was a concurrent edit, made on a device that had not seen this machine's
   * last change: then its text is kept as a conflict copy, which the sentence names.
   */
  const reportRepaired = (repaired: readonly Repaired[]): void => {
    for (const back of repaired) {
      const what = back.path === null ? `note ${back.id}` : safe(back.path);
      if (back.copy !== undefined) line(`The server had another version of ${what}, written on a device that had not seen your last change. Your version was saved again as revision ${back.revision}, and that one is kept as a conflict copy: ${safe(back.copy.path)}.`);
      else if (back.over === "concurrent") line(`The server had an earlier text of ${what}: nothing changed for yours, and it was saved again as revision ${back.revision}.`);
      else line(`The server had a version of ${what} that could not be read; your version was saved again as revision ${back.revision}.`);
    }
  };

  /** Says the files of the trash that a run skipped: a file that is not a copy, a copy that cannot be read. Each was never read, and nothing stopped. */
  const saySkipped = (warnings: readonly string[] | undefined): void => {
    for (const one of warnings ?? []) io.err(`${p.yellow(`Warning: ${safe(one)}`)}\n`);
  };

  /** The notes behind for a full trash, named as the sentences name them: by their path when the key could read it, else by their item. */
  const namedNotes = (notes: readonly { id: string; path: string | null }[]): string[] => notes.map((note) => (note.path === null ? `item ${note.id}` : `"${safe(note.path)}"`));

  /** Whether a passphrase is at hand that needs no prompt (`--key-stdin` or the environment). */
  const keyGiven = (flags: KeyFlags): boolean => flags.keyStdin || passphraseInEnv();

  /** Pulls the vault and reads its notes. When the pull fails on the network, the local copy is read and a warning says so on stderr. */
  const open = async (vaultId: string, account: UnlockedAccount): Promise<VaultIndex> => {
    let opened: OpenedVault;
    try {
      opened = await openVault(vaultId, account, proc);
    } catch (error) {
      return sayIt(error);
    }
    if (opened.syncError !== null) {
      // The sentence of a network error is text from outside too: it reaches the terminal through the same steps as a path or a title.
      io.err(`${p.yellow(`Warning: the server could not be reached (${safe(opened.syncError)}); this is the local copy as of the last pull.`)}\n`);
    }
    // A note whose change from the server was not taken, because the trash is full, is read with the text it had. Reading is not syncing, so the command goes on; the warning says which notes are behind.
    const behind = opened.index.notes.filter((note) => note.marks.includes("trash-full"));
    if (behind.length > 0) io.err(`${p.yellow(`Warning: ${trashFull(behind.map((note) => `"${safe(note.path)}"`))}`)}\n`);
    saySkipped(opened.warnings);
    reportRepaired(opened.repaired);
    return opened.index;
  };

  /** The note a path names, or the command's error. */
  const noteAt = (index: VaultIndex, path: string, vaultId: string): NoteRecord => {
    const note = index.noteAt(path);
    if (note === null) return ctx.fail(`Error: No note has the path "${safe(path)}" in vault ${vaultId}.`, 'Run `dropitx vault search ""` to list the notes.');
    return note;
  };

  /**
   * The vault of a command whose vault may be left out. Commander fills the arguments
   * from the left, so with one missing the vault is the last one given: `[vault] [path]
   * [file]` given two is a path and a file, and the account's one vault is used.
   */
  const vaultOf = (given: (string | undefined)[], usage: string): string | undefined => {
    if (given.at(-1) === undefined) return undefined;
    if (given[0] === undefined) return ctx.failUsage(`Error: That command needs ${given.length - 1} arguments after the vault, when the vault is named.`, usage);
    return given[0];
  };

  /**
   * Said when the trash of the vault is full and notes keep their text for it (format
   * document, section 9): the change from the server was not taken, and a later run takes
   * it once the trash has room. `notes` names them, each already made safe for the terminal.
   */
  const trashFull = (notes: readonly string[]): string => {
    const one = notes.length === 1;
    return one
      ? `The trash of this vault is full, so the change of ${notes[0]} on the server was not taken: nothing was copied and nothing was sent for it. The note keeps its text and its edit stays on this device and goes out with a later run, once the trash has room: a copy leaves it 30 days after it came.`
      : `The trash of this vault is full, so the changes of ${notes.join(", ")} on the server were not taken: nothing was copied and nothing was sent for them. The notes keep their texts and their edits stay on this device and go out with a later run, once the trash has room: a copy leaves it 30 days after it came.`;
  };

  /** What a save became, in one line. */
  const reportSave = (result: PushResult, path: string): void => {
    // A copy of the server's text (a concurrent edit) is not this save's: the push says it as any other copy.
    const copy = result.conflictCopies.find((made) => made.because !== "concurrent");
    if (copy) {
      line(
        copy.because === "path-taken"
          ? `A note with this path is already on the server (this machine had not pulled it). Your text is saved as a conflict copy: ${safe(copy.path)} (item ${copy.id}).`
          : `The note changed on the server. Your text is saved as a conflict copy: ${safe(copy.path)} (item ${copy.id}).`,
      );
      return;
    }
    const back = result.restored[0];
    if (back) {
      line(`The note was deleted on another device; your edit brings it back: ${safe(back.path ?? path)} (item ${back.id}, revision ${back.revision}).`);
      return;
    }
    if (result.sameText > 0) {
      line("The server already has this text: nothing was sent.");
      return;
    }
    const again = result.recreate[0];
    if (again) {
      line(`The server holds no item ${again.id} any more, so nothing was sent. The text is kept on this machine: \`dropitx vault push\` creates it again, and so does saving the note again.`);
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
    .argument("[vault]", "A vault id, or its exact name with the passphrase given with --key-stdin or DROPITX_PASSPHRASE (this command never asks); left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      await withKey(flags, async (key) => {
        // `keyGiven` is asked before the first `key.get()`: unlocking reads the passphrase out of the environment, and the look finds nothing after that.
        const target = await resolveVaultWithoutAsking(wanted, keyGiven(flags), key, "pull", "Usage: dropitx vault pull [vault]");
        // With a passphrase given without a prompt, what the pull brought is checked, and a refused version is pushed back over.
        const result = await orFail(() => pullVault(target, proc, keyGiven(flags) ? { keyAtHand: () => key.get() } : {}));
        line(`Vault ${target}: ${result.added} new, ${result.changed} changed, ${result.deleted} deleted (cursor ${result.cursor}).`);
        line(`Local changes now in conflict: ${result.conflicts}.`);
        if (result.restores > 0) line(`Local edits waiting on a note that was deleted on another device: ${result.restores}. \`dropitx vault push\` puts them back.`);
        reportRepaired(result.repaired);
        saySkipped(result.warnings);
        // The pull fetched every change, but one was not taken: the command did not do all it was asked, and says which note is behind.
        if (result.stopped.length > 0) ctx.fail(`Error: ${trashFull(result.stopped.map((note) => `"${safe(note.path)}"`))}`);
      });
    });

  vault
    .command("push")
    .description("Send the writes waiting on this machine. A note that changed on the server is kept there, and the local text becomes a conflict copy. An edit of a note that was deleted on another device puts the note back.")
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        // With a passphrase given without a prompt, what the pull brought is checked before anything is sent.
        const result = await orFail(() => pushVault(target, proc, { unlock: () => key.get(), keyAtHand: keyGiven(flags) }));
        for (const copy of result.conflictCopies) line(`Conflict copy: ${safe(copy.path)} (item ${copy.id}).`);
        // A push-back is said once, by its sentence below.
        for (const pushed of result.pushed) {
          if (result.repaired.some((back) => back.id === pushed.id)) continue;
          // A conflict copy is said to be one, by the flag its outbox entry carries: never by its name.
          if (result.pushedCopies.includes(pushed.id)) line(`Pushed the conflict copy (item ${pushed.id}, revision ${pushed.revision}).`);
          else {
            const brought = result.restored.find((back) => back.id === pushed.id);
            line(
              brought
                ? `Restored item ${pushed.id} (revision ${pushed.revision}): it was deleted on another device, and an edit made here brings it back${brought.path === undefined ? "" : ` at ${safe(brought.path)}, since another note has the path the edit had`}.`
                : `Pushed item ${pushed.id} (revision ${pushed.revision}).`,
            );
          }
        }
        if (result.sameText > 0) line(`Same text already on the server: ${result.sameText} (nothing copied).`);
        for (const again of result.recreate) line(`The server holds no item ${again.id} any more: the next push creates it again.`);
        if (result.pushed.length === 0 && result.conflictCopies.length === 0 && result.sameText === 0 && result.waiting === 0) line("Nothing to push.");
        reportRepaired(result.repaired);
        line(`Still waiting: ${result.waiting}.`);
        saySkipped(result.warnings);
        if (result.failure !== undefined) ctx.fail(`Error: ${safe(result.failure)}`);
        // A note the trash leaves behind is a failure of the command, though the other entries went, and though this push had nothing of its own to send: a script that reads the exit code must not believe that every note is in step.
        if (result.behind !== undefined && result.behind.length > 0) ctx.fail(`Error: ${trashFull(namedNotes(result.behind))}`);
      });
    });

  vault
    .command("status")
    .description("Say where a vault stands: cursor, last pull, notes, waiting writes and storage. Never asks for the passphrase.")
    .argument("[vault]", "A vault id, or its exact name with the passphrase given with --key-stdin or DROPITX_PASSPHRASE (this command never asks); left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) =>
      withGivenKey(flags, async (key) => {
        const target = await resolveVaultWithoutAsking(wanted, key !== null, key, "status", "Usage: dropitx vault status [vault]");
        const state = await orFail(async () => {
          const cache = new VaultCache(target);
          return withLock(cache.dir, proc, async () => {
            let live = 0;
            let deleted = 0;
            for (const id of cache.itemIds()) {
              if (cache.item(id)?.kind === "live") live += 1;
              else deleted += 1;
            }
            // With a passphrase given without a prompt, what the cache holds is checked, and a refused version is pushed back over.
            let repaired: Repaired[] = [];
            let refusedNow: string[] = [];
            if (key !== null) {
              const account = await key.get();
              const found = await verifyUnlocked(cache, account);
              refusedNow = found.refused;
              const staged = found.staged.map((back) => back.id);
              if (staged.length > 0) repaired = (await pushPulled(cache, { unlock: async () => account, keyAtHand: true }, staged)).repaired;
            }
            const held = cache.state();
            const aside = cache.refusedIds();
            const trashed = cache.trashIds().reduce((count, id) => count + cache.trashCopies(id).length, 0);
            const pushingBack = held.outbox.filter((entry) => entry.answers !== undefined).map((entry) => entry.id);
            // The notes whose marks say the server held a version that is not the note. A version met now counts too, as one ignored for a deleted note does: its copy is in the trash.
            const other = Object.entries(held.marks).filter(([, marks]) => marks.some((mark) => OTHER_VERSION_MARKS.includes(mark))).map(([id]) => id);
            const bad = new Set([...other, ...aside, ...pushingBack, ...refusedNow]);
            return { state: held, live, deleted, trashed, cache, bad, aside, repaired };
          });
        });
        const conflicts = state.state.outbox.filter((entry) => entry.state === "conflict").length;
        const restores = state.state.outbox.filter((entry) => entry.state === "restore").length;
        const kept = state.state.outbox.filter((entry) => entry.state === "kept").length;
        line(`Vault ${target}`);
        line(`Cursor: ${state.state.cursor}`);
        line(`Last pull: ${state.state.pulled_at ?? "never"}`);
        line(`Notes: ${state.live} live, ${state.deleted} deleted, ${state.trashed} in the trash`);
        line(`Local changes: ${state.state.outbox.length - conflicts - restores - kept} waiting, ${conflicts} in conflict, ${restores} to restore${kept > 0 ? `, ${kept} kept, not pushed` : ""}`);
        if (state.bad.size > 0) {
          const answered = Object.entries(state.state.marks).filter(([id, marks]) => marks.includes("refused-version") && !state.state.outbox.some((entry) => entry.id === id && entry.answers !== undefined)).length;
          line(`${state.bad.size === 1 ? "1 note met" : `${state.bad.size} notes met`} a version on the server that is not the note; ${answered === 0 ? "none" : answered} pushed back.`);
        }
        if (state.aside.length > 0) line(`Kept aside, with no version of this machine to put back: ${state.aside.join(", ")}`);
        reportRepaired(state.repaired);
        if (key === null) {
          const hint = "pass the passphrase (--key-stdin or DROPITX_PASSPHRASE) to tell";
          line(`Duplicate paths: ${hint}`);
          line(`Unsorted notes: ${hint}`);
          line(`Marks: ${hint}`);
          // Notes that keep their text because the trash is full (section 9). Their paths are locked, as the marks are.
          const behind = Object.keys(state.state.marks).filter((id) => state.state.marks[id]!.includes("trash-full"));
          if (behind.length > 0) line(trashFull(behind.map((id) => `item ${id}`)));
        } else {
          const index = await orFail(async () => buildIndex(state.cache, await key.get()));
          line(`Duplicate paths: ${index.duplicates().length}`);
          line(`Unsorted notes: ${index.notes.filter((note) => note.unsorted).length}`);
          const counted = new Map<Mark, number>();
          for (const note of index.notes) for (const mark of note.marks) counted.set(mark, (counted.get(mark) ?? 0) + 1);
          const marks = MARKS.filter((mark) => counted.has(mark)).map((mark) => `${MARK_TEXT[mark]}: ${counted.get(mark)}`);
          line(`Marks: ${marks.length === 0 ? "none" : marks.join(", ")}`);
          if (index.unreadable > 0) line(`Notes that cannot be opened: ${index.unreadable}`);
          // Notes that keep their text because the trash is full (section 9), each by its path.
          const behind = index.notes.filter((note) => note.marks.includes("trash-full"));
          if (behind.length > 0) line(trashFull(behind.map((note) => `"${safe(note.path)}"`)));
        }
        saySkipped(state.cache.takeSkippedFiles());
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
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .argument("[path]", "The note's path, like ideas/plan.md")
    .argument("[file]", "The file with the note's text, or - for stdin")
    .option("--key-stdin", KEY_STDIN)
    .action(async (vaultArg: string | undefined, pathArg: string | undefined, fileArg: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const usage = "Usage: dropitx vault put [vault] <path> <file>";
      const wanted = vaultOf([vaultArg, pathArg, fileArg], usage);
      const path = wanted === undefined ? vaultArg : pathArg;
      const file = wanted === undefined ? pathArg : fileArg;
      if (path === undefined || file === undefined) return ctx.failUsage("Error: put needs the path and the file.", usage);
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
            // What the cache holds is checked first: the save is planned on versions that passed.
            const checked = await verifyUnlocked(cache, account);
            const index = await buildIndex(cache, account);
            const plan = await planSave(cache, index, account, notePath);
            const prepared = preparePutText(bytes.toString("utf8"), notePath, plan.saveCount);
            if ("mismatch" in prepared) return { kind: "mismatch", path: prepared.mismatch };
            const entry = await stageWrite(cache, account, { id: plan.id, baseRevision: plan.baseRevision, content: prepared.content, ...(plan.replacesKept === undefined ? {} : { replacing: plan.replacesKept }) });
            // This save, and each push-back the check staged: each is sent once, in this command.
            return { kind: "saved", id: plan.id, result: await pushUnlocked(cache, { unlock: () => key.get(), keyAtHand: true }, [entry.id, ...checked.staged.map((back) => back.id)]) };
          }),
        ).catch((error: unknown) => {
          // A path that cannot exist beside a live note is the caller's mistake, not a failure.
          if (error instanceof VaultUsageError) return sayIt(error);
          throw error;
        });
        if (outcome.kind === "mismatch") {
          return ctx.failUsage(`Error: The file's front matter names another path: "${safe(outcome.path)}". Pass that path, or remove the path line from the file.`, usage);
        }
        if (outcome.result.failure !== undefined) ctx.fail(`Error: ${safe(outcome.result.failure)}`);
        reportSave(outcome.result, notePath);
        // A push-back of this very save is said by the line above; the others are said here.
        reportRepaired(outcome.result.repaired.filter((back) => back.id !== outcome.id));
        saySkipped(outcome.result.warnings);
        // The save was sent, but a note of this machine is still behind for a full trash: the command did not do all a save is for, and says which, even when it is another note.
        if (outcome.result.behind !== undefined && outcome.result.behind.length > 0) ctx.fail(`Error: ${trashFull(namedNotes(outcome.result.behind))}`);
      });
    });

  vault
    .command("get")
    .description("Print a note's stored text as it is, to stdout.")
    .usage("[vault] <path>")
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .argument("[path]", "The note's path")
    .option("--key-stdin", KEY_STDIN)
    .action(async (vaultArg: string | undefined, pathArg: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const wanted = vaultOf([vaultArg, pathArg], "Usage: dropitx vault get [vault] <path>");
      const path = wanted === undefined ? vaultArg : pathArg;
      if (path === undefined) return ctx.failUsage("Error: get needs the path.", "Usage: dropitx vault get [vault] <path>");
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const index = await open(target, account);
        const note = noteAt(index, path, target);
        const content = note.content;
        // Said on stderr, so the note's bytes on stdout stay as they are.
        if (note.marks.includes("saved-without-note-id")) io.err(`${p.yellow(`Warning: "${safe(note.path)}" was ${MARK_TEXT["saved-without-note-id"]}.`)}\n`);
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
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .argument("[query]", "The text to find, or \"\" to list every note")
    .option("--tag <tag>", "Only the notes with this tag, or one nested under it (a valid tag: at most 100 characters)")
    .addOption(new Option("--limit <n>", "At most this many notes").argParser(count))
    .option("--key-stdin", KEY_STDIN)
    .action(async (vaultArg: string | undefined, queryArg: string | undefined, flags: KeyFlags & { tag?: string; limit?: number }) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const wanted = vaultOf([vaultArg, queryArg], "Usage: dropitx vault search [vault] <query>");
      const query = wanted === undefined ? vaultArg : queryArg;
      if (query === undefined) return ctx.failUsage("Error: search needs the query (an empty one lists every note).", "Usage: dropitx vault search [vault] <query>");
      // A tag filter is a tag: at most 100 code points. A longer one is refused before it reaches the notes' tags, and it is not echoed.
      if (flags.tag !== undefined) {
        const problem = tagFilterProblem(flags.tag);
        if (problem !== null) return ctx.failUsage(`Error: ${problem}`, "Usage: dropitx vault search [vault] <query>");
      }
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const index = await open(target, account);
        const { results, truncated } = index.search(query, { tag: flags.tag, limit: flags.limit });
        for (const { note, matches } of results) {
          const head = `${safe(note.path)}  ${safe(note.title)}`;
          const mark = note.marked ? `  [marked: ${safe(marksText(note.marks))}]` : "";
          if (matches.length === 0) line(`${head}${mark}`);
          for (const [index, match] of matches.entries()) {
            line(match.line === undefined ? `${head}${index === 0 ? mark : ""}  [${match.field}] ${safe(match.text)}` : `${head}${index === 0 ? mark : ""}  ${match.line}: ${safe(match.text)}`);
          }
        }
        if (truncated) io.err(`${p.dim("(more notes match: pass a higher --limit)")}\n`);
      });
    });

  vault
    .command("backlinks")
    .description("List the notes that link to one: the other note's path, the line number and the line.")
    .usage("[vault] <path>")
    .argument("[vault]", "A vault id or its exact name; left out when the account has one vault")
    .argument("[path]", "The note's path")
    .option("--key-stdin", KEY_STDIN)
    .action(async (vaultArg: string | undefined, pathArg: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const wanted = vaultOf([vaultArg, pathArg], "Usage: dropitx vault backlinks [vault] <path>");
      const path = wanted === undefined ? vaultArg : pathArg;
      if (path === undefined) return ctx.failUsage("Error: backlinks needs the path.", "Usage: dropitx vault backlinks [vault] <path>");
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const index = await open(target, account);
        noteAt(index, path, target);
        const links = index.backlinks(path);
        if (links.length === 0) line(`No notes link to ${safe(path)}.`);
        for (const link of links) line(`${safe(link.from.path)}  ${safe(link.from.title)}  ${link.line}: ${safe(link.text)}`);
      });
    });

  const trashCmd = vault
    .command("trash")
    .description("List the copies in the trash, or remove them for good with `trash remove`. Each copy is kept for 30 days from the day it came. Paths are shown when the passphrase is given with --key-stdin or DROPITX_PASSPHRASE; this command never asks.")
    .argument("[vault]", "A vault id, or its exact name with the passphrase given with --key-stdin or DROPITX_PASSPHRASE (this command never asks); left out when the account has one vault")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, flags: KeyFlags) =>
      withGivenKey(flags, async (key) => {
        const target = await resolveVaultWithoutAsking(wanted, key !== null, key, "trash", "Usage: dropitx vault trash [vault]");
        const entries = await orFail(async () => {
          const cache = new VaultCache(target);
          return withLock(cache.dir, proc, async () => {
            const rows: { id: string; cameAt: string; path: string | null; earlier: boolean }[] = [];
            const account = key === null ? null : await key.get();
            for (const id of cache.trashIds()) {
              for (const copy of cache.trashCopies(id)) {
                // Without the key the path stays unknown; with it, a copy that does not open says so.
                const path = account === null ? null : ((await readStoredItem(copy.item, account))?.path ?? "(cannot be opened)");
                rows.push({ id, cameAt: copy.cameAt, path, earlier: copy.why === "replaced" });
              }
            }
            // Oldest first: what leaves the trash soonest comes first.
            return { rows: rows.sort((left, right) => left.cameAt.localeCompare(right.cameAt)), said: cache.takeSkippedFiles() };
          });
        });
        saySkipped(entries.said);
        for (const entry of entries.rows) {
          // The time is this machine's own; the path is the server's text: it reaches the terminal by the same road as any path.
          const said = entry.path === null ? `${entry.id}  ${safe(entry.cameAt)}` : `${entry.id}  ${safe(entry.cameAt)}  ${safe(entry.path)}`;
          line(entry.earlier ? `${said}  (an earlier text)` : said);
        }
        if (key === null && entries.rows.length > 0) line("Paths are locked: pass the passphrase with --key-stdin, or set DROPITX_PASSPHRASE, to show them.");
      }),
    );

  trashCmd
    .command("remove")
    .description("Remove trash copies for good to free room in the trash. Never asks for the passphrase.")
    .usage("[vault] <id> [--copy <cameAt>]")
    .argument("[vault]", "A vault id, or its exact name with the passphrase given with --key-stdin or DROPITX_PASSPHRASE; left out when the account has one vault")
    .argument("[id]", "The item id, as `dropitx vault trash` lists it")
    .option("--copy <cameAt>", "Remove only the copy with this cameAt timestamp (as `vault trash` lists it)")
    .option("--key-stdin", KEY_STDIN)
    .action(async (vaultArg: string | undefined, idArg: string | undefined, flags: KeyFlags & { copy?: string }) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const usage = "Usage: dropitx vault trash remove [vault] <id> [--copy <cameAt>]";
      const wanted = vaultOf([vaultArg, idArg], usage);
      const id = wanted === undefined ? vaultArg : idArg;
      if (id === undefined) return ctx.failUsage("Error: trash remove needs the item id.", usage);
      if (!isItemId(id)) return ctx.failUsage(`Error: "${safe(id)}" is not an item id.`, usage);
      await withGivenKey(flags, async (key) => {
        const target = await resolveVaultWithoutAsking(wanted, key !== null, key, "trash remove", usage);
        const outcome = await orFail(async () => {
          const cache = new VaultCache(target);
          return withLock(cache.dir, proc, async () => {
            const copies = cache.trashCopies(id);
            if (copies.length === 0) return { kind: "missing" as const, said: cache.takeSkippedFiles() };
            if (flags.copy !== undefined) {
              const matched = copies.filter((copy) => copy.cameAt === flags.copy);
              if (matched.length === 0) return { kind: "copy-missing" as const, said: cache.takeSkippedFiles() };
              for (const copy of matched) {
                const hash = containerSha256(copy.item);
                if (hash !== null) cache.removeTrashCopy(id, hash);
              }
              return { kind: "removed" as const, count: matched.length, said: cache.takeSkippedFiles() };
            }
            const count = copies.length;
            cache.removeTrash(id);
            return { kind: "removed" as const, count, said: cache.takeSkippedFiles() };
          });
        });
        saySkipped(outcome.said);
        if (outcome.kind === "missing") return ctx.fail(`Error: Item ${id} is not in the trash of vault ${target}.`, "Run `dropitx vault trash` to list the copies in the trash.");
        if (outcome.kind === "copy-missing") return ctx.fail(`Error: Item ${id} has no trash copy from "${safe(flags.copy ?? "")}".`, "Run `dropitx vault trash` to list the copies and their timestamps.");
        line(outcome.count === 1 ? `Removed 1 trash copy of item ${id} for good.` : `Removed ${outcome.count} trash copies of item ${id} for good.`);
      });
    });

  vault
    .command("restore")
    .description("Bring a copy back from the trash: a deleted note as a new version of the same item, on the revision of its tombstone; any other copy as a conflict copy, since it never replaces a live text. Of several copies of an item, the copy of the delete, else the last that came.")
    .usage("<vault> <id>")
    // Both are required (the usage line says so), but the parser takes them as optional: a missing one is then this command's usage error, in its own words.
    .argument("[vault]", "A vault id or its exact name")
    .argument("[id]", "The item id, as `dropitx vault trash` lists it")
    .option("--key-stdin", KEY_STDIN)
    .action(async (wanted: string | undefined, id: string | undefined, flags: KeyFlags) => {
      ctx.refuseKeyStdinOnTerminal(flags);
      const usage = "Usage: dropitx vault restore <vault> <id>";
      if (wanted === undefined || id === undefined) return ctx.failUsage("Error: restore needs the vault and the id: `dropitx vault restore <vault> <id>`.");
      if (!isItemId(id)) return ctx.failUsage(`Error: "${safe(id)}" is not an item id.`, usage);
      await withKey(flags, async (key) => {
        const target = await resolveVault(wanted, key);
        const account = await key.get();
        const cache = new VaultCache(target);
        const outcome = await orFail(() =>
          withLock(cache.dir, proc, async () => {
            const done = await restoreTrashed(cache, account, id);
            // restore follows put and push: every live note of the vault still behind for a full trash is named, and the command fails, whatever this run brought back.
            const behind = (await buildIndex(cache, account)).notes.filter((note) => note.marks.includes("trash-full")).map((note) => ({ id: note.id, path: note.path }));
            return { done, behind, said: cache.takeSkippedFiles() };
          }),
        );
        saySkipped(outcome.said);
        // Said when the trash holds more copies of the item than the one this command brought back: the others can be brought back by no command.
        const keptCopies = (outcome: { keptCopies?: { count: number; until: string } }): void => {
          if (outcome.keptCopies === undefined) return;
          line(`The trash keeps ${outcome.keptCopies.count} copies of this item, and the last of them leaves the trash on ${outcome.keptCopies.until}: this command brings back one copy of the item (the copy of the delete, else the last that came), and no command brings an earlier copy back.`);
        };
        if (outcome.done.kind === "back") {
          line(`The note is back: ${safe(outcome.done.path)} (item ${id}, revision ${outcome.done.revision}).`);
          if (outcome.done.copy !== undefined) line(`An edit of this note that was waiting to put it back is saved as a conflict copy: ${safe(outcome.done.copy.path)} (item ${outcome.done.copy.id}).`);
          keptCopies(outcome.done);
        } else if (outcome.done.kind === "same-text") {
          line(`The note is back already, and it has the same text as the trash copy: there is nothing to bring back. The copy stays in the trash for its ${TRASH_DAYS} days.`);
        } else if (outcome.done.kind === "copied") {
          // The item is live with another text: another device brought the deleted note back, or changed the note whose earlier text is in the trash.
          const why = outcome.done.why === "delete" ? "The note is back already (another device brought it back), so the trash copy is saved as a conflict copy" : "The note has another text now (it changed on another device), so the trash copy is saved as a conflict copy";
          if (outcome.done.revision !== null && outcome.done.failure === undefined) {
            line(`${why}: ${safe(outcome.done.path)} (item ${outcome.done.id}, revision ${outcome.done.revision}).`);
            keptCopies(outcome.done);
          } else {
            keptCopies(outcome.done);
            return ctx.fail(`Error: ${outcome.done.why === "delete" ? "The note is back already, so the trash copy became a conflict copy" : `${why.replace(" is saved as", " became")}`}: ${safe(outcome.done.path)}. ${safe(outcome.done.failure ?? "It was not pushed.")}`);
          }
        } else if (outcome.done.kind === "missing") return ctx.fail(`Error: Item ${id} is not in the trash of vault ${target}.`, "Run `dropitx vault trash` to list the notes in the trash.");
        else if (outcome.done.kind === "changed") {
          return ctx.fail(`Error: The note changed on the server after it was deleted${outcome.done.revision === null ? "" : ` (now revision ${outcome.done.revision})`}, so it was not brought back. It stays in the trash.`);
        } else if (outcome.done.kind === "no-revision") return ctx.fail("Error: The server says the note was deleted but gives no revision to bring it back from. It stays in the trash.");
        else return ctx.fail(`Error: ${safe(outcome.done.message)}`);
        // The copy came back, but a note of this machine is still behind for a full trash: the command did not leave every note in step, and says which, as put and push do.
        if (outcome.behind.length > 0) ctx.fail(`Error: ${trashFull(namedNotes(outcome.behind))}`);
      });
    });
}

/** How `put` ended: the file named another path, or the save was staged and pushed (with the id it was written for). */
type PutOutcome = { kind: "mismatch"; path: string } | { kind: "saved"; id: string; result: PushResult };

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}
