/**
 * The one moment of taking over a stale lock that can go wrong. A process moves the lock
 * file away and finds that it is not the stale lock it judged, but a lock another process
 * made since: it must put that file back, and a third process may make a lock in exactly
 * that moment. No run of real processes can be made to hit a window that small, so here
 * the other processes act through hooks on the file-system calls, just before each is
 * made. Everything else is the real lock module on a real folder.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, beforeEach, expect, it, vi } from "vitest";
import { LockHeldError, type ProcessView, withLock } from "../../src/vault/lock.js";
import { useIsolatedHome } from "../helpers.js";

/** What another process does just before a file-system call of the lock, and the error a hard link answers when it is to fail. */
const others = vi.hoisted(() => ({
  beforeRename: null as null | ((from: string, to: string) => void),
  beforeLink: null as null | ((from: string, to: string) => void),
  linkError: null as string | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      others.beforeRename?.(from, to);
      actual.renameSync(from, to);
    },
    linkSync: (from: string, to: string): void => {
      others.beforeLink?.(from, to);
      if (others.linkError !== null) throw Object.assign(new Error(`link: ${others.linkError}`), { code: others.linkError });
      actual.linkSync(from, to);
    },
  };
});

const env = useIsolatedHome();

/** The owner of the stale lock: dead. */
const DEAD = 4242;
/** Another process, alive: it took the stale lock, or it makes a lock in the window. */
const LIVE = 8181;
/** This process. Only LIVE is running, to it. */
const me: ProcessView = { pid: 7000, alive: (pid) => pid === LIVE };

const lockOf = (pid: number, second: number): string => JSON.stringify({ pid, started_at: `2026-12-18T00:00:${String(second).padStart(2, "0")}.000Z` });

describe("putting a lock back", () => {
  beforeEach(() => {
    others.beforeRename = null;
    others.beforeLink = null;
    others.linkError = null;
  });
  const folder = (): string => join(env.home(), "vault");
  const lockFile = (): string => join(folder(), "lock");
  /** Everything in the folder whose name starts with `lock`: the lock, and any file a takeover moved a lock to. */
  const lockFiles = (): string[] => readdirSync(folder()).filter((name) => name.startsWith("lock"));

  /** A stale lock is there; just before this process moves it away, it has become another process's live lock. */
  const replacedUnderneath = (): void => {
    mkdirSync(folder(), { recursive: true });
    writeFileSync(lockFile(), lockOf(DEAD, 0));
    others.beforeRename = (from, to) => {
      if (from === lockFile()) writeFileSync(lockFile(), lockOf(LIVE, 1));
      void to;
    };
  };

  it("puts the other process's lock back under its own name, and leaves no file of the takeover", async () => {
    replacedUnderneath();
    let ran = false;
    const error = await withLock(folder(), me, async () => {
      ran = true;
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).pid).toBe(LIVE);
    expect(ran).toBe(false);
    expect(readFileSync(lockFile(), "utf8")).toBe(lockOf(LIVE, 1));
    expect(lockFiles()).toEqual(["lock"]);
  });

  it("never replaces a lock a third process made in the meantime: that one stands, and the file of the takeover is gone", async () => {
    replacedUnderneath();
    others.beforeLink = (from, to) => {
      if (to === lockFile()) writeFileSync(lockFile(), lockOf(LIVE, 2));
      void from;
    };
    let ran = false;
    const error = await withLock(folder(), me, async () => {
      ran = true;
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).pid).toBe(LIVE);
    expect(ran).toBe(false);
    expect(readFileSync(lockFile(), "utf8")).toBe(lockOf(LIVE, 2));
    expect(lockFiles()).toEqual(["lock"]);
  });

  it("on a file system without hard links, it falls back to a rename and still leaves no file of the takeover", async () => {
    replacedUnderneath();
    others.linkError = "EPERM";
    const error = await withLock(folder(), me, async () => "ran").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).pid).toBe(LIVE);
    expect(readFileSync(lockFile(), "utf8")).toBe(lockOf(LIVE, 1));
    expect(lockFiles()).toEqual(["lock"]);
  });
});
