/**
 * The lock of a vault folder (src/vault/lock.ts): one process syncs a vault at a time.
 * A lock made with O_EXCL holds the owner's pid and the start time; a live owner refuses
 * the next one, a dead one is taken over, and the lock is released after a failure too.
 * Two real processes must never both be inside on one stale lock.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

  it("releases only the lock this process made: a lock file another process put in its place stays", async () => {
    await withLock(
      dir(),
      proc,
      async () => {
        // Another process took the lock from this one while it worked (a takeover that should not have happened): its file is not ours to remove.
        writeFileSync(lockFile(), JSON.stringify({ pid: LIVE, started_at: old.toISOString() }));
      },
    );
    expect(existsSync(lockFile()), "the other process's lock file was removed").toBe(true);
    expect(JSON.parse(readFileSync(lockFile(), "utf8"))).toEqual({ pid: LIVE, started_at: old.toISOString() });
  });
});

/**
 * Two real processes and one stale lock. Each round compiles nothing new: the lock module
 * is compiled once into a folder outside the working tree, and each contender is a real
 * `node` process that waits for a start signal, takes the lock or is refused, holds it a
 * moment, and writes what happened.
 */
describe("two real processes and one stale lock", () => {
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
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { withLock } from "./lock.js";',
        "const [dir, go, ready, result, stalePid] = process.argv.slice(2);",
        "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
        "writeFileSync(ready, \"ready\");",
        "while (!existsSync(go)) await sleep(0.5);",
        "let outcome = \"inside\";",
        "try {",
        "  await withLock(dir, { pid: process.pid, alive: (pid) => pid !== Number(stalePid) }, async () => { await sleep(120); });",
        "} catch (error) {",
        "  outcome = error.name === \"LockHeldError\" ? \"refused\" : `error: ${error.message}`;",
        "}",
        "writeFileSync(result, outcome);",
        "",
      ].join("\n"),
    );
  });
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it(`in ${ROUNDS} rounds started together, exactly one process ends inside each time, and no stale file is left`, async () => {
    /** A pid no process has: every contender sees the lock's owner as dead. */
    const stalePid = "999999";
    const rounds = Array.from({ length: ROUNDS }, (_, round) => {
      const base = join(folder, `round-${round}`);
      mkdirSync(base);
      writeFileSync(join(base, "lock"), JSON.stringify({ pid: Number(stalePid), started_at: old.toISOString() }));
      return { base, outcomes: ["a", "b"].map((name) => ({ go: join(base, `go-${name}`), ready: join(base, `ready-${name}`), result: join(base, `result-${name}`) })) };
    });
    const children = rounds.flatMap((round) =>
      round.outcomes.map((files) => spawn(process.execPath, [join(folder, "contender.mjs"), round.base, files.go, files.ready, files.result, stalePid], { stdio: "pipe" })),
    );
    noise = "";
    for (const child of children) child.stderr.on("data", (chunk: Buffer) => (noise += chunk.toString("utf8")));
    try {
      // Every contender is up before any starts, so each pair hits the stale lock together.
      await waitFor(() => rounds.every((round) => round.outcomes.every((files) => existsSync(files.ready))));
      for (const round of rounds) for (const files of round.outcomes) writeFileSync(files.go, "go");
      await waitFor(() => rounds.every((round) => round.outcomes.every((files) => existsSync(files.result))));
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
    expect(noise).toBe("");
    for (const round of rounds) {
      const outcomes = round.outcomes.map((files) => readFileSync(files.result, "utf8"));
      expect(outcomes.filter((outcome) => outcome === "inside"), round.base).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === "refused"), round.base).toHaveLength(1);
      // Nothing is left: no lock, and no file of a stale lock that was taken.
      expect(readdirSync(round.base).filter((name) => name.startsWith("lock"))).toEqual([]);
    }
  }, 60_000);
});
