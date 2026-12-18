/**
 * The lock of a vault folder: one process syncs a vault at a time.
 *
 * A process that wants the folder writes a file of its own into it, named `lock.<random>`
 * and holding its pid and the time it started, and then looks at the folder again. It is
 * inside only when that second look shows no other live file. A file is live while the
 * process it names is running. One whose process is gone is ignored, and removed by
 * whoever meets it, so a run that died never leaves a vault locked for good. The lock is
 * released in a `finally`, after a failure too.
 *
 * Nothing is ever moved here, and no file is ever removed but a process's own and those of
 * processes that are dead. The lock used to be one file under one name, and a stale one
 * had to be taken from that name. Between a taker's look and its act another process could
 * put a live lock under that name, which the taker then moved away or removed, and two
 * processes were inside the vault. Any takeover of one shared name has that in it: a look
 * and then an act. Here there is no shared name to take: a process that is inside holds a
 * file that nobody alive removes, and it is inside only because a look made after its own
 * file was there saw nobody else.
 *
 * Two processes that come to a free folder at the same instant both write a file and both
 * see each other. The one whose file is named before the other's gives way at once; the
 * other waits for it to go, and is inside. That wait can last a second: the one that gives
 * way may lose the processor on its way out, and if the other gave up on it, nobody would
 * be inside.
 *
 * A file is made complete before it appears: the text goes to a temp file, and the file is
 * a hard link of it. On a file system without hard links the file is written in place
 * under its own name, so it can be seen half written: such a file counts as live while it
 * is young, and is removed once it is old. A file that is there and cannot be read counts
 * as live at any age: it may be a running process's own, so it is never removed here.
 *
 * This module does not read `process`: the caller says what this process is (its pid,
 * and whether a pid is running), so a test can stand in for a live or a dead owner.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** How every file of the lock is named. */
const PREFIX = "lock.";
const TEMP_SUFFIX = ".tmp";
/** A file that names no readable owner is left alone this long: its process may still be writing it. */
const GRACE_MS = 10_000;
/**
 * How long a process waits for a rival that gives way to it. Such a rival gives way at
 * once, but on a loaded machine it can lose the processor on its way out for long, so the
 * wait lasts until the rival's file has been there this long. A file that is older is a
 * holder's: a process that meets a lock held for longer than this is refused at once.
 */
const YIELD_WAIT_MS = 1_000;
const YIELD_STEP_MS = 1;
/** The most times the folder may be clear at one look and busy at the next before the process is refused. */
const ATTEMPTS = 3;

/** What a process is, to the lock. */
export interface ProcessView {
  pid: number;
  alive(pid: number): boolean;
}

/** Another process holds the lock of a vault. */
export class LockHeldError extends Error {
  constructor(
    /** The pid of the owner, or null when its lock file could not be read. */
    readonly pid: number | null,
    /** Where the lock is: the owner's file, or the folder when the owner is this process. */
    readonly lockFile: string,
    /** True when the owner is this process: a second job started while the first holds the vault. */
    readonly sameProcess = false,
  ) {
    super(
      sameProcess
        ? `This process is already syncing that vault. Lock folder: ${lockFile}`
        : pid === null
          ? `Another process is using that vault (its lock could not be read). Lock file: ${lockFile}`
          : `Another process (pid ${pid}) is using that vault. Lock file: ${lockFile}`,
    );
    this.name = "LockHeldError";
  }
}

/** The folders this process holds a lock on. The file lock cannot tell two jobs of one process apart. */
const heldHere = new Set<string>();

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
/** What a file system answers where it does not give hard links. */
const NO_HARD_LINKS: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** The text of a file; undefined when it cannot be read, which includes its being gone. */
function lockText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The owner a lock file names; null when the file cannot be read as one. */
function holderOf(text: string): { pid: number } | null {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw === "object" && raw !== null && typeof (raw as { pid?: unknown }).pid === "number") return { pid: (raw as { pid: number }).pid };
  } catch {
    // not JSON: the owner is unknown
  }
  return null;
}

/** How old a file is; infinitely old when it is gone. */
function ageOf(file: string): number {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Removes a file that may be gone already. Any other failure is not passed over. */
function removeIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if (codeOf(error) !== "ENOENT") throw error;
  }
}

/**
 * Writes this process's file into the folder and returns its path. The text goes to a
 * temp file and the file is a hard link of it, so it is never seen half written. A file
 * system without hard links gets O_EXCL and the write in place.
 */
function writeContender(dir: string, proc: ProcessView): string {
  const text = JSON.stringify({ pid: proc.pid, started_at: new Date().toISOString() });
  for (;;) {
    const file = join(dir, `${PREFIX}${randomBytes(8).toString("hex")}`);
    const temp = `${file}${TEMP_SUFFIX}`;
    try {
      writeFileSync(temp, text, { mode: FILE_MODE, flag: "wx" });
      try {
        try {
          linkSync(temp, file);
        } catch (error) {
          const code = codeOf(error) ?? "";
          if (code === "EEXIST" || !NO_HARD_LINKS.has(code)) throw error;
          const fd = openSync(file, "wx", FILE_MODE);
          try {
            writeFileSync(fd, text);
          } finally {
            closeSync(fd);
          }
        }
      } finally {
        removeIfThere(temp);
      }
      return file;
    } catch (error) {
      // The random name is taken: practically never. Another one is drawn.
      if (codeOf(error) === "EEXIST") continue;
      throw error;
    }
  }
}

/** A live file of another process in the folder. */
interface Rival {
  /** The file's name: between two rivals, the one named after the other gives way. */
  name: string;
  file: string;
  /** The pid of its owner; null when the file could not be read. */
  pid: number | null;
}

/**
 * The live files of the folder other than `mine`, in name order. A file whose process is
 * gone is not live, and is removed here; so is an old temp file. A file that names this
 * process's own pid and is not `mine` is of a dead process that had the id: this process
 * holds one lock on a folder at most, and `mine` is it. A file that is there and cannot be
 * read is a live rival at any age, and is never removed.
 */
function rivals(dir: string, proc: ProcessView, mine: string): Rival[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw error;
  }
  const found: Rival[] = [];
  for (const name of names.sort()) {
    if (!name.startsWith(PREFIX) || name === basename(mine)) continue;
    const file = join(dir, name);
    if (name.endsWith(TEMP_SUFFIX)) {
      if (ageOf(file) >= GRACE_MS) removeIfThere(file);
      continue;
    }
    const text = lockText(file);
    if (text === undefined) {
      // A file that is there and cannot be read is a live rival, young or old: it may be a running process's own, and no file is removed here but this process's own and those of dead processes. Only a file that is gone is skipped.
      if (Number.isFinite(ageOf(file))) found.push({ name, file, pid: null });
      continue;
    }
    const holder = holderOf(text);
    // A file with no readable owner may be one its process is still writing.
    const live = holder === null ? ageOf(file) < GRACE_MS : holder.pid !== proc.pid && proc.alive(holder.pid);
    if (live) found.push({ name, file, pid: holder?.pid ?? null });
    else removeIfThere(file);
  }
  return found;
}

/**
 * Takes the lock of the folder: the path of this process's file in it, or LockHeldError
 * when a running process holds it. After the file is there the folder is looked at again,
 * and the process is inside only when nobody else live is in it.
 */
async function acquire(dir: string, proc: ProcessView): Promise<string> {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const mine = writeContender(dir, proc);
  try {
    for (let round = 0; ; round++) {
      const seen = rivals(dir, proc, mine);
      if (seen.length === 0) return mine;
      // A rival named before mine has seen my file, or will: such a one gives way at once, so its file
      // is gone in a moment, and I wait for that. A rival named after mine waits for me to go, or holds
      // the folder and never saw me: either way I give way now.
      if (seen.every((rival) => rival.name < basename(mine))) await settled(dir, proc, mine);
      // Released while we looked, or gone to give way: the folder is looked at once more, a few times at most.
      const left = rivals(dir, proc, mine);
      if (left.length > 0 || round >= ATTEMPTS) throw new LockHeldError(left[0]?.pid ?? seen[0].pid, left[0]?.file ?? seen[0].file);
    }
  } catch (error) {
    removeIfThere(mine);
    throw error;
  }
}

/**
 * Waits until no live file but `mine` is in the folder, or until a rival's file has been
 * there for YIELD_WAIT_MS, or that long has passed in all: a rival that gives way is gone
 * before then, so one still there is taken for a holder.
 */
async function settled(dir: string, proc: ProcessView, mine: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    await new Promise<void>((resolve) => setTimeout(resolve, YIELD_STEP_MS));
    const left = rivals(dir, proc, mine);
    if (left.length === 0 || left.some((rival) => ageOf(rival.file) >= YIELD_WAIT_MS) || Date.now() - started >= YIELD_WAIT_MS) return;
  }
}

/** The folders that are not there yet and that the lock makes, innermost first. */
function missingFolders(dir: string): string[] {
  const made: string[] = [];
  for (let folder = dir; !existsSync(folder); folder = dirname(folder)) made.push(folder);
  return made;
}

/** Removes the folders a run made, innermost first, while each holds nothing. */
function removeMade(made: readonly string[]): void {
  // A folder that still holds something ends the removal: each folder above it holds that too.
  for (const folder of made) if (!removeIfEmpty(folder)) break;
}

/**
 * Runs `work` as the only process syncing the folder `dir`, and releases the lock when it
 * ends, however it ends. Only the file this process made is removed. A run that made the
 * folder for the lock alone leaves nothing of it behind.
 */
export async function withLock<T>(dir: string, proc: ProcessView, work: () => Promise<T>): Promise<T> {
  if (heldHere.has(dir)) throw new LockHeldError(proc.pid, dir, true);
  // Said before the first await: two jobs of this process never both write a file into one folder, so a file that names this pid and is not theirs is a dead process's.
  heldHere.add(dir);
  const made = missingFolders(dir);
  let mine: string;
  try {
    mine = await acquire(dir, proc);
  } catch (error) {
    heldHere.delete(dir);
    removeMade(made);
    throw error;
  }
  try {
    return await work();
  } finally {
    heldHere.delete(dir);
    removeIfThere(mine);
    removeMade(made);
  }
}

/** Removes a folder that holds nothing, and says so; one that holds anything, or that is gone, is left as it is. */
function removeIfEmpty(folder: string): boolean {
  try {
    rmdirSync(folder);
    return true;
  } catch {
    // not empty, or already gone
    return false;
  }
}
