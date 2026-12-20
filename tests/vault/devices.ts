/**
 * Devices against one in-memory API, for the scenarios and the property test (the brief of
 * 18 Dec 2026, section 3; the format document dbe1e3b, section 9).
 *
 * A device is its own cache folder, with its own state, outbox and trash. Its steps go
 * through what the commands call (the pull, the check, the push, a restore) on real cache
 * folders; the sentences of the commands have their own tests.
 *
 * After every step (`World.step`) the promise is checked on every device: every line a
 * device wrote is on each device that wrote it or pulled it, in the note or in a conflict
 * copy, from the moment it arrives (before anything is pushed over it) until the user
 * deletes its note, whether or not that device saw the tombstone. A text that a version
 * from the server replaced is also held to be on the device while its copy is in the
 * trash, for its 30 days (section 9): then it is in no note and no copy, and not gone.
 */
import { join } from "node:path";
import { afterEach, beforeEach, expect } from "vitest";
import { type UnlockedAccount, openOwnerItem, unlockAccountKey } from "../../src/account-key.js";
import { b64urlDecode, utf8Decode } from "../../src/crypto/index.js";
import { containerSha256, VaultCache } from "../../src/vault/cache.js";
import { parseNote, preparePutText } from "../../src/vault/format.js";
import { buildIndex, type NoteRecord, readStoredItem } from "../../src/vault/index.js";
import { planSave } from "../../src/vault/service.js";
import { openEntry, pullUnlocked, pushUnlocked, restoreTrashed, stageWrite, type PushDependencies } from "../../src/vault/sync.js";
import { type FakeApi, type FakeVaultItem, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

const START = Date.parse("2026-12-17T14:30:05Z");

export let api: FakeApi;
export let account: UnlockedAccount;
export let world: World;
let home: () => string = () => {
  throw new Error("useDevices() was not called.");
};

/** One in-memory API and an unlocked key for each test, each in a fresh HOME, and a fresh world. */
export function useDevices(): void {
  home = useIsolatedHome().home;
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
}

/** The lines of a body: trimmed, and none empty. */
export const lines = (body: string): string[] => body.split("\n").map((line) => line.trim()).filter((line) => line !== "");
/** Whether `outer` holds every line of `inner`. */
export const holds = (outer: readonly string[], inner: readonly string[]): boolean => inner.every((line) => outer.includes(line));
/** A note with the save count in its front matter; null for a block without one. */
export const note = (path: string, body: string, count: number | null = 1): string =>
  count === null ? `---\npath: ${path}\n---\n${body}\n` : `---\npath: ${path}\ndx-save-count: ${count}\n---\n${body}\n`;

export const serverItem = (id: string): FakeVaultItem => api.state.vaults.get(VAULT_1)!.items.get(id)!;
export const serverVersion = (id: string): { container: Uint8Array; dekWrapped: string } => ({ container: new Uint8Array(serverItem(id).container!), dekWrapped: serverItem(id).dekWrapped! });
/** The revisions the pushes named, in order. */
export const puts = (): string[] => api.state.log.filter((request) => request.method === "PUT").map((request) => request.parts.find((part) => part.name === "expected_revision")?.value ?? "");

/** One text a device wrote: who wrote it, and the lines it added to the text it edited. */
export interface Edit {
  by: string;
  lines: string[];
  /** The note as it was sealed. */
  content: string;
}

/** A live item of the server: its container, and its text as a note. */
export interface LiveItem {
  id: string;
  hash: string | null;
  path: string;
  body: string;
  lines: string[];
}

export class Device {
  readonly cache: VaultCache;
  /** The edits this device wrote or pulled, and those it has seen the user delete since. */
  readonly seen = new Set<Edit>();
  readonly seenGone = new Set<Edit>();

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

  /** The bodies on the device, line by line: its notes, the writes that wait in its outbox, and the copies in its trash. */
  private async held(): Promise<string[][]> {
    const held = (await this.notes()).map((entry) => lines(entry.body));
    for (const entry of this.cache.state().outbox) held.push(lines((await openEntry(entry, this.world.account)).body));
    for (const id of this.cache.trashIds()) for (const copy of this.cache.trashCopies(id)) held.push(lines((await readStoredItem(copy.item, this.world.account))?.body ?? ""));
    return held;
  }

  /**
   * Comes back: what `vault push` does (pull, check, send), until nothing waits. Against a
   * server that keeps changing, a push can end by leaving a write for a later one: with
   * `settled` false that is not held against the device (the write is on it, waiting).
   */
  async sync(settled = true): Promise<void> {
    await pullUnlocked(this.cache, { now: this.world.now });
    await this.saw();
    for (let round = 0; round < 5; round++) {
      await pushUnlocked(this.cache, this.world.deps());
      // A copy kept on this machine is a note that is never sent: it does not wait.
      if (this.cache.state().outbox.every((entry) => entry.state === "kept")) break;
    }
    if (settled) expect(this.cache.state().outbox.filter((entry) => entry.state !== "kept"), `${this.name}: writes still wait after it came back`).toEqual([]);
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
   * device once an item that ever carried it on the server was deleted by the user, or is
   * a tombstone here, and nothing live carries it any more. The user's delete counts for
   * every device, whether or not that device saw the tombstone: it may have been away, and
   * another device's edit or a restore made the item live again before it pulled.
   * The item coming back with another text does not undo it.
   * (No story has a device take out a line another wrote; that would be an edit like any
   * other.)
   */
  private async saw(): Promise<void> {
    const live = await this.world.live();
    const known = this.cache.state().containers;
    for (const edit of this.world.edits) {
      const carriers = live.filter((item) => holds(item.lines, edit.lines));
      // A text that arrived in a container the device never synced is seen from here on.
      const fresh = (item: LiveItem): boolean => !(known[item.id] ?? []).includes(item.hash ?? "");
      if (carriers.some(fresh)) this.seen.add(edit);
      const ever = this.world.carried.get(edit) ?? new Set<string>();
      for (const item of carriers) ever.add(item.id);
      this.world.carried.set(edit, ever);
      // Live for this device: the server holds the text in a container it never synced, or in one it knows while it still has a version of the item. A container it knows, handed back after it saw the item deleted, is a replay: the note stays in its trash.
      const liveHere = carriers.some((item) => fresh(item) || this.cache.accepted(item.id) !== null);
      // A delete stays a delete, whatever the item holds later: only the text being live again brings it back.
      if (liveHere) this.seenGone.delete(edit);
      else if ([...ever].some((id) => this.world.deletedByUser.has(id) || this.cache.item(id)?.kind === "deleted")) this.seenGone.add(edit);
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

export class World {
  readonly devices: Device[] = [];
  /** Every text a device wrote, in order. */
  readonly edits: Edit[] = [];
  /** The items whose text held each edit on the server, at any time. */
  readonly carried = new Map<Edit, Set<string>>();
  /** The items the user deleted in the story. */
  readonly deletedByUser = new Set<string>();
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
    this.deletedByUser.add(id);
  }

  /** Called after each step, before the promise is checked: a test can print what the story holds there. */
  afterStep?: (label: string) => Promise<void>;

  /** Runs one step of the story, then checks the promise on every device. */
  async step<T>(label: string, action: () => Promise<T>): Promise<T> {
    const out = await action();
    if (this.afterStep !== undefined) await this.afterStep(label);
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
export async function two(): Promise<{ a: Device; b: Device }> {
  const a = await world.device("a");
  const b = await world.device("b");
  await world.step("a syncs", () => a.sync());
  await world.step("b syncs", () => b.sync());
  return { a, b };
}
export const one = (pair: { a: Device; b: Device }, name: string): Device => (name === "a" ? pair.a : pair.b);

/** Three devices, a, b and c, that all pulled the vault. */
export async function three(): Promise<{ a: Device; b: Device; c: Device }> {
  const a = await world.device("a");
  const b = await world.device("b");
  const c = await world.device("c");
  await world.step("a syncs", () => a.sync());
  await world.step("b syncs", () => b.sync());
  await world.step("c syncs", () => c.sync());
  return { a, b, c };
}
export const named = (trio: { a: Device; b: Device; c: Device }, name: string): Device => (name === "a" ? trio.a : name === "b" ? trio.b : trio.c);
