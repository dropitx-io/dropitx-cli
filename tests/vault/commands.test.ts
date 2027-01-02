/**
 * `dropitx vault …` (src/vault/commands.ts) against the fake API: each command, the
 * three passphrase sources, and that `pull` and `status` never ask for the passphrase.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unlockAccountKey } from "../../src/account-key.js";
import { NoTerminalError } from "../../src/prompt.js";
import { run } from "../../src/program.js";
import { containerSha256, TRASH_MAX_COPIES, VaultCache, vaultDir } from "../../src/vault/cache.js";
import { type VaultItem } from "../../src/vault/client.js";
import { stageWrite, TRASH_DAYS } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1, VAULT_2 } from "../fake-api.js";
import { closedPortUrl, type FakeIO, fakeIO, useIsolatedHome } from "../helpers.js";
import { atItemLimit } from "./fixtures.js";

const env = useIsolatedHome();
/** Root reads a file whatever its permissions: the test that makes a file unreadable means nothing there. */
const asRoot = process.getuid?.() === 0;
let api: FakeApi;

beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
});
afterEach(async () => {
  await api.close();
});

/** A note as a device that follows the format writes it: with its save count. */
const note = (path: string, body = "Body.", count = 1): string => `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;
const outLines = (io: FakeIO) => io.stdout().split("\n").filter((line) => line !== "");
const errLines = (io: FakeIO) => io.stderr().split("\n").filter((line) => line !== "");
const errors = (io: FakeIO) => errLines(io).filter((line) => line.startsWith("Error"));

async function vault(args: string[], opts: Parameters<typeof fakeIO>[0] = {}): Promise<{ code: number; out: string; err: string; io: FakeIO }> {
  const io = await fakeIO(opts);
  const code = await run(["vault", ...args], io);
  return { code, out: io.stdout(), err: io.stderr(), io };
}
/** The passphrase through the environment, as a script would pass it. */
async function withKey(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string; io: FakeIO }> {
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
  return vault(args, stdin === undefined ? {} : { stdin });
}

const ITEM_ANY = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Stages an edit without sending it, as a save made offline leaves it. */
async function stageOffline(id: string, baseRevision: number, content: string): Promise<void> {
  const cache = new VaultCache(VAULT_1);
  const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
  try {
    await stageWrite(cache, account, { id, baseRevision, content }, { now: () => new Date("2026-12-17T14:00:00Z") });
  } finally {
    account.wipe();
  }
}

describe("help", () => {
  it("the root help lists vault, and the vault help lists its eleven commands", async () => {
    const root = await vault(["--help"]);
    expect(root.out).toMatch(/\bvault\b/);
    const help = await vault(["--help"]);
    for (const name of ["list", "create", "pull", "push", "status", "put", "get", "search", "backlinks", "trash", "restore"]) {
      expect(help.out, name).toMatch(new RegExp(`^  ${name} `, "m"));
    }
    expect(help.code).toBe(0);
  });
});

describe("vault list", () => {
  it("lists the id and the name of each vault, and how many the plan allows", async () => {
    await api.addVault({ id: VAULT_2, name: "Second vault" });
    api.state.limits.vaultLimit = 2;
    const { code, out } = await withKey(["list"]);
    expect(code).toBe(0);
    expect(out).toContain(VAULT_1);
    expect(out).toContain(VAULT_2);
    expect(out).toContain("Second vault");
    expect(out).toContain("2 of 2 vaults on this plan.");
  });

  it("without a passphrase it lists the ids and says the names are locked, and it never asks", async () => {
    await api.addVault({ id: VAULT_2, name: "Second vault" });
    const { code, out, io } = await vault(["list"]);
    expect(code).toBe(0);
    expect(out).toContain(VAULT_2);
    expect(out).not.toContain("Second vault");
    expect(out).toContain("Names are locked");
    expect(io.hiddenQuestions).toEqual([]);
  });
});

describe("vault create", () => {
  it("seals the name, creates the vault and prints its id and the name", async () => {
    api.state.limits.vaultLimit = 2;
    const { code, out } = await withKey(["create", "Work notes"]);
    expect(code).toBe(0);
    expect(out).toContain(`Vault created: ${VAULT_2}`);
    expect(out).toContain("Name: Work notes");
    const created = api.state.vaults.get(VAULT_2)!;
    expect(created.name).not.toBeNull();
  });

  it("a name that cannot be stored is a usage error: empty, too long, or with a line break", async () => {
    expect((await withKey(["create", "   "])).code).toBe(2);
    expect((await withKey(["create", "n".repeat(101)])).code).toBe(2);
    expect((await withKey(["create", "two\nlines"])).code).toBe(2);
    expect(api.state.vaults.size).toBe(1);
  });

  it("over the vault limit: exit 1 with both numbers, and nothing is created", async () => {
    const { code, err } = await withKey(["create", "Another"]);
    expect(code).toBe(1);
    expect(err).toContain("The account has 1 of 1 vaults, so no new vault was created.");
    expect(api.state.vaults.size).toBe(1);
  });

  it("asks for the passphrase, hidden, when no other source gives it", async () => {
    api.state.limits.vaultLimit = 2;
    const { code, io } = await vault(["create", "Asked"], { hidden: [PASSPHRASE] });
    expect(code).toBe(0);
    expect(io.hiddenQuestions).toEqual(["Account passphrase: "]);
  });
});

describe("vault pull", () => {
  it("a server whose cursor does not move: the pull makes one request and stops with exit 1, and says to run pull again", async () => {
    let asked = 0;
    api.setOverride((req) => {
      if (!req.path.endsWith("/changes")) return undefined;
      asked += 1;
      return { status: 200, json: { items: [], cursor: 0, has_more: asked < 200 } };
    });
    const pulled = await withKey(["pull", VAULT_1]);
    expect([pulled.code, asked]).toEqual([1, 1]);
    expect(pulled.err).toContain("Error: The server says there are more changes but its cursor does not move (after 0 it answers 0). The pull stopped after that page. Run `dropitx vault pull` again.");
    expect(pulled.io.hiddenQuestions).toEqual([]);
  });

  it.skipIf(asRoot)("a vault whose local state cannot be read: pull and push stop with exit 1, name the file, make no request, and the staged note is still sent once the file can be read", async () => {
    await stageOffline(itemId(5), 0, note("a.md"));
    const file = join(env.home(), ".dropitx", "vaults", VAULT_1, "state.json");
    const before = readFileSync(file);
    chmodSync(file, 0o000);
    const pulled = await withKey(["pull", VAULT_1]);
    const pushed = await withKey(["push", VAULT_1]);
    chmodSync(file, 0o600);
    expect([pulled.code, pushed.code]).toEqual([1, 1]);
    expect(pulled.err).toContain("Error: The local state of this vault cannot be read");
    expect(pushed.err).toContain("Error: The local state of this vault cannot be read");
    expect(api.state.log).toEqual([]);
    expect(readFileSync(file)).toEqual(before);
    const sent = await withKey(["push", VAULT_1]);
    expect([sent.code, sent.out]).toEqual([0, `Pushed item ${itemId(5)} (revision 1).\nStill waiting: 0.\n`]);
  });

  it("prints new, changed and deleted, the cursor, and the conflicts, and never asks for the passphrase", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md"), { id: itemId(2) });
    await api.seal(VAULT_1, note("c.md"), { id: itemId(3) });
    api.tombstone(VAULT_1, itemId(3));
    const first = await vault(["pull"]);
    expect(first.code).toBe(0);
    expect(outLines(first.io)).toEqual([
      `Vault ${VAULT_1}: 2 new, 0 changed, 0 deleted (cursor 4).`,
      "Local changes now in conflict: 0.",
    ]);
    expect(first.io.hiddenQuestions).toEqual([]);
    // c.md was created and deleted before this machine ever saw it: nothing was deleted here.

    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere."));
    const second = await vault(["pull"]);
    expect(outLines(second.io)).toEqual([
      `Vault ${VAULT_1}: 0 new, 1 changed, 0 deleted (cursor 5).`,
      "Local changes now in conflict: 0.",
    ]);
  });

  it("an edit made here of a note deleted on another device is not a conflict: pull says it waits to put the note back", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    api.tombstone(VAULT_1, itemId(1));
    const { code, io } = await vault(["pull"]);
    expect(code).toBe(0);
    expect(outLines(io)).toEqual([
      `Vault ${VAULT_1}: 0 new, 0 changed, 1 deleted (cursor 2).`,
      "Local changes now in conflict: 0.",
      "Local edits waiting on a note that was deleted on another device: 1. `dropitx vault push` puts them back.",
    ]);
  });

  it("with a passphrase given, pull checks what it brought and pushes back over a refused version, and says so; with none it only pulls", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
    const plain = await vault(["pull"]);
    expect(outLines(plain.io)).toEqual([`Vault ${VAULT_1}: 0 new, 1 changed, 0 deleted (cursor 2).`, "Local changes now in conflict: 0."]);
    expect(pushes()).toEqual([]);
    const checked = await withKey(["pull"]);
    expect(checked.code).toBe(0);
    expect(outLines(checked.io)).toEqual([
      `Vault ${VAULT_1}: 0 new, 0 changed, 0 deleted (cursor 2).`,
      "Local changes now in conflict: 0.",
      "The server had a version of a.md that could not be read; your version was saved again as revision 3.",
    ]);
    expect(pushes()).toEqual(["2"]);
  });

  it("works without a passphrase source at all", async () => {
    const { code, io } = await vault(["pull"], { stdin: "" });
    expect(code).toBe(0);
    expect(io.hiddenQuestions).toEqual([]);
  });

  it("the vault may be named by its id, or left out when the account has one", async () => {
    const byId = await vault(["pull", VAULT_1]);
    expect(byId.code).toBe(0);
    const none = await vault(["pull"]);
    expect(none.code).toBe(0);
  });

  it("with several vaults and none named, it is a usage error that says which there are", async () => {
    await api.addVault({ id: VAULT_2 });
    const { code, err } = await vault(["pull"]);
    expect(code).toBe(2);
    expect(err).toContain("2 vaults");
    expect(err).toContain(VAULT_1);
    expect(err).toContain(VAULT_2);
  });

  it("a vault that is not there is an error with exit 1", async () => {
    const { code, err } = await vault(["pull", VAULT_2]);
    expect(code).toBe(1);
    expect(err).toContain(VAULT_2);
  });

  it("a vault may be named by its exact name when the passphrase is given without a prompt; the prompt is never used", async () => {
    await api.addVault({ id: VAULT_2, name: "Work notes" });
    const { code, out, io } = await vault(["pull", "Work notes", "--key-stdin"], { stdin: `${PASSPHRASE}\n` });
    expect(code).toBe(0);
    expect(out).toContain(`Vault ${VAULT_2}:`);
    expect(io.hiddenQuestions).toEqual([]);
  });

  it("a lock held by a live process stops it with exit 1, the pid and where the lock file is", async () => {
    const dir = join(env.home(), ".dropitx", "vaults", VAULT_1);
    mkdirSync(dir, { recursive: true });
    const held = join(dir, "lock.other");
    writeFileSync(held, JSON.stringify({ pid: 4242, started_at: "2026-12-17T10:00:00Z" }));
    const io = await fakeIO();
    io.alive = (pid) => pid === 4242;
    expect(await run(["vault", "pull"], io)).toBe(1);
    expect(errors(io)[0]).toBe("Error: Another process (pid 4242) is using that vault. Lock file: " + held);
    // The vault was looked up (one read); the pull itself never started.
    expect(api.state.log.map((request) => request.path)).toEqual(["/api/vaults"]);
  });
});

describe("vault push", () => {
  it("prints each conflict copy path, what it pushed, and what is still waiting", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    // Two writes staged offline: an edit of a.md, and a new note.
    const cache = new VaultCache(VAULT_1);
    const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
    try {
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") }, { now: () => new Date("2026-12-17T14:00:00Z") });
      await stageWrite(cache, account, { id: itemId(9), baseRevision: 0, content: note("new.md") }, { now: () => new Date("2026-12-17T14:01:00Z") });
    } finally {
      account.wipe();
    }
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere."));

    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(0);
    const lines = outLines(pushed.io);
    expect(lines[0]).toMatch(/^Conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}\)\.$/);
    expect(lines[1]).toBe(`Pushed item ${itemId(9)} (revision 1).`);
    expect(lines[2]).toBe("Still waiting: 0.");
    // The original item holds the other device's text.
    const got = await withKey(["get", "a.md"]);
    expect(got.out).toBe(note("a.md", "Edited elsewhere.", 2));
  });

  it("an edit of a note deleted on another device puts the note back, needs no passphrase, and push says so", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    api.tombstone(VAULT_1, itemId(1));
    // No passphrase source at all: the edit was sealed when it was staged.
    const pushed = await vault(["push"], { stdin: "" });
    expect(pushed.code).toBe(0);
    expect(outLines(pushed.io)).toEqual([`Restored item ${itemId(1)} (revision 3): it was deleted on another device, and an edit made here brings it back.`, "Still waiting: 0."]);
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "Edited here."));
  });

  it("an edit the server answers 404 item_not_found: the text stays, push says the next push creates it again, and that push does", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    // The server holds no row for the id any more.
    api.state.vaults.get(VAULT_1)!.items.delete(itemId(1));
    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(0);
    expect(outLines(pushed.io)).toEqual([`The server holds no item ${itemId(1)} any more: the next push creates it again.`, "Still waiting: 1."]);
    const next = await withKey(["push"]);
    expect(next.code).toBe(0);
    expect(outLines(next.io)).toEqual([`Pushed item ${itemId(1)} (revision 1).`, "Still waiting: 0."]);
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "Edited here."));
  });

  it("an edit of ours, and on the server the text the edit started from in another container: the edit is saved again and pushed over it, push says so, and no copy is made", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    await api.replace(VAULT_1, itemId(1), note("a.md", "First.", 1), { saveCount: 1 });
    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(0);
    expect(outLines(pushed.io)).toEqual(["The server had an earlier text of a.md: nothing changed for yours, and it was saved again as revision 3.", "Still waiting: 0."]);
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "Edited here.", 3));
    expect(outLines((await withKey(["search", "conflict copy"])).io)).toEqual([]);
  });

  it("an edit of a note deleted on another device whose path another live note has: with the passphrase, push puts it back at the next free path, and says so", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    api.tombstone(VAULT_1, itemId(1));
    // After the delete, another note was made at that path, and this device pulled it with the tombstone.
    await api.seal(VAULT_1, note("a.md", "New at the path."), { id: itemId(2) });
    await vault(["pull"]);
    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(0);
    expect(outLines(pushed.io)).toEqual([`Restored item ${itemId(1)} (revision 3): it was deleted on another device, and an edit made here brings it back at a 2.md, since another note has the path the edit had.`, "Still waiting: 0."]);
    expect((await withKey(["get", "a 2.md"])).out).toBe("---\npath: a 2.md\ndx-save-count: 1\n---\nEdited here.\n");
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "New at the path."));
  });

  it("with a passphrase given, push checks what it pulled and sends each push-back, and says so; with none it sends nothing it cannot check", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
    // No passphrase source: the pull brings the refused version, and nothing looks at it.
    const unchecked = await vault(["push"], { stdin: "" });
    expect(unchecked.code).toBe(0);
    expect(outLines(unchecked.io)).toEqual(["Nothing to push.", "Still waiting: 0."]);
    expect(pushes()).toEqual([]);
    const checked = await withKey(["push"]);
    expect(checked.code).toBe(0);
    expect(outLines(checked.io)).toEqual(["The server had a version of a.md that could not be read; your version was saved again as revision 3.", "Still waiting: 0."]);
    expect(pushes()).toEqual(["2"]);
  });

  it("an edit waiting in the outbox that meets a change on other lines becomes a conflict copy: the server's note stays, and push names the copy", async () => {
    await api.seal(VAULT_1, note("a.md", "one\ntwo\nthree\n"), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    await stageOffline(itemId(1), 1, note("a.md", "ONE\ntwo\nthree\n"));
    await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo\nTHREE\n"));
    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(0);
    expect(outLines(pushed.io)).toEqual([expect.stringMatching(/^Conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}\)\.$/), "Still waiting: 0."]);
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "one\ntwo\nTHREE\n", 2));
  });

  it("a conflict copy whose create the server refuses, because another note is under that item: the push stops, and the copy is kept here, never pushed, and counted in status", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
    // Another device holds the item id the copy gets.
    api.setOverride(async (request) => {
      if (request.method === "PUT" && !request.path.endsWith(itemId(1))) await api.seal(VAULT_1, note("elsewhere.md", "Someone else's note."), { id: request.path.split("/").at(-1)! });
      return undefined;
    });
    const first = await withKey(["push"]);
    expect(first.code).toBe(1);
    expect(errors(first.io)).toEqual([expect.stringMatching(/^Error: The conflict copy "a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md" was not saved: the server already holds another note under that item\. It is kept on this machine and is not pushed again\.$/)]);
    const status = await vault(["status"]);
    expect(status.out).toContain("Local changes: 0 waiting, 0 in conflict, 0 to restore, 1 kept, not pushed");
    // A later push sends nothing for it, and does not count it as waiting.
    api.setOverride(() => undefined);
    const later = await withKey(["push"]);
    expect(outLines(later.io)).toEqual(["Nothing to push.", "Still waiting: 0."]);
    expect((await vault(["status"])).out).toContain("1 kept, not pushed");
  });

  it("a conflict copy too large to sync is kept on this machine, and the sentence names it: the path it names is a note this machine can read", async () => {
    const path = "ideas/plan.md";
    await api.seal(VAULT_1, note(path, "First line.\nSecond line.\n"), { id: itemId(1) });
    await vault(["pull"]);
    // The local edit fills its container to the limit exactly. The copy adds a longer path, in the text and in the meta, and its own key: it is over.
    await stageOffline(itemId(1), 1, atItemLimit(note(path, "Edited here.\nSecond line.\n", 2), path));
    await api.replace(VAULT_1, itemId(1), note(path, "Edited elsewhere.\nSecond line.\n"));
    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(1);
    const said = errors(pushed.io);
    expect(said).toHaveLength(1);
    const keptPath = /^Error: The conflict copy "(.+)" is too large to sync: once sealed it would be \d+ bytes, over the limit of 10485760 bytes for one item\. It is kept on this machine and is not pushed\.$/.exec(said[0]!)?.[1];
    expect(keptPath).toMatch(/^ideas\/plan \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md$/);
    const kept = await withKey(["get", keptPath!]);
    expect([kept.code, kept.out.slice(0, kept.out.indexOf("---\n", 4) + 4)]).toEqual([0, `---\npath: ${keptPath}\ndx-save-count: 1\ndx-conflict-copy-of: ${itemId(1)}\n---\n`]);
    expect(pushes()).toEqual([]);
  }, 60_000);

  it("with nothing to push it says so and asks for no passphrase", async () => {
    const { code, out, io } = await vault(["push"]);
    expect(code).toBe(0);
    expect(out).toContain("Nothing to push.");
    expect(io.hiddenQuestions).toEqual([]);
  });

  it("a limit answer is exit 1 with its sentence, and the entry stays for a later push", async () => {
    api.state.limits.itemLimit = 0;
    const put = await withKey(["put", VAULT_1, "new.md", "-"], note("new.md"));
    expect(put.code).toBe(1);
    expect(put.err).toContain("The vault is full: 0 of 0 items. Nothing was sent.");
    expect(put.err).toContain("dropitx vault push");
    // One error, said once.
    expect(errors(put.io)).toHaveLength(1);
    const state = JSON.parse(readFileSync(join(env.home(), ".dropitx", "vaults", VAULT_1, "state.json"), "utf8")) as { outbox: unknown[] };
    expect(state.outbox).toHaveLength(1);
    api.state.limits.itemLimit = 50_000;
    const later = await withKey(["push"]);
    expect(later.code).toBe(0);
    expect(outLines(later.io)[0]).toMatch(/^Pushed item [0-9a-f-]{36} \(revision 1\)\.$/);
  });

  it("without a passphrase source, a push that must read a note says how to give one and leaves the entry", async () => {
    const cache = new VaultCache(VAULT_1);
    const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
    try {
      await stageWrite(cache, account, { id: itemId(9), baseRevision: 0, content: note("offline.md") });
    } finally {
      account.wipe();
    }
    const io = await fakeIO({ stdin: "" });
    const asked: string[] = [];
    io.askHidden = async (question) => {
      asked.push(question);
      throw new NoTerminalError("no terminal");
    };
    expect(await run(["vault", "push"], io)).toBe(1);
    expect(asked).toEqual(["Account passphrase: "]);
    expect(errors(io)[0]).toContain("--key-stdin");
    expect(new VaultCache(VAULT_1).state().outbox.map((entry) => entry.id)).toEqual([itemId(9)]);
    expect(api.state.log.some((request) => request.method === "PUT")).toBe(false);
  });

  it("a pending replace that the server accepts as it is needs no passphrase at all", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    const cache = new VaultCache(VAULT_1);
    const account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
    try {
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: note("a.md", "Edited here.") });
    } finally {
      account.wipe();
    }
    const io = await fakeIO({ stdin: "" });
    io.askHidden = async (question) => {
      throw new Error("asked: " + question);
    };
    expect(await run(["vault", "push"], io)).toBe(0);
    expect(outLines(io)).toEqual([`Pushed item ${itemId(1)} (revision 2).`, "Still waiting: 0."]);
  });
});

/** The pushes the API saw, with the revision each named. */
const pushes = (): string[] => api.state.log.filter((request) => request.method === "PUT").map((request) => request.parts.find((part) => part.name === "expected_revision")?.value ?? "");

describe("vault status", () => {
  it("counts the notes with a version on the server that is not the note, says how many were pushed back, lists the ones kept aside, and says each push-back", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await api.seal(VAULT_1, "---\npath: b.md\n---\nNo count.\n", { id: itemId(2), saveCount: null });
    await vault(["pull"]);
    // With the key, the check accepts a.md and keeps the count-less b.md aside.
    const first = await withKey(["status"]);
    expect(first.code).toBe(0);
    expect(outLines(first.io)).toContain("1 note met a version on the server that is not the note; none pushed back.");
    expect(outLines(first.io)).toContain(`Kept aside, with no version of this machine to put back: ${itemId(2)}`);
    expect(pushes()).toEqual([]);

    // Then the server loses a.md's version: with a version of this machine's own, it goes back over what cannot be read, in the same command.
    await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
    await vault(["pull"]);
    const second = await withKey(["status"]);
    expect(second.code).toBe(0);
    const lines = outLines(second.io);
    expect(lines).toContain("2 notes met a version on the server that is not the note; 1 pushed back.");
    expect(lines).toContain(`Kept aside, with no version of this machine to put back: ${itemId(2)}`);
    expect(lines).toContain("The server had a version of a.md that could not be read; your version was saved again as revision 3.");
    expect(pushes()).toEqual(["2"]);

    // Without a passphrase, the same is read from disk, and nothing is sent.
    const third = await vault(["status"]);
    expect(outLines(third.io)).toContain("2 notes met a version on the server that is not the note; 1 pushed back.");
    expect(pushes()).toEqual(["2"]);
  });

  it("a read command pushes back in the command that meets a refused version, and says so; a version kept aside prints nothing", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await api.seal(VAULT_1, "---\npath: b.md\n---\nNo count.\n", { id: itemId(2), saveCount: null });
    const first = await withKey(["get", "a.md"]);
    expect(first.code).toBe(0);
    expect(first.io.stdout()).toBe(note("a.md", "First."));
    expect(pushes()).toEqual([]);
    // The server loses a.md's version: what it holds now cannot be read.
    await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
    const second = await withKey(["get", "a.md"]);
    expect(second.code).toBe(0);
    expect(second.io.stdout()).toBe(`The server had a version of a.md that could not be read; your version was saved again as revision 3.\n${note("a.md", "First.", 2)}`);
    expect(pushes()).toEqual(["2"]);
  });

  it("prints the cursor, the last pull, the live and deleted counts, the outbox, and the storage, and never asks", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md"), { id: itemId(2) });
    api.tombstone(VAULT_1, itemId(2));
    api.state.limits.storageUsedBytes = 1234;
    api.state.limits.storageLimitBytes = 5000;
    await vault(["pull"]);
    const { code, out, io } = await vault(["status"]);
    expect(code).toBe(0);
    const lines = outLines(io);
    expect(lines).toEqual([
      `Vault ${VAULT_1}`,
      "Cursor: 3",
      expect.stringMatching(/^Last pull: \d{4}-\d{2}-\d{2}T/),
      "Notes: 1 live, 1 deleted, 0 in the trash",
      "Local changes: 0 waiting, 0 in conflict, 0 to restore",
      "Duplicate paths: pass the passphrase (--key-stdin or DROPITX_PASSPHRASE) to tell",
      "Unsorted notes: pass the passphrase (--key-stdin or DROPITX_PASSPHRASE) to tell",
      "Marks: pass the passphrase (--key-stdin or DROPITX_PASSPHRASE) to tell",
      // The account's bytes: what it uses elsewhere, plus each vault row's container and its fixed 512 bytes.
      `Storage: ${1234 + 512 * 2 + api.state.vaults.get(VAULT_1)!.items.get(itemId(1))!.container!.length} of 5000 bytes used`,
    ]);
    expect(io.hiddenQuestions).toEqual([]);
  });

  it("with a passphrase given it counts the duplicates and the unsorted notes", async () => {
    await api.seal(VAULT_1, note("a.md", "older"), { id: itemId(1) });
    await api.seal(VAULT_1, note("A.md", "newer"), { id: itemId(2) });
    await api.seal(VAULT_1, "# Loose\n", { id: itemId(3), metaName: "loose.md" });
    await vault(["pull"]);
    const { code, out } = await withKey(["status"]);
    expect(code).toBe(0);
    expect(out).toContain("Duplicate paths: 1");
    expect(out).toContain("Unsorted notes: 1");
    expect(out).toContain("Notes: 3 live, 0 deleted");
  });

  it("with a passphrase given it counts each mark", async () => {
    await api.seal(VAULT_1, note("a.md", "older"), { id: itemId(1) });
    await api.seal(VAULT_1, note("A.md", "newer"), { id: itemId(2) });
    await api.seal(VAULT_1, "# Loose\n", { id: itemId(3), metaName: "loose.md" });
    await api.seal(VAULT_1, "---\npath: ideas/x.md\n---\nfile\n", { id: itemId(4) });
    await api.seal(VAULT_1, "---\npath: ideas/x.md/y.md\n---\nfolder\n", { id: itemId(5) });
    await vault(["pull"]);
    const { code, out } = await withKey(["status"]);
    expect(code).toBe(0);
    // In the order the format names them: the rows of section 8, then section 9.
    expect(out).toContain("Marks: no front matter at its start: 1, a path that cannot exist beside another note: 2, the same path as another note: 2, a refused version on the server: 1\n");
    // Without the passphrase the marks are locked, as the duplicates are.
    const locked = await vault(["status"]);
    expect(locked.out).toContain("Marks: pass the passphrase (--key-stdin or DROPITX_PASSPHRASE) to tell\n");
  });

  it("counts no marks as none", async () => {
    await api.seal(VAULT_1, note("a.md"), { id: itemId(1) });
    await vault(["pull"]);
    expect((await withKey(["status"])).out).toContain("Marks: none\n");
  });

  it("counts the marks of section 9, and counts as notes that met another version only the marks that say so", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md", "Second."), { id: itemId(2) });
    // Read here with the passphrase, so the check ran and the text this machine synced is on it.
    await withKey(["pull"]);
    // a.md is edited here, then deleted on another device: the edit brings it back, and the note is marked so.
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    api.tombstone(VAULT_1, itemId(1));
    // b.md is edited here, and changed on another device before the push: the text it had goes to the trash, the edit becomes a conflict copy, and the note is marked for both.
    await stageOffline(itemId(2), 1, note("b.md", "Edited here too."));
    await api.replace(VAULT_1, itemId(2), note("b.md", "Edited elsewhere.", 2), { saveCount: 2 });
    const pushed = await withKey(["push"]);
    expect(pushed.code).toBe(0);
    const { code, out } = await withKey(["status"]);
    expect(code).toBe(0);
    expect(out).toContain("Marks: an earlier text is in the trash: 1, your edit is a conflict copy: 1, edited here after it was deleted on another device: 1\n");
    // Neither note met a version that is not the note: one was put back by an edit made here, the other is the server's text.
    expect(out).not.toContain("met a version on the server");
  });

  it("an unknown vault id leaves nothing behind: the folder this run made for its lock is removed once the lock is released", async () => {
    const unknown = itemId(99);
    const pulled = await withKey(["pull", unknown]);
    expect([pulled.code, errors(pulled.io)[0]]).toEqual([1, `Error: The server does not have vault ${unknown}.`]);
    expect(existsSync(join(env.home(), ".dropitx"))).toBe(false);
  });

  it("a first pull that fails on the network leaves nothing behind either, and a folder that was there before stays whatever fails", async () => {
    process.env.DROPITX_API_URL = await closedPortUrl();
    const offline = await withKey(["pull", itemId(98)]);
    expect(offline.code).toBe(1);
    expect(existsSync(join(env.home(), ".dropitx"))).toBe(false);
    process.env.DROPITX_API_URL = api.stub.url;
    await vault(["pull"]);
    api.setOverride((req) => (req.path.endsWith("/changes") ? { status: 500, json: { detail: "boom" } } : undefined));
    const failed = await withKey(["pull"]);
    expect(failed.code).toBe(1);
    expect(existsSync(join(env.home(), ".dropitx", "vaults", VAULT_1, "state.json"))).toBe(true);
  });

  it("a push that sends a conflict copy says so: in the push that makes it, and in a later push that sends a copy left waiting", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
    // Storage is exactly full: only the copy's create is refused, and the copy waits in the outbox.
    api.state.limits.storageLimitBytes = api.state.limits.storageUsedBytes + 512 + api.state.vaults.get(VAULT_1)!.items.get(itemId(1))!.container!.length;
    const failed = await withKey(["push", VAULT_1]);
    expect([failed.code, outLines(failed.io)]).toEqual([1, ["Still waiting: 1."]]);
    expect(errors(failed.io)[0]).toMatch(/^Error: Storage is full: \d+ of \d+ bytes used\. Nothing was sent\. The note is kept on this machine, and `dropitx vault push` will send it later\.$/);
    api.state.limits.storageLimitBytes = 1024 * 1024 * 1024;
    const later = await withKey(["push", VAULT_1]);
    expect([later.code, outLines(later.io)]).toEqual([0, [expect.stringMatching(/^Pushed the conflict copy \(item [0-9a-f-]{36}, revision 1\)\.$/), "Still waiting: 0."]]);

    // A push that makes the copy and sends it in the same push names the copy once: that line says it is one.
    await stageOffline(itemId(1), 2, note("a.md", "Edited once more."));
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere again.", 3));
    const made = await withKey(["push", VAULT_1]);
    expect([made.code, outLines(made.io)]).toEqual([0, [expect.stringMatching(/^Conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC( 2)?\)\.md \(item [0-9a-f-]{36}\)\.$/), "Still waiting: 0."]]);
  });

  it("a push that fails on the network ends with the kept sentence, whether its pull or its send fails", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    api.setOverride((req) => (req.method === "PUT" ? { status: 0, drop: true } : undefined));
    const sendFails = await withKey(["push", VAULT_1]);
    expect(sendFails.code).toBe(1);
    expect(errors(sendFails.io)).toEqual([expect.stringMatching(/^Error: Network error: .+ The note is kept on this machine, and `dropitx vault push` will send it later\.$/)]);
    api.setOverride((req) => (req.path.endsWith("/changes") ? { status: 0, drop: true } : undefined));
    const pullFails = await withKey(["push", VAULT_1]);
    expect(pullFails.code).toBe(1);
    expect(errors(pullFails.io)).toEqual([expect.stringMatching(/^Error: Network error: .+ The note is kept on this machine, and `dropitx vault push` will send it later\.$/)]);
    expect(outLines((await vault(["status"])).io)).toContain("Local changes: 1 waiting, 0 in conflict, 0 to restore");
  });

  it("pull and status never ask for the passphrase: a vault named by its name is a usage error without a passphrase given, and is resolved with one", async () => {
    await api.addVault({ id: VAULT_2, name: "Second vault" });
    api.state.limits.vaultLimit = 2;
    const pulled = await vault(["pull", "Second vault"]);
    expect([pulled.code, errors(pulled.io)[0]]).toEqual([
      2,
      "Error: To name a vault by its name, pass the passphrase with --key-stdin or DROPITX_PASSPHRASE: `dropitx vault pull` never asks for it. Or name the vault by its id, as `dropitx vault list` shows it.",
    ]);
    expect(pulled.io.hiddenQuestions).toEqual([]);
    const stated = await vault(["status", "Second vault"]);
    expect([stated.code, errors(stated.io)[0]]).toEqual([
      2,
      "Error: To name a vault by its name, pass the passphrase with --key-stdin or DROPITX_PASSPHRASE: `dropitx vault status` never asks for it. Or name the vault by its id, as `dropitx vault list` shows it.",
    ]);
    expect(stated.io.hiddenQuestions).toEqual([]);
    expect(existsSync(join(env.home(), ".dropitx", "vaults", VAULT_2, "state.json"))).toBe(false);
    // With the passphrase given without a prompt, the name is resolved: from stdin, and from the environment.
    const byStdin = await vault(["pull", "Second vault", "--key-stdin"], { stdin: `${PASSPHRASE}\n` });
    expect([byStdin.code, byStdin.io.hiddenQuestions]).toEqual([0, []]);
    expect(byStdin.out).toContain(`Vault ${VAULT_2}: 0 new, 0 changed, 0 deleted (cursor 0).`);
    const byEnv = await withKey(["status", "Second vault"]);
    expect([byEnv.code, byEnv.out.split("\n")[0]]).toEqual([0, `Vault ${VAULT_2}`]);
    // By its id, no passphrase is needed at all.
    const byId = await vault(["status", VAULT_2]);
    expect([byId.code, byId.out.split("\n")[0]]).toEqual([0, `Vault ${VAULT_2}`]);
    // The help of all three says the same (its lines are wrapped at the terminal's width, so they are read as one text).
    for (const command of ["pull", "status", "trash"]) {
      const help = await vault([command, "--help"]);
      expect(help.out.replace(/\s+/g, " "), command).toContain("A vault id, or its exact name with the passphrase given with --key-stdin or DROPITX_PASSPHRASE (this command never asks); left out when the account has one vault");
    }
  });

  it("a conflict copy the server would not take is kept as a note: search lists it with its mark, get prints it, and status counts it", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited there."));
    // Another device holds the item id the copy gets.
    api.setOverride(async (request) => {
      if (request.method !== "PUT" || request.path.endsWith(itemId(1))) return undefined;
      await api.seal(VAULT_1, note("elsewhere.md", "Someone else's note."), { id: request.path.split("/").at(-1)! });
      return undefined;
    });
    const pushed = await withKey(["push", VAULT_1]);
    expect([pushed.code, errors(pushed.io)[0]]).toEqual([1, expect.stringMatching(/^Error: The conflict copy "a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md" was not saved: the server already holds another note under that item\. It is kept on this machine and is not pushed again\.$/)]);
    const listed = outLines((await withKey(["search", ""])).io);
    expect(listed).toHaveLength(3);
    const keptLine = listed.find((line) => line.includes("conflict copy"))!;
    expect(keptLine).toMatch(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md  a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)  \[marked: kept on this machine, not pushed\]$/);
    const keptPath = keptLine.slice(0, keptLine.indexOf("  a (conflict copy"));
    expect((await withKey(["get", keptPath])).out).toMatch(/^---\npath: a \(conflict copy .+ UTC\)\.md\ndx-save-count: 1\ndx-conflict-copy-of: 10000000-0000-4000-8000-000000000001\n---\nEdited here\.\n$/);
    const status = (await withKey(["status"])).out;
    expect(status).toContain("Local changes: 0 waiting, 0 in conflict, 0 to restore, 1 kept, not pushed\n");
    // The note says where our edit went (section 9), and the copy is counted as the kept note it is.
    expect(status).toContain("Marks: your edit is a conflict copy: 1, kept on this machine, not pushed: 1\n");
    api.setOverride(() => undefined);
    expect(outLines((await withKey(["push", VAULT_1])).io)).toEqual(["Nothing to push.", "Still waiting: 0."]);
    // Saving its path again gets the note to the server under that path, as a new note: the kept copy gives way to it.
    const again = join(env.home(), "again.md");
    writeFileSync(again, `---\npath: ${keptPath}\ndx-save-count: 1\n---\nEdited here, and saved again.\n`);
    const saved = await withKey(["put", keptPath, again]);
    expect(saved.code).toBe(0);
    expect(outLines(saved.io)[0]).toMatch(new RegExp("^Saved " + keptPath.replaceAll(/[()]/g, "\\$&") + " \\(item " + ITEM_ANY + ", revision 1\\)\\.$"));
    expect(outLines((await withKey(["search", "saved again"])).io)).toEqual([`${keptPath}  ${keptPath.slice(0, -3)}  5: Edited here, and saved again.`]);
    const after = (await withKey(["status"])).out;
    expect(after).toContain("Local changes: 0 waiting, 0 in conflict, 0 to restore\n");
    // The copy is a synced note now; the note it was an edit of keeps the mark of what happened to that edit.
    expect(after).toContain("Marks: your edit is a conflict copy: 1\n");
  });

  it("counts the local edits that wait to put a deleted note back, among the local changes", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    await stageOffline(itemId(9), 0, note("new.md"));
    api.tombstone(VAULT_1, itemId(1));
    await vault(["pull"]);
    const { out } = await vault(["status"]);
    expect(out).toContain("Local changes: 1 waiting, 0 in conflict, 1 to restore");
  });

  it("when the account cannot be read the storage line is left out", async () => {
    api.setOverride((req) => (req.path === "/api/account" ? { status: 500, json: { detail: "boom" } } : undefined));
    const { code, out } = await vault(["status"]);
    expect(code).toBe(0);
    expect(out).not.toContain("Storage:");
  });

  it("before the first pull it says so", async () => {
    const { code, out } = await vault(["status"]);
    expect(code).toBe(0);
    expect(out).toContain("Last pull: never");
    expect(out).toContain("Cursor: 0");
  });
});

describe("vault put", () => {
  it("saves the file as the note, and get prints it back as it is", async () => {
    const file = join(env.home(), "plan.md");
    const text = note("projects/plan.md", "# Plan\n\nBody.\n");
    writeFileSync(file, text);
    const put = await withKey(["put", "projects/plan.md", file]);
    expect(put.code).toBe(0);
    expect(outLines(put.io)).toHaveLength(1);
    expect(outLines(put.io)[0]).toMatch(new RegExp(`^Saved projects/plan\\.md \\(item ${ITEM_ANY}, revision 1\\)\\.$`));
    const got = await withKey(["get", "projects/plan.md"]);
    expect(got.code).toBe(0);
    // Every save writes its count (the format's dx-save-count); the rest is the file as it was.
    expect(got.io.stdoutBytes().toString("utf8")).toBe("---\npath: projects/plan.md\ndx-save-count: 1\n---\n# Plan\n\nBody.\n\n");
  });

  it("a file without front matter gets the path; a different path in the file is a usage error", async () => {
    const loose = join(env.home(), "loose.md");
    writeFileSync(loose, "# Loose\n\nText.\n");
    const put = await withKey(["put", "ideas/loose.md", loose]);
    expect(put.code).toBe(0);
    const got = await withKey(["get", "ideas/loose.md"]);
    expect(got.out).toBe("---\npath: ideas/loose.md\ndx-save-count: 1\n---\n# Loose\n\nText.\n");

    const other = join(env.home(), "other.md");
    writeFileSync(other, note("elsewhere/other.md"));
    const mismatch = await withKey(["put", "ideas/other.md", other]);
    expect(mismatch.code).toBe(2);
    expect(errors(mismatch.io)[0]).toContain("another path");
  });

  it("a file whose front matter spells the path in another Unicode form is saved under the path given on the command line: the note is there, it reads back, and nothing is in Unsorted/", async () => {
    const composed = "ti\u1EBFng-vi\u1EC7t";
    const decomposed = composed.normalize("NFD");
    expect(decomposed).not.toBe(composed);
    const file = join(env.home(), "plan.md");
    writeFileSync(file, `---\npath: ideas/${decomposed}.md\ntitle: Ghi ch\u00FA\n---\nN\u1ED9i dung.\n`);
    const put = await withKey(["put", VAULT_1, `ideas/${composed}.md`, file]);
    expect(put.code).toBe(0);
    expect(outLines(put.io)[0]).toMatch(new RegExp(`^Saved ideas/${composed}\\.md \\(item ${ITEM_ANY}, revision 1\\)\\.$`));
    expect(outLines((await withKey(["search", VAULT_1, ""])).io)).toEqual([`ideas/${composed}.md  Ghi ch\u00FA`]);
    expect((await withKey(["get", VAULT_1, `ideas/${composed}.md`])).out).toBe(`---\npath: ideas/${composed}.md\ntitle: Ghi ch\u00FA\ndx-save-count: 1\n---\nN\u1ED9i dung.\n`);
  });

  it("a path that is not a valid note path is a usage error before anything is read", async () => {
    const file = join(env.home(), "plan.md");
    writeFileSync(file, note("a.md"));
    const refused = await withKey(["put", VAULT_1, "ideas/what?.md", file]);
    expect([refused.code, errors(refused.io)[0]]).toEqual([2, 'Error: "ideas/what?.md" is not a valid note path: A part of the path has a character that is not allowed in a path.']);
    expect(api.state.vaults.get(VAULT_1)!.items.size).toBe(0);
  });

  it("a path with a character rule 3 of section 5 forbids is a usage error before anything is read, for each one the web refuses since 22 Dec 2026", async () => {
    // What the web files under Unsorted/ and marks, the CLI must not save under that path at all.
    for (const cp of [0x180f, 0x17b4, 0x17b5, 0x2800, 0xfff0, 0xfff8]) {
      const path = `notes/a${String.fromCodePoint(cp)}b.md`;
      const refused = await withKey(["put", VAULT_1, path, "-"], note("a.md"));
      expect([refused.code, errors(refused.io)[0]], `U+${cp.toString(16)}`).toEqual([2, `Error: "${path}" is not a valid note path: A part of the path has a character that is not allowed in it (a control, format or invisible one).`]);
    }
    expect(api.state.vaults.get(VAULT_1)!.items.size).toBe(0);
  });

  it("a first put on a machine that never pulled, for a path the server has: the sentence says that, not that the note changed", async () => {
    await api.seal(VAULT_1, note("ideas/plan.md", "From the server."), { id: itemId(1) });
    const file = join(env.home(), "plan.md");
    writeFileSync(file, note("ideas/plan.md", "Written here."));
    const put = await withKey(["put", VAULT_1, "ideas/plan.md", file]);
    expect(put.code).toBe(0);
    expect(outLines(put.io)).toEqual([
      expect.stringMatching(
        new RegExp("^A note with this path is already on the server \\(this machine had not pulled it\\)\\. Your text is saved as a conflict copy: ideas/plan \\(conflict copy \\d{4}-\\d{2}-\\d{2} \\d{6} UTC\\)\\.md \\(item " + ITEM_ANY + "\\)\\.$"),
      ),
    ]);
    expect([...api.state.vaults.get(VAULT_1)!.items.values()].filter((item) => !item.deleted)).toHaveLength(2);
  });

  it("an edit that meets a change on the server is still said that way", async () => {
    await api.seal(VAULT_1, note("ideas/plan.md", "From the server."), { id: itemId(1) });
    await vault(["pull"]);
    await api.replace(VAULT_1, itemId(1), note("ideas/plan.md", "Edited elsewhere.", 2));
    const file = join(env.home(), "plan.md");
    writeFileSync(file, note("ideas/plan.md", "Written here.", 2));
    const put = await withKey(["put", VAULT_1, "ideas/plan.md", file]);
    expect(put.code).toBe(0);
    expect(outLines(put.io)[0]).toMatch(/^The note changed on the server\. Your text is saved as a conflict copy: ideas\/plan \(conflict copy /);
  });

  it("reads the note from stdin with -, and with --key-stdin it needs a file", async () => {
    const piped = await withKey(["put", "stdin.md", "-"], note("stdin.md", "From a pipe."));
    expect(piped.code).toBe(0);
    const keyStdin = await vault(["put", "stdin.md", "-", "--key-stdin"], { stdin: `${PASSPHRASE}\n` });
    expect(keyStdin.code).toBe(2);
    expect(errors(keyStdin.io)[0]).toContain("--key-stdin");
  });

  it("a path that is not a valid note path is a usage error that says why", async () => {
    for (const bad of ["/leading.md", "notes/plan.markdown", "aux.md", "a//b.md"]) {
      const result = await withKey(["put", bad, "-"], note("x.md"));
      expect(result.code, bad).toBe(2);
      expect(errors(result.io)[0], bad).toContain("Error:");
    }
  });

  it("a note changed on the server: the text is saved as a conflict copy and the command says where", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere."));
    const put = await withKey(["put", "a.md", "-"], note("a.md", "Edited here."));
    expect(put.code).toBe(0);
    const lines = outLines(put.io);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^The note changed on the server\. Your text is saved as a conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}\)\.$/);
  });

  it("a note deleted on another device since the last pull: the save puts it back, and the command says so", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    api.tombstone(VAULT_1, itemId(1));
    const put = await withKey(["put", "a.md", "-"], note("a.md", "Edited here."));
    expect(put.code).toBe(0);
    expect(outLines(put.io)).toEqual([`The note was deleted on another device; your edit brings it back: a.md (item ${itemId(1)}, revision 3).`]);
    expect([...api.state.vaults.get(VAULT_1)!.items.values()].filter((item) => !item.deleted)).toHaveLength(1);
  });

  it("a note deleted on another device since the last pull, with another live note at its path after case folding: the save puts it back at the next free path, and names it", async () => {
    // Two notes whose paths differ in case only. The later one is the note of the path on this device, so the save edits it.
    await api.seal(VAULT_1, note("A.md", "The twin."), { id: itemId(2) });
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await vault(["pull"]);
    api.tombstone(VAULT_1, itemId(1));
    const put = await withKey(["put", "a.md", "-"], note("a.md", "Edited here."));
    expect(put.code).toBe(0);
    expect(outLines(put.io)).toEqual([`The note was deleted on another device; your edit brings it back: a 2.md (item ${itemId(1)}, revision 3).`]);
    expect((await withKey(["get", "a 2.md"])).out).toBe("---\npath: a 2.md\ndx-save-count: 2\n---\nEdited here.\n");
    expect((await withKey(["get", "A.md"])).out).toBe(note("A.md", "The twin."));
  });

  it("a refused version of another note, met when the save is pushed, goes back with the save and is said after it", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md", "First."), { id: itemId(2) });
    await withKey(["get", "a.md"]);
    // After this machine's last pull, the server loses b.md's version: what it holds now cannot be read.
    await api.replace(VAULT_1, itemId(2), "---\npath: b.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
    const put = await withKey(["put", "a.md", "-"], note("a.md", "Edited here."));
    expect(put.code).toBe(0);
    expect(outLines(put.io)).toEqual([`Saved a.md (item ${itemId(1)}, revision 2).`, "The server had a version of b.md that could not be read; your version was saved again as revision 3."]);
    // The save of a.md is based on revision 1; the push-back of b.md on the refused version's revision 2.
    expect(pushes()).toEqual(["1", "2"]);
    expect((await withKey(["get", "b.md"])).out).toBe(note("b.md", "First.", 2));
  });

  it("a note changed on another device on other lines: a conflict copy too, and the command says so", async () => {
    await api.seal(VAULT_1, note("a.md", "one\ntwo\nthree\n"), { id: itemId(1) });
    expect((await withKey(["get", "a.md"])).code).toBe(0);
    await api.replace(VAULT_1, itemId(1), note("a.md", "one\ntwo\nTHREE\n"));
    // The file was edited from the version this machine read.
    const put = await withKey(["put", "a.md", "-"], note("a.md", "ONE\ntwo\nthree\n"));
    expect(put.code).toBe(0);
    expect(outLines(put.io)).toEqual([expect.stringMatching(/^The note changed on the server\. Your text is saved as a conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}\)\.$/)]);
    // The server's note stays as it was, and the copy is a second note.
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "one\ntwo\nTHREE\n", 2));
    expect([...api.state.vaults.get(VAULT_1)!.items.values()].filter((item) => !item.deleted)).toHaveLength(2);
  });

  it("the same line changed on both devices: a conflict copy, as before", async () => {
    await api.seal(VAULT_1, note("a.md", "one\ntwo\nthree\n"), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    await api.replace(VAULT_1, itemId(1), note("a.md", "1\ntwo\nthree\n"));
    const put = await withKey(["put", "a.md", "-"], note("a.md", "ONE\ntwo\nthree\n"));
    expect(put.code).toBe(0);
    expect(outLines(put.io)[0]).toMatch(/^The note changed on the server\. Your text is saved as a conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}\)\.$/);
  });

  it("two saves of one new note in a row are one item, not a conflict with itself", async () => {
    expect((await withKey(["put", "fresh.md", "-"], note("fresh.md", "one"))).code).toBe(0);
    const second = await withKey(["put", "fresh.md", "-"], note("fresh.md", "two"));
    expect(second.code).toBe(0);
    expect(outLines(second.io)).toHaveLength(1);
    expect(outLines(second.io)[0]).toMatch(new RegExp(`^Saved fresh\\.md \\(item ${ITEM_ANY}, revision 2\\)\\.$`));
    expect([...api.state.vaults.get(VAULT_1)!.items.values()].map((item) => [item.revision, item.deleted])).toEqual([[2, false]]);
  });

  it("a path cannot be both a file and a folder: not beside a live note that is one or the other", async () => {
    expect((await withKey(["put", "a.md", "-"], note("a.md"))).code).toBe(0);
    const under = await withKey(["put", "a.md/b.md", "-"], note("a.md/b.md"));
    expect(under.code).toBe(2);
    expect(errors(under.io)[0]).toContain("both a file and a folder");
    expect((await withKey(["put", "folder/note.md", "-"], note("folder/note.md"))).code).toBe(0);
    // The other way round: a note cannot be a folder of a live note either.
    expect((await withKey(["put", "x.md/y.md", "-"], note("x.md/y.md"))).code).toBe(0);
    const over = await withKey(["put", "X.md", "-"], note("x.md", "a file where a folder is"));
    expect(over.code).toBe(2);
    expect(errors(over.io)[0]).toContain("x.md/y.md");
    // Replacing the note itself is not a collision.
    expect((await withKey(["put", "a.md", "-"], note("a.md", "again"))).code).toBe(0);
    expect([...api.state.vaults.get(VAULT_1)!.items.values()].filter((item) => !item.deleted)).toHaveLength(3);
  });

  it("a file that is not UTF-8 is refused", async () => {
    const file = join(env.home(), "binary.md");
    writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    const result = await withKey(["put", "bin.md", file]);
    expect(result.code).toBe(1);
    expect(errors(result.io)[0]).toContain("UTF-8");
  });
});

describe("vault trash", () => {
  /** Puts one note in the trash: it is read here, then deleted on another device, and that is pulled. Answers the day the copy came to the trash on this machine. */
  async function trashed(): Promise<string> {
    await api.seal(VAULT_1, note("a.md", "Gone."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    api.tombstone(VAULT_1, itemId(1));
    await vault(["pull"]);
    return new VaultCache(VAULT_1).trash(itemId(1))!.cameAt;
  }
  const lockedPaths = "Paths are locked: pass the passphrase with --key-stdin, or set DROPITX_PASSPHRASE, to show them.";

  it("lists each copy with its id and the day it came to the trash, and its path when a passphrase is given; without one it says the paths are locked", async () => {
    const cameAt = await trashed();
    const locked = await vault(["trash"]);
    expect(locked.code).toBe(0);
    expect(outLines(locked.io)).toEqual([`${itemId(1)}  ${cameAt}`, lockedPaths]);
    const open = await withKey(["trash"]);
    expect(outLines(open.io)).toEqual([`${itemId(1)}  ${cameAt}  a.md`]);
  });

  it("lists a copy of an earlier text too and says it is one; restore brings that text back as a conflict copy, since the note has another text now", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    // Another device saves the note, and this machine pulls it: the text it had goes to the trash (section 9).
    await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 2), { saveCount: 2 });
    await withKey(["pull"]);
    const cameAt = new VaultCache(VAULT_1).trashCopies(itemId(1))[0]!.cameAt;
    const listed = await withKey(["trash"]);
    expect(outLines(listed.io)).toEqual([`${itemId(1)}  ${cameAt}  a.md  (an earlier text)`]);
    // Every trash copy can be brought back, and bringing one back never replaces a live text.
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect([restored.code, outLines(restored.io)]).toEqual([
      0,
      [expect.stringMatching(/^The note has another text now \(it changed on another device\), so the trash copy is saved as a conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}, revision 1\)\.$/)],
    ]);
    expect((await withKey(["get", "a.md"])).out).toBe("---\npath: a.md\ndx-save-count: 2\n---\nSecond.\n");
  });

  it("a file of the trash that is not a copy stops nothing: the change from the server is still taken, and one warning says so", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    mkdirSync(join(vaultDir(VAULT_1), "trash"), { recursive: true });
    writeFileSync(join(vaultDir(VAULT_1), "trash", ".DS_Store"), "");
    // Another device saves the note: its copy of the text this machine had is written first, with the file that is not a copy skipped.
    await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 2), { saveCount: 2 });
    const pulled = await withKey(["pull"]);
    expect([pulled.code, errLines(pulled.io).filter((line) => line.startsWith("Warning"))]).toEqual([0, [expect.stringContaining("not a copy")]]);
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "Second.", 2));
    expect(errors((await withKey(["search", ""])).io).filter((line) => line.startsWith("Error"))).toEqual([]);
  });

  it("with several copies of an item, one line says how many the trash keeps, until when, and that only one copy is brought back", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    // Two other devices save the note in turn: the trash keeps the copies of "First." and "Second.".
    await api.replace(VAULT_1, itemId(1), note("a.md", "Second.", 2), { saveCount: 2 });
    await withKey(["pull"]);
    await api.replace(VAULT_1, itemId(1), note("a.md", "Third.", 3), { saveCount: 3 });
    await withKey(["pull"]);
    expect(new VaultCache(VAULT_1).trashCopies(itemId(1))).toHaveLength(2);
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(0);
    const until = new Date(Date.parse(new VaultCache(VAULT_1).trashCopies(itemId(1))[1]!.cameAt) + TRASH_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(outLines(restored.io)).toEqual([
      expect.stringMatching(/^The note has another text now \(it changed on another device\), so the trash copy is saved as a conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}, revision 1\)\.$/),
      `The trash keeps 2 copies of this item, and the last of them leaves the trash on ${until}: this command brings back one copy of the item (the copy of the delete, else the last that came), and no command brings an earlier copy back.`,
    ]);
    // The copy of "First." is in no note and can be brought back by no command.
    expect((await withKey(["search", ""])).out).not.toContain("First.");
  });

  it("a trash entry whose container is not a note's is listed as one that cannot be opened, and restore leaves it in the trash", async () => {
    // A cache made before the check looked at the meta of a container: this one was accepted, and the note was deleted since.
    await api.seal(VAULT_1, note("a.md", "Plain."), { id: itemId(1), meta: { mime: "text/plain" } });
    await vault(["pull"]);
    const cache = new VaultCache(VAULT_1);
    const held = cache.item(itemId(1));
    if (held?.kind !== "live") throw new Error("the item was not pulled");
    cache.saveAccepted(held.item);
    api.tombstone(VAULT_1, itemId(1));
    await vault(["pull"]);
    const listed = await withKey(["trash"]);
    expect(outLines(listed.io)).toEqual([expect.stringMatching(new RegExp(`^${itemId(1)}  \\S+  \\(cannot be opened\\)$`))]);
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect([restored.code, errors(restored.io)]).toEqual([1, ["Error: The trashed copy of the note cannot be opened, so it was not brought back. The note stays in the trash: run `dropitx vault restore` again later."]]);
    expect(pushes()).toEqual([]);
  });

  it("the day a copy came is this machine's own: a time of delete from the server that holds a control character is not shown, and nothing that can steer the terminal reaches stdout", async () => {
    await api.seal(VAULT_1, note("a.md", "Gone."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    api.tombstone(VAULT_1, itemId(1));
    // A server's time that V8's date parser accepts, with a vertical tab at its end.
    api.state.vaults.get(VAULT_1)!.items.get(itemId(1))!.updatedAt = "Dec 17 2026\u000b";
    await vault(["pull"]);
    const listed = await withKey(["trash"]);
    const cameAt = new VaultCache(VAULT_1).trash(itemId(1))!.cameAt;
    expect(outLines(listed.io)).toEqual([`${itemId(1)}  ${cameAt}  a.md`]);
    expect(cameAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(listed.out).not.toContain("\u000b");
  });

  it("a refused version of a deleted note is ignored: nothing is sent, the entry stays, and status counts the version on the server that is not the note", async () => {
    await trashed();
    // The server holds a live version of the item again, one that cannot be read: its save count is 0, which is not the form.
    await api.restore(VAULT_1, itemId(1), note("a.md", "Bad version.", 0), { saveCount: 0 });
    await vault(["pull"]);
    const { out } = await withKey(["status"]);
    expect(out).toContain("1 note met a version on the server that is not the note; none pushed back.");
    expect(pushes()).toEqual([]);
    expect(outLines((await vault(["trash"])).io)).toHaveLength(2);
  });

  it("an empty trash prints nothing, with or without a passphrase, and never asks", async () => {
    for (const io of [(await vault(["trash"])).io, (await withKey(["trash"])).io]) {
      expect(outLines(io)).toEqual([]);
      expect(io.hiddenQuestions).toEqual([]);
    }
  });

  it("status shows how many notes are in the trash", async () => {
    await trashed();
    const { out } = await vault(["status"]);
    expect(out).toContain("Notes: 0 live, 1 deleted, 1 in the trash");
  });
});

describe("a full trash (section 9: at most 1,000 copies and 1 GiB)", () => {
  /** A copy of a text some note had earlier, as a vault in use for a month holds many. */
  const earlierText = (n: number): VaultItem => ({ id: itemId(900), revision: 1, seq: n + 1, deleted: false, enc_version: 1, size_bytes: 300, created_at: "c", updated_at: "u", dek_wrapped: "A".repeat(80), blob: Buffer.from(`an earlier text, number ${n}`).toString("base64") });
  /** Fills the trash of the vault to its bound. */
  function fillTrash(): void {
    const cache = new VaultCache(VAULT_1);
    for (let n = 0; n < TRASH_MAX_COPIES; n++) expect(cache.addTrashCopy(earlierText(n), "replaced", new Date("2026-12-17T14:00:00Z"), { bounds: false }), `copy ${n}`).toBe("written");
  }
  /** Reads one note here (a pull and a check), fills the trash, and has another device save that note. */
  async function changedWithAFullTrash(): Promise<void> {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    fillTrash();
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere.", 2), { saveCount: 2 });
  }
  const full = 'The trash of this vault is full, so the change of "a.md" on the server was not taken: nothing was copied and nothing was sent for it. The note keeps its text and its edit stays on this device and goes out with a later run, once the trash has room: a copy leaves it 30 days after it came.';
  /** The same sentence without the passphrase, where a path is locked: the note is named by its item. */
  const fullById = full.replace('"a.md"', `item ${itemId(1)}`);

  it("a push copies nothing and sends nothing for a note whose earlier text could not be copied; the other notes still go, and the command exits 1 and names the note", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md", "First."), { id: itemId(2) });
    await withKey(["get", "a.md"]);
    fillTrash();
    await stageOffline(itemId(1), 1, note("a.md", "Edited here."));
    await stageOffline(itemId(2), 1, note("b.md", "Edited here too."));
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere.", 2), { saveCount: 2 });
    const pushed = await withKey(["push"]);
    // A command exits 0 only when it did all it was asked: a script that reads the exit code must not believe that every note was pushed.
    expect([pushed.code, outLines(pushed.io), errors(pushed.io)]).toEqual([1, [`Pushed item ${itemId(2)} (revision 2).`, "Still waiting: 1."], [`Error: ${full}`]]);
    // The note keeps its text, and the edit waits as it was.
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "First."));
    expect(new VaultCache(VAULT_1).state().outbox.map((entry) => [entry.id, entry.state])).toEqual([[itemId(1), "conflict"]]);
  }, 60_000);

  it("a pull with the passphrase exits 1 and names the note whose change was not taken; reading a note still works, with a warning", async () => {
    await changedWithAFullTrash();
    const pulled = await withKey(["pull"]);
    expect([pulled.code, errors(pulled.io)]).toEqual([1, [`Error: ${full}`]]);
    // Reading is not syncing: the note is read with the text it had, and a warning on stderr says it is behind.
    const read = await withKey(["get", "a.md"]);
    expect([read.code, read.out, errLines(read.io)]).toEqual([0, note("a.md", "First."), [`Warning: ${full}`]]);
  }, 30_000);

  it("a push says the note the trash leaves behind and exits 1, even when nothing of its own waits", async () => {
    await changedWithAFullTrash();
    // The change of a.md is refused once: the note keeps its text and is marked.
    await withKey(["pull"]);
    // A later push has nothing of its own to send. The note is still behind, so the command did not do all a push is for: it exits 1 and names the note.
    const pushed = await withKey(["push"]);
    expect([pushed.code, outLines(pushed.io), errors(pushed.io)]).toEqual([1, ["Nothing to push.", "Still waiting: 0."], [`Error: ${full}`]]);
  }, 30_000);

  it("a put of another note saves and sends it, and still exits 1 naming the note the trash leaves behind", async () => {
    await changedWithAFullTrash();
    await withKey(["pull"]);
    const saved = await withKey(["put", "b.md", "-"], note("b.md"));
    expect(saved.code).toBe(1);
    expect(outLines(saved.io)).toEqual([expect.stringMatching(new RegExp(`^Saved b\\.md \\(item ${ITEM_ANY}, revision 1\\)\\.$`))]);
    expect(errors(saved.io)).toEqual([`Error: ${full}`]);
  }, 30_000);

  it("a restore brings the copy back, and still exits 1 naming the note the trash leaves behind", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    fillTrash();
    await api.replace(VAULT_1, itemId(1), note("a.md", "Edited elsewhere.", 2), { saveCount: 2 });
    // The copy to bring back: a second note deleted on the server while the trash is full — the copy a delete leaves is written all the same.
    await api.seal(VAULT_1, note("b.md", "Later gone."), { id: itemId(2) });
    await withKey(["get", "b.md"]);
    api.tombstone(VAULT_1, itemId(2));
    await withKey(["pull"]);
    // The restore brings its own copy back, but one note of the vault is still behind: the command did not leave every note in step, so it exits 1 and names it.
    const restored = await withKey(["restore", VAULT_1, itemId(2)]);
    expect(restored.code).toBe(1);
    expect(outLines(restored.io)).toEqual([`The note is back: b.md (item ${itemId(2)}, revision 3).`]);
    expect(errors(restored.io)).toEqual([`Error: ${full}`]);
  }, 30_000);

  it("status says so with or without the passphrase, and counts the copies in the trash", async () => {
    await changedWithAFullTrash();
    // Without the passphrase nothing is looked at: status can say only what a command with the key found.
    await withKey(["pull"]);
    const locked = await vault(["status"]);
    expect([locked.code, outLines(locked.io)]).toEqual([0, expect.arrayContaining(["Notes: 1 live, 0 deleted, 1000 in the trash", fullById])]);
    const open = await withKey(["status"]);
    expect([open.code, outLines(open.io)]).toEqual([0, expect.arrayContaining([full, "Marks: the trash is full, so a change from the server was not taken: 1"])]);
  }, 30_000);
});

describe("a link at trash/ itself", () => {
  /** What a folder holds, name and size: the same list after a command says nothing in it changed. */
  function snapshotOf(root: string): string[] {
    const walk = (dir: string, prefix: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        const rel = prefix === "" ? name : `${prefix}/${name}`;
        if (lstatSync(path).isSymbolicLink()) return [`${rel} (a link)`];
        if (statSync(path).isDirectory()) return walk(path, rel);
        return [`${rel} ${readFileSync(path).length}`];
      });
    return walk(root, "").sort();
  }

  it("every command that touches the trash refuses it with the one sentence, and nothing in the folder it points at is read, written or deleted", async () => {
    await api.seal(VAULT_1, note("a.md", "First."), { id: itemId(1) });
    await api.seal(VAULT_1, note("b.md", "Other."), { id: itemId(2) });
    await withKey(["get", "a.md"]);
    // The folder the link points at, outside the vault: a well-formed copy of another note, and files of its own.
    const outside = join(vaultDir(VAULT_1), "..", "outside-the-vault");
    const acceptedB = new VaultCache(VAULT_1).accepted(itemId(2))!;
    mkdirSync(join(outside, itemId(2)), { recursive: true });
    writeFileSync(join(outside, itemId(2), `${containerSha256(acceptedB)}.json`), JSON.stringify({ item: acceptedB, came_at: new Date().toISOString(), why: "replaced" }));
    writeFileSync(join(outside, "junk.json"), "not a copy");
    writeFileSync(join(outside, "keep-me.txt"), "OUTSIDE-ORIGINAL");
    const trashLink = join(vaultDir(VAULT_1), "trash");
    symlinkSync(outside, trashLink);
    const before = snapshotOf(outside);
    const commands: { args: string[]; stdin?: string }[] = [
      { args: ["pull"] },
      { args: ["trash"] },
      { args: ["status"] },
      { args: ["get", "a.md"] },
      { args: ["search", ""] },
      { args: ["backlinks", "a.md"] },
      { args: ["push"] },
      { args: ["put", "b.md", "-"], stdin: note("b.md") },
      { args: ["restore", VAULT_1, itemId(2)] },
    ];
    for (const { args, stdin } of commands) {
      const one = await withKey(args, stdin);
      expect(one.code, `exit code of ${args.join(" ")}`).toBe(1);
      expect(errors(one.io), `stderr of ${args.join(" ")}`).toEqual([expect.stringContaining("is a symbolic link, so nothing was read through it and nothing was written over it")]);
      expect(snapshotOf(outside), `the folder outside after ${args.join(" ")}`).toEqual(before);
    }
    expect(lstatSync(trashLink).isSymbolicLink()).toBe(true);
  }, 30_000);
});

describe("vault restore", () => {
  /** Puts one note in the trash, as `vault trash` tests do. */
  async function trashed(): Promise<void> {
    await api.seal(VAULT_1, note("a.md", "Gone."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    api.tombstone(VAULT_1, itemId(1));
    await vault(["pull"]);
  }

  it("brings the note back under its own id and path and says so; the trash copy stays in the trash", async () => {
    await trashed();
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(0);
    expect(outLines(restored.io)).toEqual([`The note is back: a.md (item ${itemId(1)}, revision 3).`]);
    expect(pushes()).toEqual(["2"]);
    // A trash copy that comes back stays in the trash for the rest of its 30 days (section 9, "Deletes").
    expect(outLines((await vault(["trash"])).io)).toHaveLength(2);
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "Gone.", 2));
  });

  it("the note changed on the server after its delete: it is not brought back, the entry stays, and the command says so with the revision", async () => {
    await trashed();
    // Another device puts the note back before this command's push arrives.
    api.setOverride(async (request) => {
      if (request.method === "PUT") await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
      return undefined;
    });
    const restore = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restore.code).toBe(1);
    expect(errors(restore.io)).toEqual(["Error: The note changed on the server after it was deleted (now revision 3), so it was not brought back. It stays in the trash."]);
    expect(outLines((await vault(["trash"])).io)).toHaveLength(2);
  });

  it("when the note is back already, because another device brought it back, the trash copy becomes a conflict copy, and the command says so", async () => {
    await trashed();
    await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(0);
    expect(outLines(restored.io)).toEqual([expect.stringMatching(/^The note is back already \(another device brought it back\), so the trash copy is saved as a conflict copy: a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md \(item [0-9a-f-]{36}, revision 1\)\.$/)]);
    // The note is the other device's; the old text is a note of its own; the trash copy stays for the rest of its 30 days.
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "Back elsewhere.", 2));
    expect(outLines((await withKey(["search", "Gone"])).io)).toEqual([expect.stringMatching(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)\.md  a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)  \d+: Gone\.$/)]);
    expect(outLines((await vault(["trash"])).io)).toHaveLength(2);
    expect(pushes()).toEqual(["0"]);
  });

  it("when the note is back already with the same text as the trash copy, nothing is brought back, the copy stays in the trash, and the command says so", async () => {
    await trashed();
    // Another device brought the note back with the same text, in another container.
    await api.restore(VAULT_1, itemId(1), note("a.md", "Gone.", 2), { saveCount: 2 });
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(0);
    expect(outLines(restored.io)).toEqual(["The note is back already, and it has the same text as the trash copy: there is nothing to bring back. The copy stays in the trash for its 30 days."]);
    expect(pushes()).toEqual([]);
    expect(outLines((await vault(["trash"])).io)).toHaveLength(2);
  });

  it("when the server refuses the copy of the trash copy with a sentence of its own, that sentence is printed with a format character as a visible escape, never as it came", async () => {
    await trashed();
    await api.restore(VAULT_1, itemId(1), note("a.md", "Back elsewhere."));
    // The create of the copy is refused with what the server says, and the server's sentence carries a right-to-left override.
    api.setOverride((req) => (req.method === "PUT" ? { status: 500, json: { detail: "Storage is full\u202E, nothing was stored" } } : undefined));
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(1);
    expect(restored.out).not.toContain("\u202E");
    expect(errors(restored.io)).toEqual([expect.stringContaining("Storage is full\\u{202E}, nothing was stored")]);
  });

  it("a restore whose path another live note has gets the next free path, and the command names it", async () => {
    await trashed();
    // After the delete, another note was made at that path, and this device pulled it.
    await api.seal(VAULT_1, note("a.md", "New at the path."), { id: itemId(2) });
    await vault(["pull"]);
    const restored = await withKey(["restore", VAULT_1, itemId(1)]);
    expect(restored.code).toBe(0);
    expect(outLines(restored.io)).toEqual([`The note is back: a 2.md (item ${itemId(1)}, revision 3).`]);
    expect((await withKey(["get", "a 2.md"])).out).toBe("---\npath: a 2.md\ndx-save-count: 2\n---\nGone.\n");
    expect((await withKey(["get", "a.md"])).out).toBe(note("a.md", "New at the path."));
  });

  it("an id that is not in the trash is exit 1; one that is not an item id is a usage error; nothing is sent either way", async () => {
    const missing = await withKey(["restore", VAULT_1, itemId(9)]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`Item ${itemId(9)} is not in the trash`);
    const bad = await withKey(["restore", VAULT_1, "not-an-id"]);
    expect(bad.code).toBe(2);
    expect(pushes()).toEqual([]);
  });

  it("with one argument, or none, it is a usage error in this package's words: restore needs the vault and the id", async () => {
    for (const args of [[itemId(1)], []]) {
      const short = await withKey(["restore", ...args]);
      expect([short.code, errLines(short.io), outLines(short.io)], JSON.stringify(args)).toEqual([2, ["Error: restore needs the vault and the id: `dropitx vault restore <vault> <id>`."], []]);
      expect(short.io.hiddenQuestions).toEqual([]);
    }
    expect(pushes()).toEqual([]);
  });

  it("asks for the passphrase, hidden, when no other source gives it", async () => {
    await trashed();
    const { code, io } = await vault(["restore", VAULT_1, itemId(1)], { hidden: [PASSPHRASE] });
    expect(code).toBe(0);
    expect(io.hiddenQuestions).toEqual(["Account passphrase: "]);
  });
});

describe("vault get", () => {
  it("prints the stored text as it is, on stdout and nothing else; a missing path is exit 1", async () => {
    await api.seal(VAULT_1, "---\npath: a.md\ndx-save-count: 1\ntitle: A\n---\nLine\u0007with\u001b[31m controls.\n", { id: itemId(1) });
    const got = await withKey(["get", "a.md"]);
    expect(got.code).toBe(0);
    expect(got.io.stdoutBytes().toString("utf8")).toBe("---\npath: a.md\ndx-save-count: 1\ntitle: A\n---\nLine\u0007with\u001b[31m controls.\n");
    expect(got.err).toBe("");
    const missing = await withKey(["get", "missing.md"]);
    expect(missing.code).toBe(1);
    expect(errors(missing.io)[0]).toContain("No note");
  });

  it("when the pull fails on the network it answers from the local copy and says so on stderr", async () => {
    await api.seal(VAULT_1, note("a.md", "Local copy."), { id: itemId(1) });
    await withKey(["get", "a.md"]);
    // The changes route goes away; the account key can still be fetched, as a fresh process must.
    api.setOverride((req) => (req.path.endsWith("/changes") ? { status: 0, drop: true } : undefined));
    const offline = await withKey(["get", "a.md"]);
    expect(offline.code).toBe(0);
    expect(offline.out).toBe(note("a.md", "Local copy."));
    expect(offline.err).toContain("could not be reached");
  });
});

describe("vault search", () => {
  const PLAN = "---\npath: projects/plan.md\ndx-save-count: 1\ntitle: Alpha plan\ntags: [work]\n---\nFirst line.\n\nSee [[Risks]].\n\nStatus: #wip\n";
  const RISKS = "---\npath: risks.md\ndx-save-count: 1\ntitle: Risks\n---\nRisk one.\n[[plan]]\n";
  /** The line a piece of a note's stored text is on, counted from the start of that text as `get` prints it. */
  const lineOf = (text: string, needle: string): number => text.slice(0, text.indexOf(needle)).split("\n").length;

  beforeEach(async () => {
    await api.seal(VAULT_1, PLAN, { id: itemId(1) });
    await api.seal(VAULT_1, RISKS, { id: itemId(2) });
    await api.seal(VAULT_1, "---\npath: loose.md\ntitle: NUL\u0000here\n---\nloose body\n", { id: itemId(3) });
    await api.seal(VAULT_1, "---\npath: swerved.md\ntitle: Left\u200Eright\u202E\n---\nswerved body\n", { id: itemId(4) });
    await vault(["pull"]);
  });

  it("one line per hit: the path, the title, the line number and the line", async () => {
    const { code, out } = await withKey(["search", "risk"]);
    expect(code).toBe(0);
    expect(out.split("\n").filter((line) => line !== "")).toEqual([
      `projects/plan.md  Alpha plan  ${lineOf(PLAN, "See [[Risks]].")}: See [[Risks]].`,
      "risks.md  Risks  [title] Risks",
      "risks.md  Risks  [path] risks.md",
      `risks.md  Risks  ${lineOf(RISKS, "Risk one.")}: Risk one.`,
    ]);
  });

  it("a marked note shows its mark, in words, on its first line", async () => {
    // Two live notes with one path, and one without front matter.
    await api.seal(VAULT_1, "---\npath: dup.md\n---\nolder\n", { id: itemId(5) });
    await api.seal(VAULT_1, "---\npath: DUP.md\n---\nnewer\n", { id: itemId(6) });
    await api.seal(VAULT_1, "# Loose body\n", { id: itemId(7), metaName: "loose.md" });
    const all = await withKey(["search", ""]);
    expect(outLines(all.io)).toEqual([
      "DUP.md  DUP  [marked: the same path as another note]",
      // The note whose title has a control character has no mark: a title that is not valid is no mark (section 8).
      "loose.md  loose",
      "projects/plan.md  Alpha plan",
      "risks.md  Risks",
      "swerved.md  swerved",
      // A note without front matter has no save count, so the server's version is refused and kept aside: two marks.
      `Unsorted/${itemId(7)}.md  ${itemId(7)}  [marked: no front matter at its start; a refused version on the server]`,
    ]);
    // With matches, the mark is on the note's first line only.
    const found = await withKey(["search", "# Loose body"]);
    expect(outLines(found.io)).toEqual([`Unsorted/${itemId(7)}.md  ${itemId(7)}  [marked: no front matter at its start; a refused version on the server]  1: # Loose body`]);
  });

  it("a note from the server with a property key over 200 code points is marked, and its key and value are kept", async () => {
    const key = "k".repeat(201);
    await api.seal(VAULT_1, `---\npath: ideas/plan.md\ndx-save-count: 1\n${key}: hello\n---\nUnique body.\n`, { id: itemId(1) });
    const found = await withKey(["search", "Unique body"]);
    expect(outLines(found.io)).toEqual(["ideas/plan.md  plan  [marked: a property key over 200 code points]  6: Unique body."]);
    const status = await withKey(["status"]);
    expect(status.out).toContain("Marks: a property key over 200 code points: 1");
    const read = await withKey(["get", "ideas/plan.md"]);
    // Nothing is changed in the text: the note is marked, not repaired.
    expect(read.out).toContain(`${key}: hello\n`);
  });

  it("an empty query lists every note: a control character never reaches the terminal, and a format character is a visible escape", async () => {
    const { code, out } = await withKey(["search", ""]);
    expect(code).toBe(0);
    // A title with a control or a format character is not a valid title: the file name is shown.
    const lines = out.split("\n").filter((line) => line !== "");
    expect(lines).toEqual(["loose.md  loose", "projects/plan.md  Alpha plan", "risks.md  Risks", "swerved.md  swerved"]);
    expect(out).not.toContain("\u0000");
    // In a line of the body, where the text is the user's, a format character is shown as an escape.
    await api.seal(VAULT_1, "---\npath: hidden.md\ndx-save-count: 1\n---\nBuy now\u202E: hidden\u200B ad\n", { id: itemId(5) });
    const found = await withKey(["search", "buy now"]);
    expect(outLines(found.io)).toEqual(["hidden.md  hidden  5: Buy now\\u{202E}: hidden\\u{200B} ad"]);
    expect(found.out).not.toContain("\u202E");
    expect(found.out).not.toContain("\u200B");
  });

  it("a tag filter and a limit", async () => {
    const tagged = await withKey(["search", "", "--tag", "work"]);
    expect(outLines(tagged.io)).toEqual(["projects/plan.md  Alpha plan"]);
    const limited = await withKey(["search", "", "--limit", "2"]);
    expect(outLines(limited.io)).toEqual(["loose.md  loose", "projects/plan.md  Alpha plan"]);
    const none = await withKey(["search", "", "--tag", "nope"]);
    expect(none.code).toBe(0);
    expect(outLines(none.io)).toEqual([]);
  });

  it("a note with 1,100 body tags is found by its 100th, 150th and 999th tag and not by its 1,000th: body tags are indexed up to 1,000", async () => {
    await api.seal(VAULT_1, `---\npath: many.md\ndx-save-count: 1\n---\n${Array.from({ length: 1100 }, (_, i) => `#t${i}`).join(" ")}\n`, { id: itemId(5) });
    for (const tag of ["t100", "t150", "t999"]) {
      const found = await withKey(["search", "", "--tag", tag]);
      expect([found.code, outLines(found.io)], tag).toEqual([0, ["many.md  many"]]);
    }
    const none = await withKey(["search", "", "--tag", "t1000"]);
    expect([none.code, outLines(none.io)]).toEqual([0, []]);
  });

  it("a --tag over 100 characters, or one that is not a valid tag, is a usage error said in short, and nothing is asked of the server", async () => {
    const before = api.state.log.length;
    for (const tag of ["t".repeat(101), "not a tag", "t".repeat(1024 * 1024)]) {
      const { code, err } = await withKey(["search", "", "--tag", tag]);
      expect(code, tag.slice(0, 12)).toBe(2);
      // The argument is not echoed: a long one would flood the terminal.
      expect(err.length, tag.slice(0, 12)).toBeLessThan(500);
      expect(err, tag.slice(0, 12)).toMatch(/Error: (A tag is at most 100 characters \([0-9]+\)\.|That is not a valid tag\.)\nUsage: dropitx vault search \[vault\] <query>\n$/);
    }
    expect(api.state.log.length).toBe(before);
  });

  it("a --tag with a character rule 3 of section 5 forbids is not a valid tag, as the web judges it", async () => {
    for (const cp of [0x034f, 0x115f, 0x17b4, 0x17b5, 0x180b, 0x180f]) {
      const { code, err } = await withKey(["search", "", "--tag", `a${String.fromCodePoint(cp)}b`]);
      expect([code, err], `U+${cp.toString(16)}`).toEqual([2, "Error: That is not a valid tag.\nUsage: dropitx vault search [vault] <query>\n"]);
    }
  });

  it("when the pull fails on the network it searches the local copy and says so on stderr", async () => {
    api.setOverride((req) => (req.path.endsWith("/changes") ? { status: 0, drop: true } : undefined));
    const offline = await withKey(["search", "risk"]);
    expect(offline.code).toBe(0);
    expect(outLines(offline.io)[0]).toBe(`projects/plan.md  Alpha plan  ${lineOf(PLAN, "See [[Risks]].")}: See [[Risks]].`);
    expect(offline.err).toContain("could not be reached");
  });
});

describe("vault backlinks", () => {
  it("one line per link to the path; none is a line that says so; a missing path is exit 1", async () => {
    await api.seal(VAULT_1, "---\npath: plan.md\n---\n[[missing]]\n", { id: itemId(1) });
    await api.seal(VAULT_1, "---\npath: other.md\ndx-save-count: 1\n---\nSee [[plan]].\n![[plan]]\n", { id: itemId(2) });
    await vault(["pull"]);
    const links = await withKey(["backlinks", "plan.md"]);
    expect(links.code).toBe(0);
    expect(outLines(links.io)).toEqual(["other.md  other  5: See [[plan]].", "other.md  other  6: ![[plan]]"]);
    const none = await withKey(["backlinks", "other.md"]);
    expect(outLines(none.io)).toEqual(["No notes link to other.md."]);
    const missing = await withKey(["backlinks", "missing.md"]);
    expect(missing.code).toBe(1);
  });
});

describe("the passphrase sources, on one command", () => {
  beforeEach(async () => {
    await api.seal(VAULT_1, note("a.md", "Three sources."), { id: itemId(1) });
    await vault(["pull"]);
  });

  it("--key-stdin reads one line of stdin", async () => {
    const result = await vault(["get", "a.md", "--key-stdin"], { stdin: `${PASSPHRASE}\nnot read\n` });
    expect(result.code).toBe(0);
    expect(result.out).toBe(note("a.md", "Three sources."));
    expect(result.io.hiddenQuestions).toEqual([]);
  });

  it("DROPITX_PASSPHRASE gives it, and leaves the environment as it is read", async () => {
    const result = await withKey(["get", "a.md"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(note("a.md", "Three sources."));
    expect(process.env.DROPITX_PASSPHRASE).toBeUndefined();
  });

  it("the hidden prompt asks for it", async () => {
    const result = await vault(["get", "a.md"], { hidden: [PASSPHRASE] });
    expect(result.code).toBe(0);
    expect(result.out).toBe(note("a.md", "Three sources."));
    expect(result.io.hiddenQuestions).toEqual(["Account passphrase: "]);
  });
});
