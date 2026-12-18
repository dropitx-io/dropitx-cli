/**
 * Scenarios with two and three devices: the brief of 18 Dec 2026, section 3, on the format
 * document dbe1e3b, section 9, "Versions that did not see each other".
 *
 * A device is its own cache folder, with its own state, outbox and trash, and all of them
 * talk to one in-memory API. Each edits, deletes, restores and pulls while the others are
 * away; then they come back one by one, in more than one order. After every step the
 * promise is checked on every device: every line a device wrote is on each device that
 * wrote it or pulled it, in the note or in a conflict copy, from the moment it arrives
 * (before anything is pushed over it) until the device sees the user delete it. At the end
 * every device holds the notes the server holds.
 *
 * The steps go through what the commands call (the pull, the check, the push, a restore) on
 * real cache folders; the sentences of the commands have their own tests.
 */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, sealItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode, wipe } from "../../src/crypto/index.js";
import { CONTAINERS_KEPT, containerSha256, VaultCache, withContainer } from "../../src/vault/cache.js";
import { noteMeta, parseNote, preparePutText } from "../../src/vault/format.js";
import { buildIndex, type NoteRecord, readStoredItem } from "../../src/vault/index.js";
import { planSave } from "../../src/vault/service.js";
import { openEntry, pullUnlocked, pushUnlocked, restoreTrashed, stageWrite, type PushDependencies } from "../../src/vault/sync.js";
import { type FakeApi, type FakeVaultItem, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

const { home } = useIsolatedHome();

const START = Date.parse("2026-12-17T14:30:05Z");
/** The text of the note the stories start from. */
const OLD = "first line\nsecond line\nthird line";

let api: FakeApi;
let account: UnlockedAccount;
let world: World;

beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  account = await unlockAccountKey(api.state.account!.record, PASSPHRASE);
  world = new World(api, account);
});

afterEach(async () => {
  account?.wipe();
  await api?.close();
});

/** The lines of a body: trimmed, and none empty. */
const lines = (body: string): string[] => body.split("\n").map((line) => line.trim()).filter((line) => line !== "");
/** Whether `outer` holds every line of `inner`. */
const holds = (outer: readonly string[], inner: readonly string[]): boolean => inner.every((line) => outer.includes(line));
/** A note with the save count in its front matter; null for a block without one. */
const note = (path: string, body: string, count: number | null = 1): string =>
  count === null ? `---\npath: ${path}\n---\n${body}\n` : `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;

const serverItem = (id: string): FakeVaultItem => api.state.vaults.get(VAULT_1)!.items.get(id)!;
const serverVersion = (id: string): { container: Uint8Array; dekWrapped: string } => ({ container: new Uint8Array(serverItem(id).container!), dekWrapped: serverItem(id).dekWrapped! });
/** The revisions the pushes named, in order. */
const puts = (): string[] => api.state.log.filter((request) => request.method === "PUT").map((request) => request.parts.find((part) => part.name === "expected_revision")?.value ?? "");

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

/** One text a device wrote: who wrote it, and the lines it added to the text it edited. */
interface Edit {
  by: string;
  lines: string[];
  /** The note as it was sealed. */
  content: string;
}

/** A live item of the server: its container, and its text as a note. */
interface LiveItem {
  id: string;
  hash: string | null;
  path: string;
  body: string;
  lines: string[];
}

class Device {
  readonly cache: VaultCache;
  /** The edits this device wrote or pulled, and those it has seen the user delete since. */
  readonly seen = new Set<Edit>();
  readonly seenGone = new Set<Edit>();
  /** The live items whose text held each edit, the last time the device looked at the server. */
  private readonly carriers = new Map<Edit, Set<string>>();

  constructor(
    readonly name: string,
    readonly world: World,
    root: string,
  ) {
    this.cache = new VaultCache(VAULT_1, root);
  }

  /** The notes on the device, as its commands read them: the live ones, the copies, and those kept on this machine only. */
  notes(): Promise<NoteRecord[]> {
    return buildIndex(this.cache, this.world.account).then((index) => index.notes);
  }

  /** The bodies on the device, line by line: its notes, and the writes that wait in its outbox. */
  private async held(): Promise<string[][]> {
    const held = (await this.notes()).map((entry) => lines(entry.body));
    for (const entry of this.cache.state().outbox) held.push(lines((await openEntry(entry, this.world.account)).body));
    return held;
  }

  /** Comes back: what `vault push` does (pull, check, send), until nothing waits. */
  async sync(): Promise<void> {
    await pullUnlocked(this.cache, { now: this.world.now });
    await this.saw();
    for (let round = 0; round < 5; round++) {
      await pushUnlocked(this.cache, this.world.deps());
      // A copy kept on this machine is a note that is never sent: it does not wait.
      if (this.cache.state().outbox.every((entry) => entry.state === "kept")) break;
    }
    expect(this.cache.state().outbox.filter((entry) => entry.state !== "kept"), `${this.name}: writes still wait after it came back`).toEqual([]);
    await this.saw();
  }

  /** Saves `body` for `path`, as `put` does, with the others away: the write is sealed and waits. The text ends with a newline, as the note's did and as an editor keeps it. */
  async edit(path: string, body: string): Promise<Edit> {
    const index = await buildIndex(this.cache, this.world.account);
    const plan = await planSave(this.cache, index, this.world.account, path);
    const prepared = preparePutText(`${body}\n`, path, plan.saveCount);
    if ("mismatch" in prepared) throw new Error(`the body names another path: ${prepared.mismatch}`);
    await stageWrite(
      this.cache,
      this.world.account,
      { id: plan.id, baseRevision: plan.baseRevision, content: prepared.content, ...(plan.replacesKept === undefined ? {} : { replacing: plan.replacesKept }) },
      { now: this.world.now },
    );
    const before = lines(index.noteAt(path)?.body ?? "");
    const edit: Edit = { by: this.name, lines: lines(body).filter((line) => !before.includes(line)), content: prepared.content };
    this.world.edits.push(edit);
    this.seen.add(edit);
    return edit;
  }

  /**
   * What the device has seen of the server, looked at after each pull and after each push.
   * A text that arrived in a container the device never synced is seen from here on: the
   * device must hold it, whatever it pushes over it itself. An edit is deleted for the
   * device once an item that carried it is a tombstone here and nothing live carries it any
   * more: the user's delete. (No story has a device take out a line another wrote; that
   * would be an edit like any other.)
   */
  private async saw(): Promise<void> {
    const known = this.cache.state().containers;
    for (const edit of this.world.edits) {
      const carriers = (await this.world.live()).filter((item) => holds(item.lines, edit.lines));
      if (carriers.some((item) => !(known[item.id] ?? []).includes(item.hash ?? ""))) this.seen.add(edit);
      const before = this.carriers.get(edit);
      if (carriers.length === 0 && before !== undefined && [...before].some((id) => this.cache.item(id)?.kind === "deleted")) this.seenGone.add(edit);
      if (carriers.length > 0) this.seenGone.delete(edit);
      this.carriers.set(edit, new Set(carriers.map((item) => item.id)));
    }
  }

  /** Brings a deleted note back from the trash, as `vault restore` does. */
  async restore(id: string): Promise<void> {
    await pullUnlocked(this.cache, { now: this.world.now });
    await this.saw();
    await restoreTrashed(this.cache, this.world.account, id, this.world.deps());
    await this.saw();
  }

  /** The promise on this device: every edit it has seen, and has not seen deleted, is on it, in one note or in one write that waits. */
  async kept(label: string): Promise<void> {
    const held = await this.held();
    for (const edit of this.world.edits) {
      if (!this.seen.has(edit) || this.seenGone.has(edit)) continue;
      const somewhere = held.some((one) => holds(one, edit.lines));
      expect(somewhere, `${label}: on ${this.name}, the lines ${edit.by} wrote are gone: ${edit.lines.join(" | ")}`).toBe(true);
    }
  }
}

class World {
  readonly devices: Device[] = [];
  /** Every text a device wrote, in order. */
  readonly edits: Edit[] = [];
  private tick = 0;
  private ids = 1;
  /** What the server holds live, read once for each state of the server. */
  private liveNow: { cursor: number; items: LiveItem[] } | null = null;

  constructor(
    readonly api: FakeApi,
    readonly account: UnlockedAccount,
  ) {}

  /** The clock: a minute later at each call, so no two conflict copies made in one story share a name. */
  readonly now = (): Date => new Date(START + 60_000 * this.tick++);
  /** What a command with the passphrase gives a push. */
  readonly deps = (): PushDependencies => ({ unlock: async () => this.account, keyAtHand: true, now: this.now, wait: async () => undefined });

  async device(name: string): Promise<Device> {
    const device = new Device(name, this, join(home(), "devices", name));
    this.devices.push(device);
    return device;
  }

  /** A note the user had before the story began; its id. */
  async seed(path: string, body: string): Promise<string> {
    const id = itemId(this.ids++);
    await this.api.seal(VAULT_1, note(path, body), { id });
    return id;
  }

  /** The user deletes a note, from a device that is away. */
  delete(id: string): void {
    this.api.tombstone(VAULT_1, id);
  }

  /** Runs one step of the story, then checks the promise on every device. */
  async step<T>(label: string, action: () => Promise<T>): Promise<T> {
    const out = await action();
    for (const device of this.devices) await device.kept(label);
    return out;
  }

  /** Everyone comes back once more, in `order`; then every device holds the notes the server holds. */
  async converge(order: readonly Device[], label: string): Promise<void> {
    expect(order).toHaveLength(this.devices.length);
    for (const device of order) await this.step(`${label}: ${device.name} comes back`, () => device.sync());
    const set = async (device: Device): Promise<string[]> => (await device.notes()).map((entry) => `${entry.path}\u0000${entry.body}`).sort();
    const first = await set(this.devices[0]!);
    for (const device of this.devices.slice(1)) expect(await set(device), `${label}: ${device.name} holds other notes than ${this.devices[0]!.name}`).toEqual(first);
    expect((await this.live()).map((item) => `${item.path}\u0000${item.body}`).sort(), `${label}: the devices and the server hold different notes`).toEqual(first);
  }

  /** The live items of the server, with their texts. */
  async live(): Promise<LiveItem[]> {
    const vault = this.api.state.vaults.get(VAULT_1)!;
    if (this.liveNow === null || this.liveNow.cursor !== vault.cursor) {
      const items = await Promise.all([...vault.items.values()].filter((item) => !item.deleted).map((item) => this.read(item)));
      this.liveNow = { cursor: vault.cursor, items };
    }
    return this.liveNow.items;
  }

  /** A live item as its text reads; the text is empty when it cannot be opened. */
  private async read(item: FakeVaultItem): Promise<LiveItem> {
    const hash = containerSha256({ blob: item.container!.toString("base64") });
    try {
      const opened = await openOwnerItem(new Uint8Array(item.container!), b64urlDecode(item.dekWrapped!), this.account);
      const text = parseNote(utf8Decode(opened.plaintext), item.id);
      return { id: item.id, hash, path: text.path, body: text.body, lines: lines(text.body) };
    } catch {
      return { id: item.id, hash, path: "", body: "", lines: [] };
    }
  }

}

/** Two devices, a and b, that both pulled the vault. */
async function two(): Promise<{ a: Device; b: Device }> {
  const a = await world.device("a");
  const b = await world.device("b");
  await world.step("a syncs", () => a.sync());
  await world.step("b syncs", () => b.sync());
  return { a, b };
}
const one = (pair: { a: Device; b: Device }, name: string): Device => (name === "a" ? pair.a : pair.b);

/** Three devices, a, b and c, that all pulled the vault. */
async function three(): Promise<{ a: Device; b: Device; c: Device }> {
  const a = await world.device("a");
  const b = await world.device("b");
  const c = await world.device("c");
  await world.step("a syncs", () => a.sync());
  await world.step("b syncs", () => b.sync());
  await world.step("c syncs", () => c.sync());
  return { a, b, c };
}
const named = (trio: { a: Device; b: Device; c: Device }, name: string): Device => (name === "a" ? trio.a : name === "b" ? trio.b : trio.c);

describe("two devices edit one note offline from the same version", () => {
  it.each(ORDERS)("on lines that differ, coming back as %s then %s: one note holds both changes", async (first, second) => {
    await world.seed("a.md", OLD);
    const pair = await two();
    await world.step("a edits, away", () => pair.a.edit("a.md", OLD.replace("first line", "first line, by a")));
    await world.step("b edits, away", () => pair.b.edit("a.md", OLD.replace("third line", "third line, by b")));
    await world.step(`${first} comes back`, () => one(pair, first).sync());
    await world.step(`${second} comes back`, () => one(pair, second).sync());
    await world.converge([pair.a, pair.b], "at the end");
    // One note, with both changes, whoever came back first.
    for (const device of [pair.a, pair.b]) {
      const notes = await device.notes();
      expect(notes.map((entry) => entry.path)).toEqual(["a.md"]);
      expect(lines(notes[0]!.body)).toEqual(["first line, by a", "second line", "third line, by b"]);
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
});

describe("one device restores from its trash while another edits", () => {
  it.each(ORDERS)("a restores, b edits, and they come back as %s then %s: the note is back, with the old text and the edit both on every device", async (first, second) => {
    const id = await world.seed("a.md", OLD);
    const pair = await two();
    world.delete(id);
    await world.step("a sees the delete", () => pair.a.sync());
    expect(pair.a.cache.trash(id)).not.toBeNull();
    const edit = await world.step("b edits, away", () => pair.b.edit("a.md", `${OLD}\nfourth line, by b`));
    if (first === "a") {
      // The restore comes first: the old text is the note again, and the edit merges into it.
      await world.step("a restores from the trash", () => pair.a.restore(id));
      expect(pair.a.cache.trash(id)).toBeNull();
      await world.step("b comes back", () => pair.b.sync());
    } else {
      // The edit comes first: it puts the note back, so the trash copy does not replace it and becomes a conflict copy.
      await world.step("b comes back", () => pair.b.sync());
      await world.step("a restores from the trash", () => pair.a.restore(id));
      expect(pair.a.cache.trash(id)).toBeNull();
    }
    await world.converge([pair.a, pair.b], "at the end");
    for (const device of [pair.a, pair.b]) {
      const notes = await device.notes();
      const kept = notes.find((entry) => entry.path === "a.md")!;
      expect(holds(lines(kept.body), edit.lines)).toBe(true);
      // The old text is somewhere: in the note, or in a copy.
      expect(notes.some((entry) => holds(lines(entry.body), lines(OLD)))).toBe(true);
      if (first === "a") {
        expect(notes).toHaveLength(1);
      } else {
        const copy = notes.find((entry) => entry.path !== "a.md")!;
        expect(lines(copy.body)).toEqual(lines(OLD));
        expect(lines(kept.body)).toEqual([...lines(OLD), "fourth line, by b"]);
      }
    }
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
        const sealed = await sealItem(new Uint8Array([0xff, 0xfe, 0xfd, 0x00]), noteMeta("a.md"), account);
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
    expect(trio.c.cache.trash(id)).toBeNull();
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
    for (const device of [trio.a, trio.b, trio.c]) {
      const notes = await device.notes();
      const kept = notes.find((entry) => entry.path === "a.md")!;
      const copy = notes.find((entry) => entry.path !== "a.md")!;
      expect(notes).toHaveLength(2);
      // b's line was merged into the note; of a's and c's, one is the note and the other is the copy.
      expect(kept.body).toContain("third line, by b");
      expect([kept, copy].filter((entry) => entry.body.includes("second line, by a"))).toHaveLength(1);
      expect([kept, copy].filter((entry) => entry.body.includes("second line, by c"))).toHaveLength(1);
      expect(copy.path).toMatch(/^a \(conflict copy \d{4}-\d{2}-\d{2} \d{6} UTC\)( \d+)?\.md$/);
    }
  });
});
