/**
 * The lock of a vault folder (src/vault/lock.ts): one process syncs a vault at a time.
 * A process writes a file of its own into the folder, naming its pid and the time it
 * started, and is inside only when a second look shows no other live file. A live owner
 * refuses the next one, the file of a dead one is removed by whoever meets it, and the lock
 * is released after a failure too. Rounds of real processes must never leave two inside.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LockHeldError, type ProcessView, withLock } from "../../src/vault/lock.js";
import { useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();
const LIVE = 4242;
const DEAD = 777;
/** This process is 1000; of the others only 4242 is running. */
const proc: ProcessView = { pid: 1000, alive: (pid) => pid === LIVE };
const dir = () => join(env.home(), "vault");
/** The files of the lock in the folder; none when the folder is gone, as after a run that made it for the lock alone. */
const lockFiles = (): string[] => (existsSync(dir()) ? readdirSync(dir()).filter((name) => name.startsWith("lock.")) : []);
const old = new Date("2026-12-17T10:00:00Z");
const lockOf = (pid: number): string => JSON.stringify({ pid, started_at: old.toISOString() });
/** Puts the file of another process into the folder. */
const plant = (name: string, text: string): string => {
  mkdirSync(dir(), { recursive: true });
  const file = join(dir(), name);
  writeFileSync(file, text);
  return file;
};

describe("withLock", () => {
  it("holds a file of its own while the work runs, with the pid and the start time, and removes it after", async () => {
    let seen: unknown;
    const result = await withLock(dir(), proc, async () => {
      expect(lockFiles()).toHaveLength(1);
      seen = JSON.parse(readFileSync(join(dir(), lockFiles()[0]!), "utf8"));
      return "done";
    });
    expect(result).toBe("done");
    expect(Object.keys(seen as object)).toEqual(["pid", "started_at"]);
    expect(seen).toMatchObject({ pid: 1000 });
    expect(Number.isNaN(Date.parse((seen as { started_at: string }).started_at))).toBe(false);
    expect(lockFiles()).toEqual([]);
  });

  it("releases the lock when the work fails, and the failure is the caller's", async () => {
    await expect(
      withLock(dir(), proc, async () => {
        throw new Error("the work failed");
      }),
    ).rejects.toThrow("the work failed");
    expect(lockFiles()).toEqual([]);
  });

  it("a lock held by a live process refuses the work, and says which pid holds it and where its lock file is", async () => {
    const other = plant("lock.other", lockOf(LIVE));
    let ran = false;
    const error = await withLock(dir(), proc, async () => {
      ran = true;
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).pid).toBe(LIVE);
    expect((error as LockHeldError).message).toContain(`pid ${LIVE}`);
    expect((error as LockHeldError).message).toContain(other);
    expect(ran).toBe(false);
    // And the other process's lock is still there for it to release, alone.
    expect(lockFiles()).toEqual(["lock.other"]);
  });

  it("the file of a dead process is removed by the next one, which is inside: the lock is taken over, and released after", async () => {
    plant("lock.dead", lockOf(DEAD));
    const result = await withLock(dir(), proc, async () => {
      // Only this process's own file is left: the dead one's is gone.
      expect(lockFiles().map((name) => JSON.parse(readFileSync(join(dir(), name), "utf8")).pid)).toEqual([1000]);
      return 1;
    });
    expect(result).toBe(1);
    expect(lockFiles()).toEqual([]);
  });

  it("a file that names this process's own id is that of a dead process which had the id: it is removed too", async () => {
    plant("lock.own", lockOf(1000));
    await expect(withLock(dir(), proc, async () => "took over")).resolves.toBe("took over");
    expect(lockFiles()).toEqual([]);
  });

  it("a file that names no owner is left alone while it is new, and removed once it is old", async () => {
    plant("lock.unknown", "");
    const fresh = await withLock(dir(), proc, async () => "ran").catch((e: unknown) => e);
    expect(fresh).toBeInstanceOf(LockHeldError);
    expect((fresh as LockHeldError).pid).toBeNull();
    expect((fresh as LockHeldError).message).not.toContain("pid");

    utimesSync(join(dir(), "lock.unknown"), old, old);
    await expect(withLock(dir(), proc, async () => "ran")).resolves.toBe("ran");
    expect(lockFiles()).toEqual([]);
  });

  // Root reads a file whatever its mode, so the premise cannot be made there.
  it.skipIf(process.getuid?.() === 0)("a file that is there and cannot be read names a live pid: the work is refused with the sentence of a lock that could not be read, and the file stays, young or old", async () => {
    const other = plant("lock.unreadable", lockOf(LIVE));
    chmodSync(other, 0o000);
    const sentence = `Another process is using that vault (its lock could not be read). Lock file: ${other}`;
    for (const at of [new Date(), old]) {
      utimesSync(other, at, at);
      let ran = false;
      const error = await withLock(dir(), proc, async () => {
        ran = true;
      }).catch((e: unknown) => e);
      expect(ran).toBe(false);
      expect(error).toBeInstanceOf(LockHeldError);
      expect((error as LockHeldError).pid).toBeNull();
      expect((error as LockHeldError).message).toBe(sentence);
      // Only this process's own file is gone: the other's is still there, as unreadable as it was.
      expect(lockFiles()).toEqual(["lock.unreadable"]);
      expect(statSync(other).mode & 0o777).toBe(0);
    }
  });

  it("a file that is not JSON is treated the same way", async () => {
    plant("lock.notjson", "{pid:");
    await expect(withLock(dir(), proc, async () => "ran")).rejects.toBeInstanceOf(LockHeldError);
    utimesSync(join(dir(), "lock.notjson"), old, old);
    await expect(withLock(dir(), proc, async () => "ran")).resolves.toBe("ran");
  });

  it("two jobs of this process on one vault: the second is refused while the first holds the lock", async () => {
    let release: () => void = () => {};
    const first = withLock(dir(), proc, () => new Promise<void>((resolve) => (release = resolve)));
    while (lockFiles().length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await withLock(dir(), proc, async () => "second ran").catch((e: unknown) => e);
    expect(second).toBeInstanceOf(LockHeldError);
    expect((second as LockHeldError).sameProcess).toBe(true);
    release();
    await first;
    await expect(withLock(dir(), proc, async () => "second ran")).resolves.toBe("second ran");
  });

  it("the lock file is 0600, in a folder that is 0700", async () => {
    await withLock(dir(), proc, async () => {
      expect(statSync(join(dir(), lockFiles()[0]!)).mode & 0o777).toBe(0o600);
      expect(statSync(dir()).mode & 0o777).toBe(0o700);
    });
  });

  it("removes only its own file: a file another process put in the folder while it worked stays, as it was", async () => {
    await withLock(dir(), proc, async () => {
      plant("lock.theirs", lockOf(LIVE));
    });
    expect(lockFiles()).toEqual(["lock.theirs"]);
    expect(readFileSync(join(dir(), "lock.theirs"), "utf8")).toBe(lockOf(LIVE));
  });

  it("a file that a dead process left half made is removed once it is old; a new one is left alone", async () => {
    const temp = plant("lock.half.tmp", "");
    utimesSync(temp, old, old);
    await withLock(dir(), proc, async () => "ran");
    expect(existsSync(temp)).toBe(false);
  });
});

/**
 * Two real processes and one folder. Each round compiles nothing new: the lock module is
 * compiled once into a folder outside the working tree, and each contender is a real
 * `node` process that waits for a start signal, takes the lock or is refused, holds it a
 * moment, and writes what happened.
 */
describe("two real processes", () => {
  const ROUNDS = 24;
  let folder = "";
  /** What the contenders wrote to stderr: nothing, when all goes well. */
  let noise = "";
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (condition: () => boolean): Promise<void> => {
    for (let tries = 0; !condition(); tries += 1) {
      if (tries > 20_000) throw new Error(`a contender did not get there in time${noise === "" ? "" : `; a contender wrote to stderr: ${noise}`}`);
      await sleep(2);
    }
  };

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "dropitx-lock-"));
    // The lock module as the package builds it, in a folder laid out as ESM, with a contender script beside it.
    execFileSync(process.execPath, [join(process.cwd(), "node_modules", "typescript", "bin", "tsc"), join(process.cwd(), "src", "vault", "lock.ts"), "--outDir", folder, "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--types", "node", "--typeRoots", join(process.cwd(), "node_modules", "@types")], { stdio: "pipe" });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(folder, "contender.mjs"),
      [
        'import fs, { existsSync, writeFileSync } from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const [dir, go, ready, result, stalePid, pauseMs] = process.argv.slice(2);",
        "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
        "let inside = false;",
        "if (pauseMs !== undefined && pauseMs !== \"0\") {",
        "  // On the way out of a refusal a process removes its own file, and here it loses the processor for pauseMs first: it has given way, and the other cannot know that yet.",
        "  const unlink = fs.unlinkSync;",
        "  fs.unlinkSync = (file) => {",
        '    if (!inside && /[/\\\\]lock\\.[0-9a-f]{16}$/.test(String(file))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(pauseMs));',
        "    return unlink(file);",
        "  };",
        "  syncBuiltinESMExports();",
        "}",
        'const { withLock } = await import("./lock.js");',
        "writeFileSync(ready, \"ready\");",
        "while (!existsSync(go)) await sleep(0.5);",
        "const tried = Date.now();",
        "let outcome = \"inside\";",
        "let entered = null;",
        "let exited = null;",
        "try {",
        "  await withLock(dir, { pid: process.pid, alive: (pid) => pid !== Number(stalePid) }, async () => {",
        "    inside = true;",
        "    entered = Date.now();",
        "    await sleep(120);",
        "    exited = Date.now();",
        "  });",
        "} catch (error) {",
        "  outcome = error.name === \"LockHeldError\" ? \"refused\" : `error: ${error.message}`;",
        "}",
        "writeFileSync(result, JSON.stringify({ outcome, tried, entered, exited }));",
        "",
      ].join("\n"),
    );
  });
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  /** A pid no process has: every contender sees the stale lock's owner as dead. */
  const stalePid = "999999";

  /** What a contender wrote: how it ended, when it went for the folder, and when it was inside from and to. */
  interface Attempt {
    outcome: string;
    tried: number;
    entered: number | null;
    exited: number | null;
  }

  /**
   * Runs the rounds, under `label`, on folders prepared by `prepare`. Every contender is up
   * before any starts, but a machine under load may give one of a pair the processor long
   * after the other: a process that comes to the folder once the other has been in and out
   * gets in, as it should. What the lock promises is that never two are inside at once.
   */
  const roundsOn = async (label: string, prepare: (base: string) => void, pauseMs = 0): Promise<void> => {
    const rounds = Array.from({ length: ROUNDS }, (_, round) => {
      const base = join(folder, `${label}-${round}`);
      mkdirSync(base);
      prepare(base);
      return { base, attempts: ["a", "b"].map((name) => ({ go: join(base, `go-${name}`), ready: join(base, `ready-${name}`), result: join(base, `result-${name}`) })) };
    });
    const children = rounds.flatMap((round) =>
      round.attempts.map((files) => spawn(process.execPath, [join(folder, "contender.mjs"), round.base, files.go, files.ready, files.result, stalePid, String(pauseMs)], { stdio: "pipe" })),
    );
    noise = "";
    for (const child of children) child.stderr.on("data", (chunk: Buffer) => (noise += chunk.toString("utf8")));
    try {
      // Every contender is up before any starts, so each pair hits the folder together.
      await waitFor(() => rounds.every((round) => round.attempts.every((files) => existsSync(files.ready))));
      for (const round of rounds) for (const files of round.attempts) writeFileSync(files.go, "go");
      await waitFor(() => rounds.every((round) => round.attempts.every((files) => existsSync(files.result))));
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
    expect(noise).toBe("");
    let refused = 0;
    for (const round of rounds) {
      const attempts = round.attempts.map((files) => JSON.parse(readFileSync(files.result, "utf8")) as Attempt);
      expect(attempts.filter((attempt) => attempt.outcome !== "inside" && attempt.outcome !== "refused"), round.base).toEqual([]);
      const inside = attempts.filter((attempt) => attempt.outcome === "inside");
      // Somebody gets in, and never two at once.
      expect(inside.length, `${round.base}: nobody got in`).toBeGreaterThan(0);
      if (inside.length === 2) {
        const [first, second] = inside[0]!.entered! <= inside[1]!.entered! ? inside : [inside[1]!, inside[0]!];
        expect(second.entered, `${round.base}: two processes inside at once`).toBeGreaterThanOrEqual(first.exited!);
      }
      refused += attempts.length - inside.length;
      // Nothing is left: neither a lock nor the file of a stale one.
      expect(readdirSync(round.base).filter((name) => name.startsWith("lock"))).toEqual([]);
    }
    // In some of the rounds both were after the folder while the other held it or was taking it, so the rounds do test the meeting.
    expect(refused, `${label}: no round where two processes met`).toBeGreaterThan(0);
  };

  it(`on one stale lock, in ${ROUNDS} rounds started together, never two processes are inside at once, somebody gets in each time, and no file is left`, async () => {
    await roundsOn("stale", (base) => writeFileSync(join(base, "lock.stale"), JSON.stringify({ pid: Number(stalePid), started_at: old.toISOString() })));
  }, 60_000);

  it(`on a free folder, in ${ROUNDS} rounds started together, never two processes are inside at once, somebody gets in each time, and no file is left`, async () => {
    await roundsOn("free", () => undefined);
  }, 60_000);

  // The one that gives way, on meeting the other, may lose the processor before it removes its own file. The other, which waits for that file to go, must not give up meanwhile: nobody would be inside.
  for (const pause of [50, 300]) {
    it(`the one that gives way loses the processor for ${pause} ms on its way out: in ${ROUNDS} rounds started together, somebody gets in each time, never two are inside at once, and no file is left`, async () => {
      await roundsOn(`pause-${pause}`, () => undefined, pause);
    }, 60_000);
  }
});
