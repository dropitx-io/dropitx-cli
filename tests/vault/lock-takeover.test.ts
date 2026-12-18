/**
 * Every moment at which meeting other processes on a locked folder can go wrong. The
 * process under test (B) is paused after each of its own file-system calls in turn, and
 * after each pair of them: no run of real processes can be made to pause at a chosen call,
 * so the calls are wrapped. In the pause the other processes run for real, on the same
 * folder and through the same module, each from its own copy of it, as each would be its
 * own process: A is a second taker of the same stale lock, C a newcomer. Whatever happens
 * in a pause, never two processes are inside the vault at once, and a process that is
 * refused is told who holds it.
 */
import { mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LockHeldError, type ProcessView, withLock } from "../../src/vault/lock.js";
import { useIsolatedHome } from "../helpers.js";

const hooks = vi.hoisted(() => ({
  /** The calls of the lock module that touch the file system. */
  calls: ["closeSync", "existsSync", "linkSync", "mkdirSync", "openSync", "readdirSync", "readFileSync", "rmdirSync", "statSync", "unlinkSync", "writeFileSync"] as const,
  /** Set to a list while the calls of the process under test are collected. */
  recording: null as unknown[] | null,
  /** True while an event runs: the calls of the others are not the taker's. */
  busy: false,
  /** The calls of the process under test since it started. */
  seen: 0,
  /** The pauses to come, each after the call at `at`: its event runs there, once. */
  pauses: [] as { at: number; event: () => void }[],
  /** The error a hard link answers, to stand for a file system without them; null for none. */
  linkError: null as string | null,
  /** The order of names the lock files get in a run. */
  order: "B named after the others" as Order,
}));

/** Which order of names a run forces: of two processes that see each other, the one whose file is named before the other's gives way. */
type Order = "B named after the others" | "B named before the others";

/** The first byte of the random name of a lock file, by which process writes it, under each forced order. */
const FIRST_BYTE: Record<Order, Record<"B" | "A" | "C", number>> = {
  "B named after the others": { B: 0xf0, A: 0x40, C: 0x80 },
  "B named before the others": { B: 0x10, A: 0x40, C: 0x80 },
};

const { callsOf } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return { callsOf: new AsyncLocalStorage<"B" | "A" | "C">() };
});

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number): Buffer => {
      const bytes = Buffer.from(actual.randomBytes(size));
      const who = callsOf.getStore();
      if (who !== undefined) bytes[0] = FIRST_BYTE[hooks.order][who];
      return bytes;
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrapped: Record<string, unknown> = { ...actual };
  for (const name of hooks.calls) {
    wrapped[name] = (...args: unknown[]): unknown => {
      if (name === "linkSync" && hooks.linkError !== null) throw Object.assign(new Error(`link: ${hooks.linkError}`), { code: hooks.linkError });
      const result = (actual[name] as (...values: unknown[]) => unknown)(...args);
      // Only the calls of B count, and not those an event makes in its own right.
      if (callsOf.getStore() !== "B" || hooks.busy) return result;
      if (hooks.recording !== null) hooks.recording.push(name);
      const next = hooks.pauses[0];
      if (next !== undefined && hooks.seen === next.at) {
        hooks.pauses.shift();
        hooks.busy = true;
        try {
          next.event();
        } finally {
          hooks.busy = false;
        }
      }
      hooks.seen += 1;
      return result;
    };
  }
  return wrapped;
});

const env = useIsolatedHome();
/** The owner of the stale lock: dead. */
const DEAD = 4242;
/** Every process sees every pid as running but that one. */
const alive = (pid: number): boolean => pid !== DEAD;
/** The process under test; a second taker of the same stale lock; a newcomer. */
const B: ProcessView = { pid: 7000, alive };
const A: ProcessView = { pid: 8181, alive };
const C: ProcessView = { pid: 9191, alive };
/** The module as A and as C have it: one copy each, so that what the module notes about a process is theirs alone. */
const lockModule = "../../src/vault/lock.js";
type LockModule = typeof import("../../src/vault/lock.js");
const [asA, asC] = (await Promise.all([import(`${lockModule}?process=A`), import(`${lockModule}?process=C`)])) as [LockModule, LockModule];
const moduleOf: Record<"A" | "C", LockModule> = { A: asA, C: asC };

let folderCount = 0;
/** The files of the lock in a folder: everything whose name starts with `lock`. */
const lockFiles = (dir: string): string[] => readdirSync(dir).filter((name) => name.startsWith("lock"));

/** A fresh folder with a stale lock in it: the file of a dead process. */
function staled(): string {
  const dir = join(env.home(), `vault-${folderCount++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "lock.dead"), JSON.stringify({ pid: DEAD, started_at: "2026-12-18T00:00:00.000Z" }));
  return dir;
}

/** What another process came to in one run. `holding`: it took the vault and has not let it go. */
interface Other {
  state: "holding" | "refused" | "released";
  error?: unknown;
  /** Ends the process's work, as a real one ends: its lock is released. */
  release: () => void;
  /** Settles when the process is refused or its work ends. */
  done: Promise<unknown>;
}

/** The other processes that hold a vault, each to be released when the run is checked. */
const running = new Map<"A" | "C", Other>();

/**
 * Back-dates the lock file of `pid` in the folder. A process that is inside has held the
 * vault for longer than the lock waits for a rival to go, so one that meets it is refused at
 * once; a file only just written would be waited for, as a rival on its way out is.
 */
function aged(dir: string, pid: number): void {
  const was = new Date(Date.now() - 10_000);
  for (const file of lockFiles(dir)) {
    let owner: unknown;
    try {
      owner = JSON.parse(readFileSync(join(dir, file), "utf8")).pid;
    } catch {
      // not a lock file that names an owner
    }
    if (owner === pid) utimesSync(join(dir, file), was, was);
  }
}

/** Another process starts on the folder, for real, and holds the vault until it is released. */
function start(name: "A" | "C", dir: string): void {
  const pid = name === "A" ? A.pid : C.pid;
  const other: Other = { state: "holding", release: () => {}, done: Promise.resolve() };
  running.set(name, other);
  const held = new Promise<void>((resolve) => {
    other.release = resolve;
  });
  other.done = callsOf.run(name, () => moduleOf[name].withLock(dir, name === "A" ? A : C, () => {
    aged(dir, pid);
    return held;
  })).then(
    () => {
      other.state = "released";
    },
    (caught: unknown) => {
      other.state = "refused";
      other.error = caught;
    },
  );
}

/** The other process is gone from the folder, as when its work ended: its lock file is removed. */
function gone(name: "A" | "C", dir: string): void {
  const pid = name === "A" ? A.pid : C.pid;
  for (const file of lockFiles(dir)) {
    let owner: unknown;
    try {
      owner = JSON.parse(readFileSync(join(dir, file), "utf8")).pid;
    } catch {
      // not a lock file that names an owner
    }
    if (owner === pid) unlinkSync(join(dir, file));
  }
  running.delete(name);
}

/** The calls B makes to take the lock of a stale folder. */
async function callsOfBTakingTheLock(order: Order): Promise<string[]> {
  hooks.order = order;
  const dir = staled();
  const calls: string[] = [];
  hooks.recording = calls;
  try {
    await callsOf.run("B", () =>
      withLock(dir, B, async () => {
        hooks.recording = null;
      }),
    );
  } finally {
    hooks.recording = null;
  }
  return calls;
}

/**
 * Runs B on a stale lock with the given events in its pauses: each runs after the call at
 * its index of B's own calls. When things have settled, never two processes are inside.
 */
async function paused(order: Order, pauses: { at: number; event: (dir: string) => void }[], label: string): Promise<void> {
  hooks.order = order;
  const dir = staled();
  running.clear();
  let inside = false;
  let error: unknown;
  /** B holds the vault until the check is made, as a real job does while it works. */
  let letBGo: () => void = () => {};
  const bHeld = new Promise<void>((resolve) => {
    letBGo = resolve;
  });
  hooks.seen = 0;
  hooks.pauses = pauses.map((pause) => ({ at: pause.at, event: () => pause.event(dir) }));
  /** Says when B is in, or was refused. */
  let bIsIn: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    bIsIn = resolve;
  });
  const run = callsOf.run("B", () =>
    withLock(dir, B, async () => {
      hooks.pauses = [];
      aged(dir, B.pid);
      inside = true;
      bIsIn();
      await bHeld;
    }),
  );
  run.catch((caught: unknown) => {
    error = caught;
    bIsIn();
  });
  await entered;
  hooks.pauses = [];
  // What the others came to is known when their own runs settle; one that holds never settles, so that waits a moment.
  await Promise.race([Promise.all([...running.values()].map((other) => other.done)), new Promise((resolve) => setTimeout(resolve, 60))]);
  const others = [...running.values()].filter((other) => other.state === "holding").length;
  const who = `B ${inside ? "inside" : error instanceof LockHeldError ? `refused (${error.pid})` : "failed"}, A ${running.get("A")?.state ?? "-"}, C ${running.get("C")?.state ?? "-"}`;
  try {
    expect(inside ? others : 0, `${label}: ${who}`).toBe(0);
    if (!inside) {
      // A refusal names the process that holds the vault, when one does.
      expect(error, `${label}: ${who}`).toBeInstanceOf(LockHeldError);
      expect([A.pid, C.pid, null], `${label}: ${who}`).toContain((error as LockHeldError).pid);
    }
  } finally {
    letBGo();
    for (const other of running.values()) other.release();
    await Promise.allSettled([run, ...[...running.values()].map((other) => other.done)]);
  }
}

describe("meeting other processes on a locked folder, with a pause after each call", () => {
  for (const order of ["B named after the others", "B named before the others"] as const) {
    it(`a second taker takes the vault in that pause, after each call in turn (${order}): never two inside`, async () => {
      const calls = await callsOfBTakingTheLock(order);
      expect(calls.length).toBeGreaterThan(3);
      for (const [index, call] of calls.entries()) {
        await paused(order, [{ at: index, event: (folder) => void start("A", folder) }], `A after call ${index} (${call})`);
      }
    }, 60_000);

    it(`with three processes: a second taker at one call, then a newcomer or its departure at a later one (${order})`, async () => {
      const calls = await callsOfBTakingTheLock(order);
      for (const [first, call] of calls.entries()) {
        for (const second of calls.keys()) {
          if (second <= first) continue;
          const later = calls[second];
          await paused(
            order,
            [
              { at: first, event: (folder) => void start("A", folder) },
              { at: second, event: (folder) => void start("C", folder) },
            ],
            `A after call ${first} (${call}), C after call ${second} (${later})`,
          );
          await paused(
            order,
            [
              { at: first, event: (folder) => void start("A", folder) },
              { at: second, event: (folder) => gone("A", folder) },
            ],
            `A after call ${first} (${call}), A gone after call ${second} (${later})`,
          );
          await paused(
            order,
            [
              { at: first, event: (folder) => void start("C", folder) },
              { at: second, event: (folder) => void start("A", folder) },
            ],
            `C after call ${first} (${call}), A after call ${second} (${later})`,
          );
        }
      }
    }, 120_000);
  }

  it("when every run is over, each folder holds no file of the lock: neither the stale one nor one of a run", async () => {
    for (const name of readdirSync(env.home())) {
      if (!name.startsWith("vault-")) continue;
      expect(lockFiles(join(env.home(), name)), name).toEqual([]);
    }
  });

  it("a file system that answers EPERM on a hard link still gets the lock: the file is written in place, complete, and removed after", async () => {
    hooks.linkError = "EPERM";
    try {
      const dir = staled();
      await expect(
        withLock(dir, B, async () => {
          const files = lockFiles(dir);
          expect(files).toHaveLength(1);
          expect(JSON.parse(readFileSync(join(dir, files[0]!), "utf8"))).toMatchObject({ pid: B.pid });
          return "ran";
        }),
      ).resolves.toBe("ran");
      expect(lockFiles(dir)).toEqual([]);
    } finally {
      hooks.linkError = null;
    }
  });
});
