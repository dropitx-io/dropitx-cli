/**
 * A delete that a stopped pull left half done is carried out at the next command (the
 * healing, plan row W24; the security review's E-1), and a pull looks at the trash
 * before it holds any change, so its refusal "Nothing was changed" is true.
 *
 * The real CLI (the compiled dist/cli.js) runs as a child process against the fake API,
 * in the shape of the security review's probes 5.1, 5.2, 5.3 and 5.6: road 1, a link in
 * the trash; road 2, a trash folder that could not be written; road 3, a run killed
 * right after it held the tombstone. The kill is a preload that stands in for a quit,
 * a crash or a power loss at that one rename.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { containerSha256, VaultCache, vaultDir } from "../../src/vault/cache.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

const env = useIsolatedHome();
/** Root reads a folder whatever its permissions: the read-only trash means nothing there. */
const asRoot = process.getuid?.() === 0;

let api: FakeApi;
let dist = "";

beforeAll(async () => {
  dist = compile();
}, 180_000);

beforeEach(async () => {
  api = await startFakeApi();
});

afterEach(async () => {
  await api.close();
});

/** Compiles src/ into a fresh package folder outside the working tree, laid out as an installed package (as mcp-stdio.test.ts does). The repo's own dist/ is never touched. */
function compile(): string {
  const pkg = mkdtempSync(join(tmpdir(), "dropitx-heal-"));
  const out = join(pkg, "dist");
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json", "--outDir", out], { stdio: "pipe" });
  copyFileSync(join(process.cwd(), "package.json"), join(pkg, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(pkg, "node_modules"), "dir");
  return out;
}

export interface CliRun {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/** Runs the compiled CLI once as a child process, with its own HOME, the fake API's URL and key, and the passphrase when one is wanted. */
function cli(args: string[], opts: { passphrase?: boolean; extraEnv?: Record<string, string> } = {}): Promise<CliRun> {
  return new Promise((resolve) => {
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: env.home(),
      LANG: "en_US.UTF-8",
      NO_COLOR: "1",
      DROPITX_API_URL: api.stub.url,
      DROPITX_API_KEY: "shk_test",
    };
    if (opts.passphrase === true) childEnv.DROPITX_PASSPHRASE = PASSPHRASE;
    Object.assign(childEnv, opts.extraEnv);
    const child = spawn(process.execPath, [join(dist, "cli.js"), ...args], { env: childEnv, cwd: env.home(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, signal: signal ?? null, stdout, stderr });
    });
    child.stdin.end("");
  });
}

const note = (path: string, body: string): string => `---\npath: ${path}\n---\n${body}\n`;
const vdir = (): string => vaultDir(VAULT_1);
const heldFile = (id: string): string => join(vdir(), "items", `${id}.json`);
const acceptedFile = (id: string): string => join(vdir(), "accepted", `${id}.json`);
const trashRoot = (): string => join(vdir(), "trash");
const cursorOf = (): number => JSON.parse(readFileSync(join(vdir(), "state.json"), "utf8")).cursor as number;
const heldTombstone = (id: string): boolean => existsSync(heldFile(id)) && JSON.parse(readFileSync(heldFile(id), "utf8")).deleted === true;
const noteIsLive = (id: string): boolean => existsSync(acceptedFile(id));
const trashCopiesOf = (id: string) => new VaultCache(VAULT_1).trashCopies(id);
const containersOf = (id: string): string[] => (JSON.parse(readFileSync(join(vdir(), "state.json"), "utf8")).containers[id] ?? []) as string[];

/** Every file under items/: name, size, content. The refused pull must leave this as it is. */
function itemsSnapshot(): string {
  const dir = join(vdir(), "items");
  if (!existsSync(dir)) return "";
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const full = join(dir, name);
      return `${name}:${lstatSync(full).size}:${readFileSync(full).toString("base64")}`;
    })
    .join("\n");
}

/** A preload for the CLI process: right after it renamed ONE file into place (KILL_TARGET), the process is killed, as a quit, a crash or a power loss could at that moment. */
function writeKillPreload(): string {
  const file = join(env.home(), "kill-after-write.mjs");
  writeFileSync(
    file,
    [
      "import fs from \"node:fs\";",
      "import { syncBuiltinESMExports } from \"node:module\";",
      "const target = process.env.KILL_TARGET;",
      "const realRenameSync = fs.renameSync;",
      "fs.renameSync = (from, to, ...rest) => {",
      "  const out = realRenameSync(from, to, ...rest);",
      "  if (target !== undefined && String(to) === target) process.kill(process.pid, \"SIGKILL\");",
      "  return out;",
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  return file;
}

/** Pulls with the kill preload armed for one item's held file: the run stops right after it held the tombstone. */
const killedPull = async (id: string): Promise<CliRun> =>
  cli(["vault", "pull", VAULT_1], {
    passphrase: true,
    extraEnv: { NODE_OPTIONS: `--import=${writeKillPreload()}`, KILL_TARGET: heldFile(id) },
  });

/** Seeds four notes, pulls them, and returns nothing: every test starts from a cache in step with the server, its notes accepted by the check (a keyed pull, as the probes ran). */
async function seededVault(): Promise<void> {
  await api.seal(VAULT_1, note("notes/alpha.md", "Alpha body."), { id: itemId(1) });
  await api.seal(VAULT_1, note("notes/beta.md", "Beta body."), { id: itemId(2) });
  await api.seal(VAULT_1, note("notes/gamma.md", "Gamma body."), { id: itemId(3) });
  await api.seal(VAULT_1, note("notes/delta.md", "Delta body."), { id: itemId(4) });
  const first = await cli(["vault", "pull", VAULT_1], { passphrase: true });
  expect(first.code).toBe(0);
}

describe("a delete that a stopped pull left half done, and the trash looked at before anything is held", () => {
  it(
    "road 1: a link in the trash refuses the pull before anything is held, and once it is removed the next pull carries the delete and the change out",
    async () => {
      await seededVault();
      const outside = join(env.home(), "outside");
      mkdirSync(outside, { recursive: true });
      for (const [label, plant] of [
        ["a link at trash/ itself", () => symlinkSync(outside, trashRoot())],
        ["a link at trash/<id>, the folder of the deleted note", () => symlinkSync(outside, join(trashRoot(), itemId(3)))],
      ] as const) {
        // Another device deletes one note and changes another; the pull meets a link in the trash.
        const [deleted, changed] = label.startsWith("a link at trash/ itself") ? ([itemId(1), itemId(2)] as const) : ([itemId(3), itemId(4)] as const);
        plant();
        api.tombstone(VAULT_1, deleted);
        await api.replace(VAULT_1, changed, note(`notes/${changed === itemId(2) ? "beta" : "delta"}.md`, "EDITED-ELSEWHERE"));
        const before = itemsSnapshot();
        const beforeCursor = cursorOf();
        const refused = await cli(["vault", "pull", VAULT_1], { passphrase: true });
        expect(refused.code, label).toBe(1);
        expect(refused.stderr, label).toContain("Nothing was changed: remove the link, then run the command again");
        expect(itemsSnapshot(), `${label}: no file under items/ changed`).toBe(before);
        expect(cursorOf(), `${label}: the cursor stayed`).toBe(beforeCursor);
        expect(heldTombstone(deleted), `${label}: no tombstone was held`).toBe(false);
        rmSync(label.startsWith("a link at trash/ itself") ? trashRoot() : join(trashRoot(), itemId(3)));
        // The link removed, as the sentence says: the next pull carries both out.
        const again = await cli(["vault", "pull", VAULT_1], { passphrase: true });
        expect(again.code, label).toBe(0);
        expect(noteIsLive(deleted), `${label}: the deleted note is gone`).toBe(false);
        expect(trashCopiesOf(deleted), `${label}: its copy is in the trash`).toHaveLength(1);
        expect(trashCopiesOf(deleted)[0]?.why).toBe("delete");
        const read = await cli(["vault", "get", VAULT_1, changed === itemId(2) ? "notes/beta.md" : "notes/delta.md"], { passphrase: true });
        expect(read.code, label).toBe(0);
        expect(read.stdout, `${label}: the other note has its change`).toContain("EDITED-ELSEWHERE");
      }
      const listed = await cli(["vault", "trash", VAULT_1], { passphrase: true });
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain("notes/alpha.md");
      expect(listed.stdout).toContain("notes/gamma.md");
    },
    120_000,
  );

  it(
    "road 2: a delete that met a read-only trash waits without holding the tombstone, marks trash-full, and the trash writable again the next pull re-reads and carries it out",
    async () => {
      if (asRoot) return; // Root writes a folder whatever its permissions.
      await seededVault();
      mkdirSync(trashRoot(), { recursive: true, mode: 0o700 });
      chmodSync(trashRoot(), 0o500);
      api.tombstone(VAULT_1, itemId(1));
      const refused = await cli(["vault", "pull", VAULT_1], { passphrase: true });
      expect(refused.code).toBe(0);
      // W11: tombstone is NOT held when trash cannot take the copy; live note stays accepted, marked trash-full, and queued for re-read.
      expect(heldTombstone(itemId(1))).toBe(false);
      expect(noteIsLive(itemId(1))).toBe(true);
      chmodSync(trashRoot(), 0o700);
      const again = await cli(["vault", "pull", VAULT_1], { passphrase: true });
      expect(again.code).toBe(0);
      expect(again.stdout).toContain("1 deleted");
      expect(noteIsLive(itemId(1))).toBe(false);
      expect(trashCopiesOf(itemId(1))).toHaveLength(1);
      const listed = await cli(["vault", "trash", VAULT_1], { passphrase: true });
      expect(listed.stdout).toContain("notes/alpha.md");
    },
    120_000,
  );

  it(
    "road 3: a run killed after holding a tombstone (legacy crash state) is healed by the next pull",
    async () => {
      await seededVault();
      api.tombstone(VAULT_1, itemId(1));
      // Simulate an older build or crash that wrote the tombstone file before removing accepted.
      const tomb = api.state.vaults.get(VAULT_1)!.items.get(itemId(1))!;
      writeFileSync(heldFile(itemId(1)), JSON.stringify({ id: tomb.id, revision: tomb.revision, seq: tomb.seq, deleted: true }));
      expect(heldTombstone(itemId(1))).toBe(true);
      expect(noteIsLive(itemId(1))).toBe(true);
      const again = await cli(["vault", "pull", VAULT_1], { passphrase: true });
      expect(again.code).toBe(0);
      expect(again.stdout).toContain("1 deleted");
      expect(noteIsLive(itemId(1))).toBe(false);
      expect(trashCopiesOf(itemId(1))).toHaveLength(1);
      expect(trashCopiesOf(itemId(1))[0]?.why).toBe("delete");
    },
    120_000,
  );

  it(
    "road 3: a run killed after holding a tombstone (legacy crash state) is healed by vault get with the key",
    async () => {
      await seededVault();
      api.tombstone(VAULT_1, itemId(2));
      const tomb = api.state.vaults.get(VAULT_1)!.items.get(itemId(2))!;
      writeFileSync(heldFile(itemId(2)), JSON.stringify({ id: tomb.id, revision: tomb.revision, seq: tomb.seq, deleted: true }));
      expect(heldTombstone(itemId(2))).toBe(true);
      expect(noteIsLive(itemId(2))).toBe(true);
      const read = await cli(["vault", "get", VAULT_1, "notes/beta.md"], { passphrase: true });
      expect(read.code).toBe(1);
      expect(noteIsLive(itemId(2))).toBe(false);
      expect(trashCopiesOf(itemId(2))).toHaveLength(1);
      const listed = await cli(["vault", "trash", VAULT_1], { passphrase: true });
      expect(listed.stdout).toContain("notes/beta.md");
    },
    120_000,
  );

  it(
    "a delete remembers the container it had, and a replay of that container does not bring the note back",
    async () => {
      await seededVault();
      api.tombstone(VAULT_1, itemId(1));
      const pulled = await cli(["vault", "pull", VAULT_1], { passphrase: true });
      expect(pulled.code).toBe(0);
      expect(noteIsLive(itemId(1))).toBe(false);
      const copies = trashCopiesOf(itemId(1));
      expect(copies).toHaveLength(1);
      // The container this machine had is remembered in the state for the id.
      const hash = containerSha256(copies[0]!.item);
      expect(hash).not.toBeNull();
      expect(containersOf(itemId(1))).toContain(hash!);
      // The server hands the very container back at another revision: a replay, never the note back.
      api.handBack(VAULT_1, itemId(1), { container: Buffer.from(copies[0]!.item.blob, "base64"), dekWrapped: copies[0]!.item.dek_wrapped });
      const replay = await cli(["vault", "get", VAULT_1, "notes/alpha.md"], { passphrase: true });
      expect(replay.code).toBe(1);
      expect(noteIsLive(itemId(1))).toBe(false);
      expect(trashCopiesOf(itemId(1))).toHaveLength(1);
    },
    120_000,
  );

  it(
    "control: with no link, a writable trash and no stop, the same pull applies the delete",
    async () => {
      await seededVault();
      api.tombstone(VAULT_1, itemId(1));
      const pulled = await cli(["vault", "pull", VAULT_1], { passphrase: true });
      expect(pulled.code).toBe(0);
      expect(noteIsLive(itemId(1))).toBe(false);
      expect(trashCopiesOf(itemId(1))).toHaveLength(1);
      const listed = await cli(["vault", "trash", VAULT_1], { passphrase: true });
      expect(listed.stdout).toContain("notes/alpha.md");
      const read = await cli(["vault", "get", VAULT_1, "notes/alpha.md"], { passphrase: true });
      expect(read.code).toBe(1);
    },
    120_000,
  );
});
