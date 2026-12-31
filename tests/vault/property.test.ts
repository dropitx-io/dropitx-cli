/**
 * One property test, as the brief asks (section 3): with random sequences of the server's
 * answers (known containers, foreign containers, refused ones, tombstones, at random
 * revisions), the text a device holds is never replaced, and nothing it wrote is ever gone
 * without a copy.
 *
 * Two devices write and come back at random against one server that misbehaves at random:
 * it hands a container the item already had back at its next revision, and sometimes jumps
 * the revision; it holds a valid version another device wrote from one of the item's older
 * texts; it holds a version that cannot be read; the user deletes a note; a device brings
 * one back from its trash. Nobody ever takes a line out: every text is an older one plus a
 * line. So the promise can be asked whole, after every step and on both devices: every line
 * anyone ever wrote is on each device from the moment it arrives, until the device sees the
 * user delete it. A seeded generator makes each story again from its seed, so a failure
 * names it.
 */
import { describe, it } from "vitest";
import { openOwnerItem, sealItem } from "../../src/account-key.js";
import { b64urlDecode, b64urlEncode, utf8Decode, wipe } from "../../src/crypto/index.js";
import { noteMeta, parseNote } from "../../src/vault/format.js";
import { isNoteMeta } from "../../src/vault/index.js";
import { openEntry } from "../../src/vault/sync.js";
import { itemId, VAULT_1 } from "../fake-api.js";
import { api, account, lines, serverItem, serverVersion, useDevices, world, type Device } from "./devices.js";

useDevices();

/** A seeded generator (mulberry32): the same seed gives the same numbers. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The stories the suite runs, each from its own seed: 16. For an exploration of 240 seeds
 * or more, `DROPITX_PROPERTY_SEEDS` says how many and `DROPITX_PROPERTY_FIRST` which seed
 * is the first (as an offset from the first one, 0); a failure names its seed. With
 * `DROPITX_PROPERTY_TRACE` set, every step of every story is printed with what each device
 * holds and what the server held, so a failing seed can be read.
 */
const SEEDS = Array.from({ length: Number(process.env.DROPITX_PROPERTY_SEEDS ?? 16) }, (_, n) => 2026121800 + Number(process.env.DROPITX_PROPERTY_FIRST ?? 0) + n);
const TRACING = process.env.DROPITX_PROPERTY_TRACE !== undefined;
const STEPS = 24;

/** One version an item had on the server: its container, and its text and count when they could be read. */
interface Past {
  version: { container: Uint8Array; dekWrapped: string };
  text: string;
  count: number;
}

describe("with random sequences of the server's answers", () => {
  it.each(SEEDS)("seed %i: the text a device holds is never replaced, and nothing it wrote is ever gone without a copy", async (seed) => {
    const next = generator(seed);
    const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(next() * items.length)];
    const a = await world.device("a");
    const b = await world.device("b");
    let written = 0;
    /** A line nobody wrote before in this story. */
    const line = (by: string): string => `line ${++written}, by ${by}`;
    /** `text` with `added` as its last line. */
    const plus = (text: string, added: string): string => `${text.endsWith("\n") ? text.slice(0, -1) : text}\n${added}\n`;
    for (const path of ["one.md", "two.md"]) {
      await world.seed(path, `${path} line one\n${path} line two`);
      world.edits.push({ by: "the user", lines: [`${path} line one`, `${path} line two`], content: "" });
    }
    await world.step("a syncs", () => a.sync(false));
    await world.step("b syncs", () => b.sync(false));
    /** The text a device holds at a path now: a write of its own that waits, else the note. */
    const latest = async (device: Device, path: string): Promise<string | undefined> => {
      for (const entry of device.cache.state().outbox) {
        const opened = await openEntry(entry, account);
        if (opened.path === path) return opened.body;
      }
      return (await device.notes()).find((entry) => entry.path === path)?.body;
    };

    /** Every version each item had on the server, oldest first. */
    const past = new Map<string, Past[]>();
    const remember = async (): Promise<void> => {
      for (const item of await world.live()) {
        const version = serverVersion(item.id);
        const known = past.get(item.id) ?? [];
        if (known.some((one) => one.version.dekWrapped === version.dekWrapped)) continue;
        let text = "";
        let count = 0;
        try {
          const opened = await openOwnerItem(new Uint8Array(version.container), b64urlDecode(version.dekWrapped), account);
          // Only a version a device that follows the format could have taken as the note is a text another device can write from: a note's container whose count the package reads (the web's own parseSaveCount), so one with a count missing or in another form, which section 9 refuses, is remembered by its container only. One that cannot be opened, or is not a note's, too.
          if (isNoteMeta(opened.meta)) {
            text = utf8Decode(opened.plaintext);
            count = parseNote(text, item.id).saveCount ?? 0;
            if (count === 0) text = "";
          }
        } catch {
          // A version that cannot be opened is remembered by its container only.
        }
        past.set(item.id, [...known, { version, text, count }]);
      }
    };
    await remember();
    if (TRACING) {
      world.afterStep = async (label): Promise<void> => {
        await remember();
        const out = [`seed ${seed}: ${label}`];
        for (const device of [a, b]) {
          out.push(`  ${device.name} holds: ${(await device.notes()).map((entry) => `[${lines(entry.body).join(" | ")}]`).join(" ; ") || "(no notes)"}`);
          for (const entry of device.cache.state().outbox) {
            const opened = await openEntry(entry, account);
            out.push(`  ${device.name} waits (${entry.state}, count ${entry.save_count}${entry.answers === undefined ? "" : ", answering a refused version"}): [${lines(opened.body).join(" | ")}]`);
          }
          out.push(`  ${device.name} counts: ${JSON.stringify(device.cache.state().counts)}`);
        }
        for (const [id, versions] of past) out.push(`  server held, oldest first: ${versions.map((one) => `${one.text === "" ? "unreadable" : `count ${one.count}`} [${lines(one.text.slice(one.text.indexOf("\n---\n", 4) + 5)).join(" | ")}]`).join(" ; ")}`);
        console.log(out.join("\n"));
      };
    }

    for (let step = 0; step < STEPS; step++) {
      const roll = next();
      const at = `step ${step + 1}`;
      const live = pick(await world.live());
      const readable = (past.get(live?.id ?? "") ?? []).filter((one) => one.text !== "" && one.count > 0);
      if (roll < 0.2) {
        // A device writes, away: a line into a note it holds, or a note of its own.
        const device = pick([a, b])!;
        // In the order of their paths, so that the roll names the same note in every run: the ids of new notes and of copies are random, and a device lists its notes by id.
        const held = [...(await device.notes())].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
        const existing = held.length === 0 || next() < 0.25 ? undefined : pick(held);
        const added = line(device.name);
        await world.step(`${at}: ${device.name} writes a line${existing === undefined ? " into a new note" : ` into ${existing.path}`}, away`, async () => {
          // On the text the device holds now, as an editor saves the file it last saved.
          const body = existing === undefined ? undefined : await latest(device, existing.path);
          await device.edit(existing?.path ?? `note-${written}.md`, body === undefined ? added : plus(body, added));
        });
      } else if (roll < 0.45) {
        const device = pick([a, b])!;
        await world.step(`${at}: ${device.name} comes back`, () => device.sync(false));
      } else if (live === undefined) {
        await world.step(`${at}: a syncs`, () => a.sync(false));
      } else if (roll < 0.57) {
        // The server hands a container back at the item's next revision: the one it holds, or one it had. A device that synced it meets a replay; one that never did, a version it never saw. Sometimes the revision jumps.
        const earlier = readable.length === 0 || next() < 0.5 ? serverVersion(live.id) : pick(readable)!.version;
        await world.step(`${at}: the server hands a container back`, async () => {
          api.handBack(VAULT_1, live.id, earlier);
          if (next() < 0.3) serverItem(live.id).revision += 1 + Math.floor(next() * 3);
        });
      } else if (roll < 0.69) {
        // Another device, never one of ours, saves the note from one of its texts, the latest or an older one, with the count that follows from it.
        const base = pick(readable);
        const added = line("another device");
        if (base !== undefined) {
          const content = plus(base.text, added);
          await api.replace(VAULT_1, live.id, content, { saveCount: base.count + 1 });
          world.edits.push({ by: "another device", lines: [added], content });
        }
        // (With no text a device could have written from, the item is left alone and the step only checks.)
        await world.step(`${at}: the server holds a version another device wrote, from an older text or the latest`, async () => undefined);
      } else if (roll < 0.77) {
        // A version that cannot be read, each way there is.
        const way = Math.floor(next() * 5);
        await world.step(`${at}: the server holds a version that cannot be read`, async () => {
          if (way === 0) {
            await api.replace(VAULT_1, live.id, `---\npath: ${live.path}\n---\nNo count.\n`, { saveCount: null });
          } else if (way === 1) {
            await api.replace(VAULT_1, live.id, "---\npath: a.md\ndx-save-count: 02\n---\nAnother form.\n", { saveCount: null });
          } else if (way === 2) {
            await api.replace(VAULT_1, live.id, `---\npath: ${live.path}\ndx-save-count: 1\n---\nDamaged.\n`, { saveCount: 1 });
            const bytes = Buffer.from(serverItem(live.id).container!);
            bytes[bytes.length - 1] ^= 0xff;
            serverItem(live.id).container = bytes;
          } else if (way === 3) {
            const sealed = await sealItem(new Uint8Array([0xff, 0xfe, 0xfd, 0x00]), noteMeta(live.path, live.id), account);
            try {
              api.handBack(VAULT_1, live.id, { container: sealed.container, dekWrapped: b64urlEncode(sealed.dekWrapped) });
            } finally {
              wipe(sealed.dataKey);
            }
          } else {
            const elsewhere = await api.seal(VAULT_1, "---\npath: x.md\n---\nNot a note.\n", { id: itemId(90), meta: { mime: "text/plain" }, saveCount: null });
            api.state.vaults.get(VAULT_1)!.items.delete(itemId(90));
            api.handBack(VAULT_1, live.id, { container: new Uint8Array(elsewhere.container!), dekWrapped: elsewhere.dekWrapped! });
          }
        });
      } else if (roll < 0.88) {
        await world.step(`${at}: the user deletes ${live.path}`, async () => world.delete(live.id));
      } else {
        // A device brings a note back from its trash.
        const device = pick([a, b])!;
        const id = pick([...past.keys()].filter((one) => device.cache.trash(one) !== null));
        if (id === undefined) await world.step(`${at}: ${device.name} comes back`, () => device.sync(false));
        else await world.step(`${at}: ${device.name} brings a note back from its trash`, () => device.restore(id));
      }
      await remember();
    }
    for (const device of [a, b]) await world.step(`${device.name} comes back at the end`, () => device.sync(false));
  }, 30_000);
});
