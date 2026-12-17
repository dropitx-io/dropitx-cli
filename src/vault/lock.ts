/**
 * The lock of a vault folder: one process syncs a vault at a time. The lock is a file
 * made with O_EXCL that holds the owner's pid and the time it started. A lock whose
 * owner is running refuses the next one; one whose owner is gone is taken over, so a
 * run that died never leaves a vault locked for good. The lock is released in a
 * `finally`, after a failure too.
 *
 * A stale lock is taken by moving its file away under a name of its own (a rename is
 * atomic, so of two processes that judge the same lock stale only one moves it), and
 * removing it there. The file a process moves may not be the one it judged stale:
 * between its look and its move, another process may have taken the stale lock and made
 * its own. So only the file with the text that was judged stale is removed; any other is
 * put back at once. And a process releases only the lock it made itself.
 *
 * This module does not read `process`: the caller says what this process is (its pid,
 * and whether a pid is running), so a test can stand in for a live or a dead owner.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** A lock file with no readable owner is left alone this long: its owner may be writing it. */
const GRACE_MS = 10_000;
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
    /** Where the lock file is. */
    readonly lockFile: string,
    /** True when the owner is this process: a second job started while the first holds the vault. */
    readonly sameProcess = false,
  ) {
    super(
      sameProcess
        ? `This process is already syncing that vault. Lock file: ${lockFile}`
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

/** The text of a lock file; undefined when it cannot be read, which includes its being gone. */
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

/**
 * Takes a stale lock. Its file is moved away under a name of its own, which only one
 * process can do, and is then removed. True when the stale file was taken; false when
 * another process got there first (the file is gone, or the one moved is not the text that
 * was judged stale: a lock another process made since, which is put back at once).
 */
function takeStale(file: string, judged: string): boolean {
  const moved = `${file}.stale-${randomBytes(8).toString("hex")}`;
  try {
    renameSync(file, moved);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
  if (lockText(moved) === judged) {
    removeIfThere(moved);
    return true;
  }
  putBack(moved, file);
  return false;
}

/** What a hard link answers where the file system does not give them. */
const NO_HARD_LINKS: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Puts back a lock file that was moved by mistake: under its own name again, unless
 * another process made a lock in the meantime. Then that one stands and the moved file
 * is dropped: its owner still runs, and releases only a lock that is its own. The name
 * is taken as a whole or not at all: a hard link fails when it is taken, where a rename
 * would replace what is there without a word. A file system without hard links gets a
 * look and a rename, the most it allows.
 */
function putBack(moved: string, file: string): void {
  try {
    linkSync(moved, file);
  } catch (error) {
    const code = codeOf(error) ?? "";
    if (code !== "EEXIST" && !NO_HARD_LINKS.has(code)) throw error;
    if (code === "EEXIST" || existsSync(file)) {
      removeIfThere(moved);
      return;
    }
    renameSync(moved, file);
  }
  removeIfThere(moved);
}

/** Removes a file that may be gone already. Any other failure is not passed over. */
function removeIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if (codeOf(error) !== "ENOENT") throw error;
  }
}

/** Makes the lock file and returns it with the text written in it; throws LockHeldError when a running process owns it. */
function acquire(dir: string, proc: ProcessView): { file: string; text: string } {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const file = join(dir, "lock");
  for (let attempt = 0; ; attempt++) {
    const text = JSON.stringify({ pid: proc.pid, started_at: new Date().toISOString() });
    try {
      const fd = openSync(file, "wx", FILE_MODE);
      try {
        writeFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
      return { file, text };
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
      const seen = lockText(file);
      if (seen === undefined) {
        // Released while we looked: try again for the file itself.
        if (attempt >= ATTEMPTS) throw new LockHeldError(null, file);
        continue;
      }
      const holder = holderOf(seen);
      let inUse: boolean;
      if (holder === null) {
        // A lock with no readable owner may be one its process is still writing.
        try {
          inUse = Date.now() - statSync(file).mtimeMs < GRACE_MS;
        } catch {
          continue;
        }
      } else {
        // This process's own pid on a lock is a dead process that had the id: we hold none here.
        inUse = holder.pid !== proc.pid && proc.alive(holder.pid);
      }
      if (inUse || attempt >= ATTEMPTS) throw new LockHeldError(holder?.pid ?? null, file);
      // Stale. It is moved away, never unlinked in place: unlinking could remove a lock another process just made.
      // Its answer is not read: the next attempt meets either no file or another process's lock, and judges that.
      takeStale(file, seen);
    }
  }
}

/** Runs `work` as the only process syncing the folder `dir`, and releases the lock when it ends, however it ends. A run that made the folder for the lock alone leaves nothing of it behind. */
export async function withLock<T>(dir: string, proc: ProcessView, work: () => Promise<T>): Promise<T> {
  if (heldHere.has(dir)) throw new LockHeldError(proc.pid, join(dir, "lock"), true);
  // The folders that are not there yet and that the lock makes (the vault's, and any that hold it), innermost first.
  const made: string[] = [];
  for (let folder = dir; !existsSync(folder); folder = dirname(folder)) made.push(folder);
  const lock = acquire(dir, proc);
  heldHere.add(dir);
  try {
    return await work();
  } finally {
    heldHere.delete(dir);
    // Only the lock this process made is released: one taken from it and put back, or made by another process meanwhile, stays.
    try {
      if (lockText(lock.file) === lock.text) unlinkSync(lock.file);
    } catch {
      // Gone already, or it cannot be removed: the next run finds a dead owner there and takes the lock over.
    }
    for (const folder of made) {
      // A folder that still holds something ends the removal: each folder above it holds that too.
      if (!removeIfEmpty(folder)) break;
    }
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
