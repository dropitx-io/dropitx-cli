/**
 * The lock of a vault folder (src/vault/lock.ts): one process syncs a vault at a time.
 * A lock made with O_EXCL holds the owner's pid and the start time; a live owner refuses
 * the next one, a dead one is taken over, and the lock is released after a failure too.
 */
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LockHeldError, type ProcessView, withLock } from "../../src/vault/lock.js";
import { useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();
const LIVE = 4242;
const DEAD = 777;
/** This process is 1000; of the others only 4242 is running. */
const proc: ProcessView = { pid: 1000, alive: (pid) => pid === LIVE };
const dir = () => join(env.home(), "vault");
const lockFile = () => join(dir(), "lock");
const old = new Date("2026-12-17T10:00:00Z");

describe("withLock", () => {
  it("holds the lock file while the work runs, with the pid and the start time, and releases it after", async () => {
    let seen: unknown;
    const result = await withLock(dir(), proc, async () => {
      seen = JSON.parse(readFileSync(lockFile(), "utf8"));
      return "done";
    });
    expect(result).toBe("done");
    expect(Object.keys(seen as object)).toEqual(["pid", "started_at"]);
    expect(seen).toMatchObject({ pid: 1000 });
    expect(Number.isNaN(Date.parse((seen as { started_at: string }).started_at))).toBe(false);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("releases the lock when the work fails, and the failure is the caller's", async () => {
    await expect(
      withLock(dir(), proc, async () => {
        throw new Error("the work failed");
      }),
    ).rejects.toThrow("the work failed");
    expect(existsSync(lockFile())).toBe(false);
  });

  it("a lock held by a live process refuses the work, and says which pid holds it and where the lock file is", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(lockFile(), JSON.stringify({ pid: LIVE, started_at: old.toISOString() }));
    let ran = false;
    const error = await withLock(dir(), proc, async () => {
      ran = true;
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).pid).toBe(LIVE);
    expect((error as LockHeldError).message).toContain(`pid ${LIVE}`);
    expect((error as LockHeldError).message).toContain(lockFile());
    expect(ran).toBe(false);
    // And the other process's lock is still there for it to release.
    expect(readFileSync(lockFile(), "utf8")).toContain(String(LIVE));
  });

  it("a lock of a dead process is taken over, and released after", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(lockFile(), JSON.stringify({ pid: DEAD, started_at: old.toISOString() }));
    const result = await withLock(dir(), proc, async () => {
      expect(JSON.parse(readFileSync(lockFile(), "utf8"))).toMatchObject({ pid: 1000 });
      return 1;
    });
    expect(result).toBe(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("a lock that names this process's own id is taken over: a dead process can have had the id", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(lockFile(), JSON.stringify({ pid: 1000, started_at: old.toISOString() }));
    await expect(withLock(dir(), proc, async () => "took over")).resolves.toBe("took over");
  });

  it("a lock file that cannot be read is left alone while it is new, and taken over once it is old", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(lockFile(), "");
    const fresh = await withLock(dir(), proc, async () => "ran").catch((e: unknown) => e);
    expect(fresh).toBeInstanceOf(LockHeldError);
    expect((fresh as LockHeldError).pid).toBeNull();
    expect((fresh as LockHeldError).message).not.toContain("pid");

    utimesSync(lockFile(), old, old);
    await expect(withLock(dir(), proc, async () => "ran")).resolves.toBe("ran");
  });

  it("a lock file that is not JSON is treated the same way", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(lockFile(), "{pid:");
    await expect(withLock(dir(), proc, async () => "ran")).rejects.toBeInstanceOf(LockHeldError);
    utimesSync(lockFile(), old, old);
    await expect(withLock(dir(), proc, async () => "ran")).resolves.toBe("ran");
  });

  it("two jobs of this process on one vault: the second is refused while the first holds the lock", async () => {
    let release: () => void = () => {};
    const first = withLock(dir(), proc, () => new Promise<void>((resolve) => (release = resolve)));
    while (!existsSync(lockFile())) await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await withLock(dir(), proc, async () => "second ran").catch((e: unknown) => e);
    expect(second).toBeInstanceOf(LockHeldError);
    release();
    await first;
    await expect(withLock(dir(), proc, async () => "second ran")).resolves.toBe("second ran");
  });

  it("the lock file is 0600, in a folder that is 0700", async () => {
    await withLock(dir(), proc, async () => {
      expect(statSync(lockFile()).mode & 0o777).toBe(0o600);
      expect(statSync(dir()).mode & 0o777).toBe(0o700);
    });
  });
});
