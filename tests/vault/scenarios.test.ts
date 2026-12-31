/**
 * Scenarios with two and three devices: the brief of 18 Dec 2026, section 3, on the format
 * document dbe1e3b, section 9, "Versions that did not see each other". The devices and the
 * promise checked after every step are in ./devices.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { sealItem } from "../../src/account-key.js";
import { b64urlEncode, wipe } from "../../src/crypto/index.js";
import { CONTAINERS_KEPT, containerSha256, withContainer } from "../../src/vault/cache.js";
import { noteMeta } from "../../src/vault/format.js";
import { readStoredItem } from "../../src/vault/index.js";
import { itemId, VAULT_1 } from "../fake-api.js";
import { account, api, lines, holds, named, note, one, puts, serverItem, serverVersion, three, two, useDevices, world, type Device } from "./devices.js";

useDevices();
// Stories of many steps, each with the promise checked on every device: heavy by nature, on a runner they share with other jobs.
vi.setConfig({ testTimeout: 30_000 });

/** The text of the note the stories start from. */
const OLD = "first line\nsecond line\nthird line";

/** The two orders in which two devices can come back. */
const ORDERS: [string, string][] = [
  ["a", "b"],
  ["b", "a"],
];
/** The six orders in which three devices can come back. */
const SIX: [string, string, string][] = [
  ["a", "b", "c"],
  ["a", "c", "b"],
  ["b", "a", "c"],
  ["b", "c", "a"],
  ["c", "a", "b"],
  ["c", "b", "a"],
];

describe("two devices edit one note offline from the same version", () => {
  it.each(ORDERS)("on lines that differ, coming back as %s then %s: two notes on every device, the note keeps the first one's text and the second one's becomes a conflict copy", async (first, second) => {
    await world.seed("a.md", OLD);
    const pair = await two();
    const byA = OLD.replace("first line", "first line, by a");
    const byB = OLD.replace("third line", "third line, by b");
    await world.step("a edits, away", () => pair.a.edit("a.md", byA));
    await world.step("b edits, away", () => pair.b.edit("a.md", byB));
    await world.step(`${first} comes back`, () => one(pair, first).sync());
    await world.step(`${second} comes back`, () => one(pair, second).sync());
    await world.converge([pair.a, pair.b], "at the end");
    // Two notes on every device, whoever came back first. No line merge is made: a save count cannot say which text a save started from.
    for (const device of [pair.a, pair.b]) {
      const notes = await device.notes();
      const kept = notes.find((entry) => entry.path === "a.md")!;
      const copy = notes.find((entry) => entry.path !== "a.md")!;
      expect(notes).toHaveLength(2);
      expect(lines(kept.body)).toEqual(lines(first === "a" ? byA : byB));
      expect(lines(copy.body)).toEqual(lines(second === "a" ? byA : byB));
      expect(copy.path).toMatch(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)( \d+)?\.md$/);
    }
  });

  it.each(ORDERS)("on the same line, coming back as %s then %s: the note keeps the first one's text, and the second one's becomes a conflict copy", async (first, second) => {
    await world.seed("a.md", OLD);
    const pair = await two();
    await world.step("a edits, away", () => pair.a.edit("a.md", OLD.replace("second line", "second line, by a")));
    await world.step("b edits, away", () => pair.b.edit("a.md", OLD.replace("second line", "second line, by b")));
    await world.step(`${first} comes back`, () => one(pair, first).sync());
    await world.step(`${second} comes back`, () => one(pair, second).sync());
    await world.converge([pair.a, pair.b], "at the end");
    for (const device of [pair.a, pair.b]) {
      const notes = await device.notes();
      const kept = notes.find((entry) => entry.path === "a.md")!;
      const copy = notes.find((entry) => entry.path !== "a.md")!;
      expect(notes).toHaveLength(2);
      expect(lines(kept.body)).toEqual(lines(OLD.replace("second line", `second line, by ${first}`)));
      expect(lines(copy.body)).toEqual(lines(OLD.replace("second line", `second line, by ${second}`)));
      expect(copy.path).toMatch(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)( \d+)?\.md$/);
    }
  });
});

describe("one device deletes while the other edits", () => {
  it.each(ORDERS)("%s deletes and %s edits: the edit puts the note back, and the one that deleted sees the note again", async (deleter, editor) => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    const d = one(pair, deleter);
    const e = one(pair, editor);
    world.delete(id);
    await world.step(`${deleter} sees the delete`, () => d.sync());
    expect(d.cache.trash(id)).not.toBeNull();
    const edit = await world.step(`${editor} edits, away`, () => e.edit("a.md", `${OLD}\nfourth line, by ${editor}`));
    await world.step(`${editor} comes back`, () => e.sync());
    await world.step(`${deleter} comes back`, () => d.sync());
    // The one that deleted sees the note again, under its own id, with the edit in it.
    const back = (await d.notes()).find((entry) => entry.path === "a.md");
    expect(back).toMatchObject({ id });
    expect(holds(lines(back!.body), edit.lines)).toBe(true);
    await world.converge([pair.a, pair.b], "at the end");
  });

  it.each(ORDERS)("%s deletes and %s edits: the edit puts the note back and marks it on the device that made it, and the device that deleted sees the note come back, marked", async (deleter, editor) => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    const d = one(pair, deleter);
    const e = one(pair, editor);
    world.delete(id);
    await world.step(`${deleter} sees the delete`, () => d.sync());
    await world.step(`${editor} edits, away`, () => e.edit("a.md", `${OLD}\nfourth line, by ${editor}`));
    expect(e.cache.state().marks[id]).toBeUndefined();
    await world.step(`${editor} comes back`, () => e.sync());
    // The edit was made here after the delete, and it put the note back: the note is marked so (section 9), and only then.
    expect(e.cache.state().marks[id]).toEqual(["edited-here-after-delete-elsewhere"]);
    expect(d.cache.state().marks[id]).toBeUndefined();
    await world.step(`${deleter} comes back`, () => d.sync());
    // The device that deleted held the note and saw the tombstone: for it the note comes back after a delete.
    expect(d.cache.state().marks[id]).toEqual(["back-after-delete"]);
  });
});

describe("a note with an edit waiting meets a concurrent version of a lower count", () => {
  it("the device keeps its highest count: the next version at that count, in another container, is a concurrent edit too, so our text stays and the other becomes a conflict copy", async () => {
    const ROOT = "one.md line one\none.md line two";
    const id = await world.seed("one.md", ROOT);
    const { a, b } = await two();
    await world.step("a edits, online", async () => {
      await a.edit("one.md", `${ROOT}\nA1, by a`);
      await a.sync();
    });
    await world.step("b syncs", () => b.sync(false));
    await world.step("a edits, away", () => a.edit("one.md", `${ROOT}\nA1, by a\nA2, by a`));
    /** Another device saves the note from an older text, with the count that follows from it. */
    const elsewhere = (body: string, count: number): Promise<unknown> => api.replace(VAULT_1, id, note("one.md", body, count), { saveCount: count });
    // The server holds a version written from the first text, at its count: lower than the highest this device synced.
    const c1 = `${ROOT}\nC1, by another device`;
    world.edits.push({ by: "another device", lines: ["C1, by another device"], content: note("one.md", c1, 1) });
    await world.step("the server holds a concurrent version at count 1", () => elsewhere(c1, 1));
    await world.step("a comes back", () => a.sync(false));
    // Our edit keeps the note (section 9, "On a note this device holds, its own text stays"): it is saved once more, one over the highest of the count seen (2), its own (3) and the concurrent version's (1), and pushed over it; the other text is a conflict copy.
    expect(a.cache.state().counts[id]).toBe(4);
    // So a version at count 4, in a container this device never synced, is a concurrent edit too, not a newer version.
    const c2 = `${ROOT}\nC2, by another device`;
    world.edits.push({ by: "another device", lines: ["C2, by another device"], content: note("one.md", c2, 4) });
    await world.step("the server holds a version at count 4, in another container", () => elsewhere(c2, 4));
    await world.step("a comes back", () => a.sync(false));
    const notes = await a.notes();
    // Our text stays the note, and each other version's text is a conflict copy: three notes.
    expect(notes).toHaveLength(3);
    expect(lines(notes.find((entry) => entry.path === "one.md")!.body)).toEqual([...lines(ROOT), "A1, by a", "A2, by a"]);
    const copies = notes.filter((entry) => entry.path !== "one.md").map((entry) => lines(entry.body));
    expect(copies.some((one) => holds(one, ["C1, by another device"]))).toBe(true);
    expect(copies.some((one) => holds(one, ["C2, by another device"]))).toBe(true);
    expect(copies.some((one) => holds(one, ["A2, by a"]))).toBe(false);
    // Our text was saved once more and pushed back: the server holds it again.
    expect((await world.live()).find((one) => one.id === id)!.lines).toEqual([...lines(ROOT), "A1, by a", "A2, by a"]);
  });
});

describe("one device restores from its trash while another edits", () => {
  it.each(ORDERS)("a restores, b edits, and they come back as %s then %s: the note is back, with the old text and the edit both on every device, each in the note or in a copy", async (first, second) => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    world.delete(id);
    await world.step("a sees the delete", () => pair.a.sync());
    expect(pair.a.cache.trash(id)).not.toBeNull();
    await world.step("b edits, away", () => pair.b.edit("a.md", `${OLD}\nfourth line, by b`));
    if (first === "a") {
      // The restore comes first: the old text is the note again. The edit meets it as a conflict and becomes a copy, since no line merge is made.
      await world.step("a restores from the trash", () => pair.a.restore(id));
      expect(pair.a.cache.trash(id)).not.toBeNull();
      await world.step("b comes back", () => pair.b.sync());
    } else {
      // The edit comes first: it puts the note back, so the trash copy does not replace it and becomes a conflict copy.
      await world.step("b comes back", () => pair.b.sync());
      await world.step("a restores from the trash", () => pair.a.restore(id));
      expect(pair.a.cache.trash(id)).not.toBeNull();
    }
    await world.converge([pair.a, pair.b], "at the end");
    for (const device of [pair.a, pair.b]) {
      const notes = await device.notes();
      const kept = notes.find((entry) => entry.path === "a.md")!;
      expect(lines(kept.body)).toEqual(lines(`${OLD}\nfourth line, by b`));
      if (first === "a") {
        // The edit was written on the text the restore brought back, so nothing changed for it (rule 2 of Conflicts): it was saved once more and pushed over, and no copy is made. One note holds the old lines and the edit.
        expect(notes).toHaveLength(1);
        expect(holds(lines(kept.body), lines(OLD))).toBe(true);
      } else {
        // The edit came first: it put the note back, so the trash copy does not replace it and became a conflict copy. Two notes: the old text in one, the edit in the other.
        const copy = notes.find((entry) => entry.path !== "a.md")!;
        expect(notes).toHaveLength(2);
        expect(lines(copy.body)).toEqual(lines(OLD));
        expect(copy.path).toMatch(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)( \d+)?\.md$/);
      }
    }
  });
});

describe("what the promise asks of a device", () => {
  it("a line is owed until the user deletes its note, whether or not that device saw the tombstone", async () => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    /** Another device saves the note from the first text, with the count that follows from it. */
    const elsewhere = (body: string, count: number): Promise<unknown> => api.replace(VAULT_1, id, note("a.md", body, count), { saveCount: count });
    // a sees a line of another device, counted high.
    const x = `${OLD}\nX, by another device`;
    world.edits.push({ by: "another device", lines: ["X, by another device"], content: note("a.md", x, 5) });
    await world.step("the server holds X at count 5", () => elsewhere(x, 5));
    await world.step("a comes back", () => pair.a.sync());
    // b, away until now, sees another line, counted low: the server replaced the first.
    const low = `${OLD}\nfourth line, by another device`;
    world.edits.push({ by: "another device", lines: ["fourth line, by another device"], content: note("a.md", low, 2) });
    await world.step("the server holds the fourth line at count 2", () => elsewhere(low, 2));
    await world.step("b comes back", () => pair.b.sync());
    // The user deletes the note.
    world.delete(id);
    // a sees the tombstone and brings the note back from its trash: the text it last synced, at a count over b's highest.
    await world.step("a comes back", () => pair.a.sync());
    await world.step("a restores from the trash", () => pair.a.restore(id));
    // b never saw the tombstone. It takes the restored version as the newer one (section 9), and the fourth line is on no device: the user deleted the note that held it, so no device is asked for it.
    await world.step("b comes back", () => pair.b.sync());
    expect(lines((await pair.b.notes()).find((entry) => entry.path === "a.md")!.body)).toEqual([...lines(OLD), "X, by another device"]);
  });
});

describe("the server hands a container back", () => {
  it("one the device already synced, at a new revision: a replay, nothing changes, and the next push names that revision", async () => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    await world.step("a adds a line, online", async () => {
      await pair.a.edit("a.md", `${OLD}\nsecond version, by a`);
      await pair.a.sync();
    });
    await world.step("b syncs", () => pair.b.sync());
    const second = serverVersion(id);
    await world.step("a adds another line, online", async () => {
      await pair.a.edit("a.md", `${OLD}\nsecond version, by a\nthird version, by a`);
      await pair.a.sync();
    });
    api.handBack(VAULT_1, id, second);
    const handedBack = serverItem(id).revision;
    const shown = (await pair.a.notes())[0]!.body;
    const sent = puts().length;
    await world.step("the server hands the second version back; a syncs", () => pair.a.sync());
    expect((await pair.a.notes())[0]!.body).toBe(shown);
    expect(puts()).toHaveLength(sent);
    await world.step("a adds a third line, online", async () => {
      await pair.a.edit("a.md", `${OLD}\nsecond version, by a\nthird version, by a\nfourth version, by a`);
      await pair.a.sync();
    });
    // One push, and it named the revision the server reports for the replayed container.
    expect(puts().slice(sent)).toEqual([String(handedBack)]);
    await world.converge([pair.a, pair.b], "at the end");
  });

  it("a valid old one the device never synced, with a lower count: our text stays, the old one becomes a conflict copy, and who wrote it comes back to both", async () => {
    const id = await world.seed("a.md", OLD);
    const trio = await three();
    await world.step("a adds two lines, online", async () => {
      await trio.a.edit("a.md", `${OLD}\nfirst change, by a`);
      await trio.a.sync();
      await trio.a.edit("a.md", `${OLD}\nfirst change, by a\nsecond change, by a`);
      await trio.a.sync();
    });
    await world.step("b syncs", () => trio.b.sync());
    const old = await world.step("c edits from the first version, away", () => trio.c.edit("a.md", `${OLD}\na change, by c`));
    // A bad server hands c's text back as the item's version: a container a never synced, with c's count (2), lower than a's (3).
    await api.replace(VAULT_1, id, old.content, { saveCount: 2 });
    await world.step("a comes back", () => trio.a.sync());
    const held = await trio.a.notes();
    expect(held.find((entry) => entry.path === "a.md")!.body).toContain("second change, by a");
    expect(held.some((entry) => entry.path !== "a.md" && holds(lines(entry.body), old.lines))).toBe(true);
    await world.step("b comes back", () => trio.b.sync());
    await world.step("c comes back", () => trio.c.sync());
    await world.converge([trio.a, trio.b, trio.c], "at the end");
  });
});

describe("a refused container after a delete", () => {
  /** The server hands a version sealed with another meta back as the item's, at its next revision. */
  const foreignMeta = async (id: string, meta: { mime: string; kind: "text" | "binary" }): Promise<void> => {
    const elsewhere = await api.seal(VAULT_1, note("a.md", "Not a note.", 2), { id: itemId(90), meta, saveCount: 2 });
    api.state.vaults.get(VAULT_1)!.items.delete(itemId(90));
    api.handBack(VAULT_1, id, { container: new Uint8Array(elsewhere.container!), dekWrapped: elsewhere.dekWrapped! });
  };
  /** Each makes the server hold the item live again with a version that cannot be read: each reason of item 1. */
  const refused: [string, (id: string) => Promise<unknown>][] = [
    [
      "one that does not open",
      async (id) => {
        await api.restore(VAULT_1, id, note("a.md", "Damaged.", 2), { saveCount: 2 });
        const bytes = Buffer.from(serverItem(id).container!);
        bytes[bytes.length - 1] ^= 0xff;
        serverItem(id).container = bytes;
      },
    ],
    ["one whose meta is not a note's: the mime is text/plain", (id) => foreignMeta(id, { mime: "text/plain", kind: "text" })],
    ["one whose meta is not a note's: the kind is binary", (id) => foreignMeta(id, { mime: "application/octet-stream", kind: "binary" })],
    [
      "one whose text cannot be read as a note",
      async (id) => {
        const sealed = await sealItem(new Uint8Array([0xff, 0xfe, 0xfd, 0x00]), noteMeta("a.md", id), account);
        try {
          api.handBack(VAULT_1, id, { container: sealed.container, dekWrapped: b64urlEncode(sealed.dekWrapped) });
        } finally {
          wipe(sealed.dataKey);
        }
      },
    ],
    ["one whose save count is missing", (id) => api.restore(VAULT_1, id, note("a.md", "No count.", null), { saveCount: null })],
    ["one whose save count has another form", (id) => api.restore(VAULT_1, id, "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null })],
  ];

  it.each(refused)("%s: ignored, the trash copy stays, and nothing is sent", async (_name, makeBad) => {
    const id = await world.seed("a.md", OLD);
    const a = await world.device("a");
    await world.step("a syncs", () => a.sync());
    world.delete(id);
    await world.step("a sees the delete", () => a.sync());
    const trashed = a.cache.trash(id);
    expect(trashed).not.toBeNull();
    await makeBad(id);
    const sent = puts().length;
    await world.step("the server holds a version that cannot be read; a syncs", () => a.sync());
    expect(a.cache.trash(id)).toEqual(trashed);
    expect((await a.notes()).filter((entry) => entry.path === "a.md")).toEqual([]);
    expect(puts()).toHaveLength(sent);
  });

  it("the note is marked: a refused version of it is ignored after the delete, and nothing is pushed over it", async () => {
    const id = await world.seed("a.md", OLD);
    const a = await world.device("a");
    await world.step("a syncs", () => a.sync());
    world.delete(id);
    await world.step("a sees the delete", () => a.sync());
    await api.restore(VAULT_1, id, note("a.md", "No count.", null), { saveCount: null });
    await world.step("the server holds a version without a save count; a syncs", () => a.sync());
    // "This rule never pushes for an id whose last synced state on this device is a tombstone: a refused version of it is ignored, the trash copy stays in the trash, and the note is marked."
    expect(a.cache.state().marks).toEqual({ [id]: ["refused-version-ignored"] });
    expect(a.cache.trash(id)).not.toBeNull();
  });
});

describe("a path that another live note has", () => {
  /** b sees the delete, then makes a new note at the path. */
  const newNoteAtThePath = async (b: Device): Promise<void> => {
    await b.sync();
    await b.edit("a.md", "a new note at the path");
    await b.sync();
  };

  it("on a restore from the trash: the note comes back at the next free path", async () => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    world.delete(id);
    await world.step("a sees the delete", () => pair.a.sync());
    await world.step("b makes a new note at the path, online", () => newNoteAtThePath(pair.b));
    await world.step("a restores from the trash", () => pair.a.restore(id));
    const notes = await pair.a.notes();
    expect(notes.map((entry) => entry.path).sort()).toEqual(["a 2.md", "a.md"]);
    expect(lines(notes.find((entry) => entry.path === "a 2.md")!.body)).toEqual(lines(OLD));
    await world.converge([pair.a, pair.b], "at the end");
  });

  it("on an edit over a tombstone: the note comes back at the next free path", async () => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    const edit = await world.step("a edits, away", () => pair.a.edit("a.md", `${OLD}\nfourth line, by a`));
    world.delete(id);
    await world.step("b makes a new note at the path, online", () => newNoteAtThePath(pair.b));
    await world.step("a comes back", () => pair.a.sync());
    const notes = await pair.a.notes();
    expect(notes.map((entry) => entry.path).sort()).toEqual(["a 2.md", "a.md"]);
    expect(holds(lines(notes.find((entry) => entry.path === "a 2.md")!.body), edit.lines)).toBe(true);
    await world.converge([pair.a, pair.b], "at the end");
  });
});

describe("the list of containers", () => {
  it("128 are kept and the oldest goes: one that left the list is met as unknown, one still in it as a replay", async () => {
    const id = await world.seed("a.md", "the first text");
    const pair = await two();
    const first = serverVersion(id);
    await world.step("a saves a new text, online", async () => {
      await pair.a.edit("a.md", "the second text");
      await pair.a.sync();
    });
    await world.step("b syncs", () => pair.b.sync());
    // 127 other containers were remembered since the first version's on each device: a full list, and the first one's is the oldest.
    // (The rule of the list itself has its own test, in cache.test.ts.)
    const hash = (n: number): string => n.toString(16).padStart(64, "0");
    for (const device of [pair.a, pair.b]) {
      const state = device.cache.state();
      device.cache.saveState({ ...state, containers: { ...state.containers, [id]: withContainer(state.containers[id], ...Array.from({ length: CONTAINERS_KEPT - 1 }, (_, n) => hash(n + 100))) } });
      expect(device.cache.state().containers[id]).toHaveLength(CONTAINERS_KEPT);
      expect(device.cache.state().containers[id]).not.toContain(containerSha256({ blob: Buffer.from(first.container).toString("base64") }));
    }
    const shown = (await pair.a.notes())[0]!.body;
    const sent = puts().length;
    // One still in the list, at a new revision: a replay.
    api.handBack(VAULT_1, id);
    await world.step("the server hands the current container back; a syncs", () => pair.a.sync());
    expect((await pair.a.notes())[0]!.body).toBe(shown);
    expect(puts()).toHaveLength(sent);
    // The first one's, which left the list: a container never synced, with a lower count.
    api.handBack(VAULT_1, id, first);
    await world.step("the server hands the first container back; a syncs", () => pair.a.sync());
    const notes = await pair.a.notes();
    expect(notes.find((entry) => entry.path === "a.md")!.body).toBe(shown);
    expect(notes.some((entry) => entry.path !== "a.md" && lines(entry.body).join(" ") === "the first text")).toBe(true);
    await world.converge([pair.a, pair.b], "at the end");
  });
});

describe("the user deletes a note a device wrote", () => {
  it("each device that held it keeps it in its trash, and a restore brings it back to every device", async () => {
    const trio = await three();
    const edit = await world.step("a writes a note, online", async () => {
      const written = await trio.a.edit("notes.md", "a note written by a");
      await trio.a.sync();
      return written;
    });
    const id = (await trio.a.notes()).find((entry) => entry.path === "notes.md")!.id;
    await world.step("b and c sync", async () => {
      await trio.b.sync();
      await trio.c.sync();
    });
    world.delete(id);
    for (const device of [trio.a, trio.b, trio.c]) {
      await world.step(`${device.name} sees the delete`, () => device.sync());
      // Not dropped: the trash holds it, on the one that wrote it as on the others.
      const trashed = device.cache.trash(id);
      expect(trashed).not.toBeNull();
      expect(holds(lines((await readStoredItem(trashed!.item, account))!.body), edit.lines)).toBe(true);
      expect((await device.notes()).some((entry) => entry.path === "notes.md")).toBe(false);
    }
    await world.step("c restores it from the trash", () => trio.c.restore(id));
    // The copy stays in the trash for the rest of its 30 days (section 9, "Deletes").
    expect(trio.c.cache.trash(id)).not.toBeNull();
    await world.converge([trio.a, trio.b, trio.c], "at the end");
    for (const device of [trio.a, trio.b, trio.c]) expect(holds(lines((await device.notes()).find((entry) => entry.path === "notes.md")!.body), edit.lines)).toBe(true);
  });
});

describe("three devices edit one note offline from the same version", () => {
  it.each(SIX)("a and c change the same line and b another, coming back as %s, %s, %s: every change is on every device, in the note or in a copy", async (first, second, third) => {
    await world.seed("a.md", OLD);
    const trio = await three();
    await world.step("a edits, away", () => trio.a.edit("a.md", OLD.replace("second line", "second line, by a")));
    await world.step("b edits, away", () => trio.b.edit("a.md", OLD.replace("third line", "third line, by b")));
    await world.step("c edits, away", () => trio.c.edit("a.md", OLD.replace("second line", "second line, by c")));
    for (const name of [first, second, third]) await world.step(`${name} comes back`, () => named(trio, name).sync());
    await world.converge([trio.a, trio.b, trio.c], "at the end");
    // Three notes on every device, whoever came back first: the note holds the first one's change, and each of the others is a conflict copy. No line merge is made.
    const changeOf = (name: string): string => OLD.replace(name === "b" ? "third line" : "second line", name === "b" ? "third line, by b" : `second line, by ${name}`);
    for (const device of [trio.a, trio.b, trio.c]) {
      const notes = await device.notes();
      const kept = notes.find((entry) => entry.path === "a.md")!;
      const copies = notes.filter((entry) => entry.path !== "a.md");
      expect(notes).toHaveLength(3);
      expect(lines(kept.body)).toEqual(lines(changeOf(first)));
      expect(copies.map((entry) => lines(entry.body)).sort()).toEqual([lines(changeOf(second)), lines(changeOf(third))].sort());
      for (const copy of copies) expect(copy.path).toMatch(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)( \d+)?\.md$/);
    }
  });
});
