/**
 * The lock of a vault folder: one process syncs a vault at a time. The lock is a file
 * made with O_EXCL that holds the owner's pid and the time it started. A lock whose
 * owner is running refuses the next one; one whose owner is gone is taken over, so a
 * run that died never leaves a vault locked for good. The lock is released in a
 * `finally`, after a failure too.
 *
 * This module does not read `process`: the caller says what this process is (its pid,
 * and whether a pid is running), so a test can stand in for a live or a dead owner.
 */
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

/** The owner a lock file names; null when the file cannot be read as one; undefined when the file is gone. */
function readHolder(file: string): { pid: number } | null | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw === "object" && raw !== null && typeof (raw as { pid?: unknown }).pid === "number") return { pid: (raw as { pid: number }).pid };
  } catch {
    // not JSON: the owner is unknown
  }
  return null;
}

/** Makes the lock file and returns its path; throws LockHeldError when a running process owns it. */
function acquire(dir: string, proc: ProcessView): string {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const file = join(dir, "lock");
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(file, "wx", FILE_MODE);
      try {
        writeFileSync(fd, JSON.stringify({ pid: proc.pid, started_at: new Date().toISOString() }));
      } finally {
        closeSync(fd);
      }
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = readHolder(file);
      if (holder === undefined) {
        // Released while we looked: try again for the file itself.
        if (attempt >= ATTEMPTS) throw new LockHeldError(null, file);
        continue;
      }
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
      try {
        unlinkSync(file);
      } catch (gone) {
        if ((gone as NodeJS.ErrnoException).code !== "ENOENT") throw gone;
      }
    }
  }
}

/** Runs `work` as the only process syncing the folder `dir`, and releases the lock when it ends, however it ends. */
export async function withLock<T>(dir: string, proc: ProcessView, work: () => Promise<T>): Promise<T> {
  if (heldHere.has(dir)) throw new LockHeldError(proc.pid, join(dir, "lock"), true);
  const lockFile = acquire(dir, proc);
  heldHere.add(dir);
  try {
    return await work();
  } finally {
    heldHere.delete(dir);
    try {
      unlinkSync(lockFile);
    } catch {
      // already gone
    }
  }
}
