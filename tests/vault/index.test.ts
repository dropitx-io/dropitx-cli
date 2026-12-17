/**
 * Search and backlinks over the index (src/vault/index.ts): a case-insensitive substring
 * over title, path, tags and body; a tag filter with nested tags; a limit; backlinks for
 * each link form; and the cases the format document leaves unresolved.
 */
import { describe, expect, it } from "vitest";
import { type UnlockedAccount, unlockAccountKey } from "../../src/account-key.js";
import { VaultCache } from "../../src/vault/cache.js";
import { buildIndex } from "../../src/vault/index.js";
import { pullUnlocked, pushUnlocked, stageWrite, verifyUnlocked } from "../../src/vault/sync.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

useIsolatedHome();

let api: FakeApi;
let account: UnlockedAccount;

async function start(): Promise<void> {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
}
async function stop(): Promise<void> {
  account?.wipe();
  await api?.close();
}

const PLAN = `---
path: projects/alpha/plan.md
dx-save-count: 1
title: Alpha plan
tags: [work, project/alpha]
---
First line of the plan.

See [[projects/alpha/risks|the risks]] and [[Standup#Monday]].

Status: #project/alpha #wip
`;
const RISKS = `---
path: projects/alpha/risks.md
dx-save-count: 1
title: Risks
---
Risk one.
[[projects/alpha/plan]]
[[projects/alpha/plan.md]]
[[plan|the plan]]
[[plan#Monday]]
[[plan#^abc123]]
![[plan]]
[[Projects/Alpha/Plan]]
[[missing]]
\`\`\`md
[[plan]]
\`\`\`
A \`[[plan]]\` in code, and a [link](plan.md).
`;
const STANDUP = `---
path: Standup.md
dx-save-count: 1
---
Standup notes.
`;

/** The line a piece of a note's stored text is on, counted from the start of that text as `get` prints it. */
const lineOf = (text: string, needle: string): number => text.slice(0, text.indexOf(needle)).split("\n").length;

/** Pulls the vault and builds its index. */
async function indexed(): Promise<ReturnType<typeof buildIndex>> {
  const cache = new VaultCache(VAULT_1);
  await pullUnlocked(cache);
  await verifyUnlocked(cache, account);
  return buildIndex(cache, account);
}

const PLAN_PATH = "projects/alpha/plan.md";
const RISKS_PATH = "projects/alpha/risks.md";

describe("search", () => {
  it("finds a case-insensitive substring in the title, the path, a tag and the body, and says where", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      const index = await indexed();
      const hits = (query: string) => index.find(query).flatMap((found) => found.matches.map((match) => [found.note.path, match.field, match.line ?? null, match.text]));

      expect(hits("alpha plan")).toEqual([[PLAN_PATH, "title", null, "Alpha plan"]]);
      expect(hits("RISKS.MD")).toEqual([[RISKS_PATH, "path", null, RISKS_PATH]]);
      expect(hits("wip")).toEqual([
        [PLAN_PATH, "tags", null, "wip"],
        [PLAN_PATH, "body", lineOf(PLAN, "Status: #project/alpha #wip"), "Status: #project/alpha #wip"],
      ]);
      // A line of the body is counted from the start of the stored text: the front matter comes first.
      expect(hits("first line")).toEqual([[PLAN_PATH, "body", lineOf(PLAN, "First line of the plan."), "First line of the plan."]]);
      // Notes by path; within a note the title, the path, each tag, then each line of the body.
      expect(hits("risk")).toEqual([
        [PLAN_PATH, "body", lineOf(PLAN, "See [[projects/alpha/risks|the risks]]"), "See [[projects/alpha/risks|the risks]] and [[Standup#Monday]]."],
        [RISKS_PATH, "title", null, "Risks"],
        [RISKS_PATH, "path", null, RISKS_PATH],
        [RISKS_PATH, "body", lineOf(RISKS, "Risk one."), "Risk one."],
      ]);
    } finally {
      await stop();
    }
  });

  it("a query that is in several fields gives the note once, with a match for each; a line is counted from the start of the stored text", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      const index = await indexed();
      const found = index.find("alpha");
      expect(found).toHaveLength(1);
      expect(found[0]!.note.path).toBe(PLAN_PATH);
      expect(found[0]!.matches).toEqual([
        { field: "title", text: "Alpha plan" },
        { field: "path", text: PLAN_PATH },
        { field: "tags", text: "project/alpha" },
        { field: "body", line: lineOf(PLAN, "See [[projects/alpha/risks|the risks]]"), text: "See [[projects/alpha/risks|the risks]] and [[Standup#Monday]]." },
        { field: "body", line: lineOf(PLAN, "Status: #project/alpha #wip"), text: "Status: #project/alpha #wip" },
      ]);
    } finally {
      await stop();
    }
  });

  it("an empty query lists every note, without matches, by path", async () => {
    await start();
    try {
      await api.seal(VAULT_1, STANDUP, { id: itemId(3) });
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      const index = await indexed();
      expect(index.find("").map((found) => [found.note.path, found.matches])).toEqual([
        [PLAN_PATH, []],
        [RISKS_PATH, []],
        ["Standup.md", []],
      ]);
    } finally {
      await stop();
    }
  });

  it("a tag filter keeps the notes with that tag or one nested under it, alone or with a query", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      await api.seal(VAULT_1, STANDUP, { id: itemId(3) });
      const index = await indexed();
      expect(index.find("", { tag: "project" }).map((found) => found.note.path)).toEqual([PLAN_PATH]);
      expect(index.find("", { tag: "project/alpha" }).map((found) => found.note.path)).toEqual([PLAN_PATH]);
      expect(index.find("", { tag: "PROJECT" }).map((found) => found.note.path)).toEqual([PLAN_PATH]);
      expect(index.find("", { tag: "work" }).map((found) => found.note.path)).toEqual([PLAN_PATH]);
      expect(index.find("", { tag: "pro" })).toEqual([]);
      expect(index.find("risk", { tag: "project" }).map((found) => found.note.path)).toEqual([PLAN_PATH]);
      expect(index.find("standup notes")).toEqual([expect.objectContaining({ note: expect.objectContaining({ path: "Standup.md" }) })]);
      expect(index.find("standup notes", { tag: "project" })).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("a limit keeps the first notes by path and says when it cut some off", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      await api.seal(VAULT_1, STANDUP, { id: itemId(3) });
      const index = await indexed();
      expect(index.search("", { limit: 2 })).toEqual({ results: [expect.objectContaining({ note: expect.objectContaining({ path: PLAN_PATH }) }), expect.objectContaining({ note: expect.objectContaining({ path: RISKS_PATH }) })], truncated: true });
      expect(index.search("", { limit: 3 }).truncated).toBe(false);
      expect(index.search("", { limit: 10 }).truncated).toBe(false);
      expect(index.search("nothing matches this", { limit: 3 })).toEqual({ results: [], truncated: false });
    } finally {
      await stop();
    }
  });

  it("a duplicate of a path is left out of a search; the note of the path is found", async () => {
    await start();
    try {
      await api.seal(VAULT_1, "---\npath: dup.md\n---\nolder\n", { id: itemId(1) });
      await api.seal(VAULT_1, "---\npath: DUP.md\n---\nnewer\n", { id: itemId(2) });
      const index = await indexed();
      expect(index.find("dup").map((found) => [found.note.path, found.note.body])).toEqual([["DUP.md", "newer\n"]]);
    } finally {
      await stop();
    }
  });
});

describe("a conflict copy kept on this machine", () => {
  it("is a note of the index, at its path, marked as kept and not pushed, beside the note the server kept", async () => {
    await start();
    try {
      await api.seal(VAULT_1, "---\npath: a.md\ndx-save-count: 1\n---\nFirst.\n", { id: itemId(1) });
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      await stageWrite(cache, account, { id: itemId(1), baseRevision: 1, content: "---\npath: a.md\ndx-save-count: 2\n---\nEdited here.\n" });
      await api.replace(VAULT_1, itemId(1), "---\npath: a.md\ndx-save-count: 2\n---\nEdited there.\n", { saveCount: 2 });
      // Another device holds the item id the copy gets: its create is a 409, and the copy is kept here for good.
      api.setOverride(async (request) => {
        if (request.method !== "PUT" || request.path.endsWith(itemId(1))) return undefined;
        await api.seal(VAULT_1, "---\npath: elsewhere.md\n---\nSomeone else's note.\n", { id: request.path.split("/").at(-1)! });
        return undefined;
      });
      const result = await pushUnlocked(cache, { unlock: async () => account, keyAtHand: true });
      expect(result.kept).toHaveLength(1);
      const keptPath = result.kept[0]!.path;
      const index = await buildIndex(cache, account);
      const kept = index.noteAt(keptPath)!;
      expect([kept.id === result.kept[0]!.id, kept.body, kept.marks, kept.revision, kept.seq, kept.updatedAt]).toEqual([true, "Edited here.\n", ["kept-not-pushed"], 0, -1, cache.state().outbox[0]!.sealed_at]);
      expect(index.find("edited here").map((found) => found.note.path)).toEqual([keptPath]);
      // The server's note is the other device's, and the note it holds under the copy's id is not the copy.
      expect(index.noteAt("a.md")!.body).toBe("Edited there.\n");
      // The note the other device holds under the copy's id was never pulled here: it is not in the index.
      expect(index.notes.map((note) => note.path).sort()).toEqual(["a.md", keptPath].sort());
    } finally {
      await stop();
    }
  });
});

describe("backlinks", () => {
  it("one line per link to the path, for each link form, with the other note's path, the line number and the line", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      await api.seal(VAULT_1, STANDUP, { id: itemId(3) });
      const index = await indexed();
      const lines = index.backlinks(PLAN_PATH).map((link) => [link.from.path, link.from.title, link.line, link.text]);
      // The line is the one of the note's stored text, as `get` prints it: five lines of front matter come first.
      expect(lines).toEqual([
        [RISKS_PATH, "Risks", lineOf(RISKS, "[[projects/alpha/plan]]"), "[[projects/alpha/plan]]"],
        [RISKS_PATH, "Risks", lineOf(RISKS, "[[projects/alpha/plan.md]]"), "[[projects/alpha/plan.md]]"],
        [RISKS_PATH, "Risks", lineOf(RISKS, "[[plan|the plan]]"), "[[plan|the plan]]"],
        [RISKS_PATH, "Risks", lineOf(RISKS, "[[plan#Monday]]"), "[[plan#Monday]]"],
        [RISKS_PATH, "Risks", lineOf(RISKS, "[[plan#^abc123]]"), "[[plan#^abc123]]"],
        [RISKS_PATH, "Risks", lineOf(RISKS, "![[plan]]"), "![[plan]]"],
        [RISKS_PATH, "Risks", lineOf(RISKS, "[[Projects/Alpha/Plan]]"), "[[Projects/Alpha/Plan]]"],
      ]);
      expect(index.backlinks("Standup.md").map((link) => [link.from.path, link.line, link.text])).toEqual([[PLAN_PATH, lineOf(PLAN, "See [[projects/alpha/risks|the risks]]"), "See [[projects/alpha/risks|the risks]] and [[Standup#Monday]]."]]);
      expect(index.backlinks("PROJECTS/ALPHA/PLAN.MD")).toHaveLength(7);
    } finally {
      await stop();
    }
  });

  it("a link to a note that does not exist, to code, or from the note to itself is not a backlink", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      await api.seal(VAULT_1, STANDUP, { id: itemId(3) });
      const index = await indexed();
      expect(index.backlinks("missing.md")).toEqual([]);
      // From [[missing]] on: [[missing]], the fenced block, the inline code and the Markdown link.
      expect(index.backlinks(PLAN_PATH).some((link) => link.line >= lineOf(RISKS, "[[missing]]"))).toBe(false);
      const self = "---\npath: self.md\ndx-save-count: 1\n---\n[[self]]\n[[plan]]\n";
      await api.seal(VAULT_1, self, { id: itemId(4) });
      const next = await indexed();
      expect(next.backlinks("self.md")).toEqual([]);
      expect(next.backlinks(PLAN_PATH).filter((link) => link.from.path === "self.md").map((link) => [link.line, link.text])).toEqual([[lineOf(self, "[[plan]]"), "[[plan]]"]]);
    } finally {
      await stop();
    }
  });

  it("a file name two notes share is an ambiguous link: unresolved, while the full path still resolves", async () => {
    await start();
    try {
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      await api.seal(VAULT_1, "---\npath: archive/plan.md\n---\nold plan\n", { id: itemId(5) });
      await api.seal(VAULT_1, RISKS, { id: itemId(2) });
      const index = await indexed();
      const byShortName = index.backlinks(PLAN_PATH).map((link) => link.line);
      expect(byShortName).toEqual([lineOf(RISKS, "[[projects/alpha/plan]]"), lineOf(RISKS, "[[projects/alpha/plan.md]]"), lineOf(RISKS, "[[Projects/Alpha/Plan]]")]);
      expect(index.backlinks("archive/plan.md").map((link) => link.line)).toEqual([]);
    } finally {
      await stop();
    }
  });

  it("two live items with one path: links to it are ambiguous, so there are no backlinks", async () => {
    await start();
    try {
      await api.seal(VAULT_1, "---\npath: dup.md\n---\nolder\n", { id: itemId(1) });
      await api.seal(VAULT_1, "---\npath: dup.md\n---\nnewer\n", { id: itemId(2) });
      await api.seal(VAULT_1, "---\npath: other.md\n---\n[[dup]] and [[dup.md]]\n", { id: itemId(3) });
      const index = await indexed();
      expect(index.backlinks("dup.md")).toEqual([]);
      expect(index.noteAt("dup.md")!.id).toBe(itemId(2));
      // A link by full path is ambiguous too. (The target is shown without its one trailing .md.)
      expect(index.linksOf(itemId(3)).map((link) => [link.target, link.to])).toEqual([
        ["dup", null],
        ["dup", null],
      ]);
    } finally {
      await stop();
    }
  });

  it("a note without front matter is filed under Unsorted and searched by its body; one that cannot be opened is skipped and counted", async () => {
    await start();
    try {
      await api.seal(VAULT_1, "# Loose\n\nA loose needle here.\n", { id: itemId(7), metaName: "loose.md" });
      await api.seal(VAULT_1, PLAN, { id: itemId(1) });
      // One item is damaged on the server: its blob is not a container.
      api.state.vaults.get(VAULT_1)!.items.get(itemId(1))!.container = Buffer.from("not a container");
      const cache = new VaultCache(VAULT_1);
      await pullUnlocked(cache);
      await verifyUnlocked(cache, account);
      const index = await buildIndex(cache, account);
      expect(index.unreadable).toBe(1);
      expect(index.notes.map((note) => note.path)).toEqual([`Unsorted/${itemId(7)}.md`]);
      expect(index.find("needle").map((found) => [found.note.path, found.note.title, found.matches])).toEqual([[`Unsorted/${itemId(7)}.md`, itemId(7), [{ field: "body", line: 3, text: "A loose needle here." }]]]);
    } finally {
      await stop();
    }
  });
});
