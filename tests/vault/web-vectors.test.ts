/**
 * The web app's golden vectors for the vault item format (groups V1 to V14), run against
 * this package's functions. The file is the web's own `lib/vault/vectors.json` at
 * dropitx-io/dropitx `674c8d5`, copied unchanged (tests/vault/SHA256SUMS), and its
 * assertions are the web's own (lib/vault/vectors.test.mjs). The two clients must agree
 * item for item, so a vector that fails here is a finding against this package: the code
 * is fixed, never the vector.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as format from "../../src/vault/format.js";

const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "utf8"));

interface VectorFile {
  groups: Record<string, Record<string, any>[]>;
}

const load = (name: string): Record<string, any> => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const groups = (load("web-vectors.json") as VectorFile).groups;
const each = <T extends Record<string, any>>(group: string): T[][number][] => groups[group] as T[];

/** The digest the vectors file was handed over with, next to the web commit it was taken from. */
const WEB_VECTORS_SHA256 = "01592a58db647bfea561306d4ceb26354ebac928734af5428afdb9922f62df3d";

describe("the fixtures", () => {
  const digestOf = (name: string): string => createHash("sha256").update(readFileSync(new URL(name, import.meta.url))).digest("hex");
  /** Every line of SHA256SUMS as `[digest, file]`; the comment at its top is left out. */
  const sums = (): string[][] =>
    readFileSync(new URL("SHA256SUMS", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.trim().split(/\s+/));

  it("web-vectors.json is the web's own file, unchanged: the digest it came with, and the one SHA256SUMS names", () => {
    expect(digestOf("web-vectors.json")).toBe(WEB_VECTORS_SHA256);
    expect(sums().filter(([, name]) => name === "web-vectors.json")).toEqual([[WEB_VECTORS_SHA256, "web-vectors.json"]]);
  });

  it("every file SHA256SUMS names has the digest it names", () => {
    const lines = sums();
    expect(lines.length).toBeGreaterThan(0);
    for (const [digest, name] of lines) expect(digestOf(name!), name!).toBe(digest);
  });
});

describe("V1: decode", () => {
  it.each(each("V1").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.decodeNoteText(hexToBytes(vector.bytes))).toEqual(vector.expect);
  });
});

describe("V2: split the block from the body", () => {
  it.each(each("V2").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const result = format.splitNoteText(vector.text);
    expect({ block: result.block, body: result.body, problem: result.problem }).toEqual(vector.expect);
  });
});

describe("V3: read the front matter", () => {
  it.each(each("V3").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const result = format.readFrontMatter(vector.block);
    if (vector.expect.ok) {
      expect(result.ok).toBe(true);
      if (vector.expect.entries) expect(result.ok && result.model.entries).toEqual(vector.expect.entries);
    } else {
      expect(result.ok).toBe(false);
      expect(result.ok ? "" : result.code).toBe(vector.expect.code);
    }
  });
});

describe("V4: write the front matter", () => {
  it.each(each("V4").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.writeFrontMatter(vector.model)).toBe(vector.expect);
  });
});

describe("V4R: writing what was read and reading it again gives the same model", () => {
  it.each(each("V4R").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const first = format.readFrontMatter(format.splitNoteText(vector.note).block ?? "");
    expect(first.ok).toBe(true);
    const written = format.writeFrontMatter(first.ok ? first.model : { entries: [] });
    const second = format.readFrontMatter(format.splitNoteText(written).block ?? "");
    expect(second.ok).toBe(true);
    expect(second.ok && second.model.entries).toEqual(first.ok && first.model.entries);
  });
});

describe("V5 and V5C: paths", () => {
  it.each(each("V5").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.isValidPath(vector.path)).toEqual(vector.expect);
  });
  it.each(each("V5C").map((vector) => [vector.name, vector] as const))("rule 3: %s", (_name, vector) => {
    expect(format.isValidPath(vector.path)).toEqual(vector.expect);
  });
});

describe("V5R7: rule 7 against the live notes", () => {
  it.each(each("V5R7").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.pathMeetsRule7(vector.path, vector.livePaths)).toBe(vector.expect);
  });
});

describe("V6: the same path after NFC and full case folding", () => {
  it.each(each("V6").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.samePath(vector.a, vector.b)).toBe(vector.same);
  });
});

describe("V7: the valid and the invalid tags", () => {
  it.each(each("V7").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    for (const tag of vector.tags) {
      const result = format.isValidTag(tag);
      expect(result.valid, JSON.stringify(tag)).toBe(vector.expectValid);
      if (!vector.expectValid) expect(result.valid ? "" : result.code, JSON.stringify(tag)).toBe(vector.code);
    }
  });
});

describe("V7B: body tags", () => {
  it.each(each("V7B").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const tags = format.bodyTags(vector.body);
    if (vector.expect) expect(tags).toEqual(vector.expect);
    if (vector.expectCount !== undefined) {
      expect(tags.length).toBe(vector.expectCount);
      expect(tags.every((tag) => format.isValidTag(tag).valid)).toBe(true);
    }
  });
});

describe("V7F: front matter tags", () => {
  it.each(each("V7F").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const tags = format.frontMatterTags(vector.value);
    if (vector.expect) expect(tags).toEqual(vector.expect);
    if (vector.expectCount !== undefined) expect(tags.length).toBe(vector.expectCount);
  });
});

describe("V8: links", () => {
  it.each(each("V8").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const links = format.findLinks(vector.body);
    if (vector.expect) {
      expect(links.length).toBe(vector.expect.length);
      links.forEach((link, index) => {
        expect({ target: link.target, label: link.label, part: link.part, embed: link.embed }, `[${index}]`).toEqual(vector.expect[index]);
      });
    }
    if (vector.expectCount !== undefined) expect(links.length).toBe(vector.expectCount);
  });
});

describe("V9: resolve links in five steps", () => {
  it.each(each("V9").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.resolveLinkPath(vector.target, vector.livePaths)).toEqual(vector.expect);
  });
});

describe("V10: the save count form", () => {
  it.each(each("V10").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.parseSaveCount(vector.raw)).toEqual(vector.expect);
  });
});

describe("V11: container size", () => {
  it.each(each("V11").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    if (vector.plainLength !== undefined) expect(format.containerLength(vector.plainLength)).toBe(vector.expect);
    else expect(format.textFitsContainer(vector.metaBytes, vector.textLength)).toBe(vector.expectFits);
  });
});

describe("V12: names", () => {
  it.each(each("V12").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    if (vector.dateMs !== undefined) {
      const copy = format.conflictCopyPath(vector.path, new Date(vector.dateMs), vector.taken ?? []);
      if (vector.expect) expect(copy).toBe(vector.expect);
      if (vector.expectFree) expect(copy).toBe(vector.expectFree);
    } else if (vector.taken) {
      expect(format.nextFreePath(vector.path, vector.taken)).toBe(vector.expectFree);
    } else {
      expect(format.unsortedPath(vector.id)).toBe(vector.expect);
    }
  });
});

describe("V13: hostile input stays fast and bounded", () => {
  /** The web's own bound, widened for a runner it shares with other jobs. */
  const TIME_MARGIN = 4;
  it.each(each("V13").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const started = performance.now();
    let links = 0;
    let unreadable = false;
    if (vector.kind === "links") {
      links = format.findLinks(vector.body).length;
    } else {
      const split = format.splitNoteText(vector.note);
      const read = split.block === null ? { ok: false } : format.readFrontMatter(split.block);
      unreadable = !read.ok || split.problem === "fm-no-end";
    }
    const elapsedMs = performance.now() - started;
    if (vector.maxLinks !== undefined) expect(links).toBeLessThanOrEqual(vector.maxLinks);
    if (vector.kind === "note-unreadable") expect(unreadable).toBe(true);
    if (vector.maxMs !== undefined) expect(elapsedMs, `${elapsedMs.toFixed(0)} ms`).toBeLessThan(vector.maxMs * TIME_MARGIN);
  });
});

describe("V14: a note that breaks a rule, one per row of section 8", () => {
  it.each(each("V14").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const result = format.readNote(utf8(vector.note), vector.id, { livePaths: vector.livePaths, metaName: vector.metaName });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const wanted = vector.expect;
    if (wanted.shownPath !== undefined) expect(result.shownPath).toBe(wanted.shownPath);
    if (wanted.problems) expect(result.problems).toEqual(wanted.problems);
    if (wanted.marked !== undefined) expect(result.marked).toBe(wanted.marked);
    if (wanted.body !== undefined) expect(result.body).toBe(wanted.body);
    if (wanted.title !== undefined) expect(result.title).toBe(wanted.title);
    if (wanted.saveCountOk !== undefined) expect(result.saveCount?.ok).toBe(wanted.saveCountOk);
    if (wanted.tags) expect(format.frontMatterTags(format.modelValue(result.frontMatter, "tags"))).toEqual(wanted.tags);
  });
});
