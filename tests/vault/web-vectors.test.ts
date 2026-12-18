/**
 * The web app's golden vectors for the vault item format, run against this package's
 * functions: every group of the file, one test per vector, with the web's own assertions
 * (lib/vault/vectors.test.mjs).
 *
 * The file is the web's own `lib/vault/vectors.json` at dropitx-io/dropitx `b7c41de`
 * (branch feat/vault-item-format-module), copied unchanged, and so is
 * `web-corpus.json` (`lib/vault/corpus-links-expected.json`): the 44 notes of the corpus
 * are part of the format, and their group here is that file. The two clients must agree
 * item for item, so a vector that fails here is a finding against this package: the code
 * is fixed, never the vector.
 *
 * Links, body tags, link resolution, case folding, tag validity and the save count come
 * from the web's own library, copied as is into src/vault/web/ (the first block below
 * proves the copy). The rest of src/vault/format.ts is this package's own reading of the
 * document, and the vectors judge it the same way.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as format from "../../src/vault/format.js";

const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "utf8"));
const digestOf = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const load = (name: string): Record<string, any> => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));

interface VectorFile {
  groups: Record<string, Record<string, any>[]>;
}

const groups = (load("web-vectors.json") as VectorFile).groups;
const corpus = load("web-corpus.json") as { id: string }[];
const each = <T extends Record<string, any>>(group: string): T[][number][] => groups[group] as T[];
/** The web's own bound in milliseconds, widened for a runner it shares with other jobs. */
const TIME_MARGIN = 4;

describe("the fixtures", () => {
  /** Every file SHA256SUMS names, with the digest it names for it. */
  const sums = (file: string): Record<string, string> =>
    Object.fromEntries(
      readFileSync(new URL(file, import.meta.url), "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "" && !line.startsWith("#"))
        .map((line) => line.trim().split(/\s+/))
        .map(([digest, name]) => [name!, digest!]),
    );

  it("web-vectors.json and web-corpus.json are the web's own files, unchanged", () => {
    const named = sums("SHA256SUMS");
    expect(Object.keys(named).sort()).toEqual(["web-corpus.json", "web-vectors.json"]);
    for (const [name, digest] of Object.entries(named)) expect(digestOf(readFileSync(new URL(name, import.meta.url))), name).toBe(digest);
  });

  it("the CORPUS group of the vectors is the corpus file, note for note: the format's own 44 notes", () => {
    expect(groups.CORPUS).toEqual(corpus);
    expect(corpus).toHaveLength(44);
  });
});

describe("the web's format library, copied as is (src/vault/web/)", () => {
  const folder = fileURLToPath(new URL("../../src/vault/web/", import.meta.url));
  /** Each file of the copy: the digest of the copy, and the digest of the web's own file, from the comment line above it. */
  const copies = (): { file: string; here: string; upstream: string }[] => {
    const lines = readFileSync(new URL("../../src/vault/web/SHA256SUMS", import.meta.url), "utf8").split("\n").filter((line) => line.startsWith("# upstream") || /^[0-9a-f]{64}\s/.test(line));
    const out: { file: string; here: string; upstream: string }[] = [];
    for (let index = 0; index < lines.length; index += 2) {
      const upstream = /^# upstream\s+([0-9a-f]{64})\s+(\S+)\s*$/.exec(lines[index] ?? "");
      const here = /^([0-9a-f]{64})\s+(\S+)\s*$/.exec(lines[index + 1] ?? "");
      if (upstream === null || here === null || upstream[2] !== here[2]) throw new Error(`SHA256SUMS is not in its two-line form at its pair number ${index / 2 + 1}`);
      out.push({ file: here[2], here: here[1], upstream: upstream[1] });
    }
    return out;
  };

  it("the folder holds the thirteen .ts files of the web's lib/vault and nothing else but the sums file", () => {
    expect(readdirSync(folder).sort()).toEqual([...copies().map((copy) => copy.file), "SHA256SUMS"].sort());
    expect(copies()).toHaveLength(13);
  });

  it("every file has the digest SHA256SUMS names for it: nothing in the folder was edited here", () => {
    for (const copy of copies()) expect(digestOf(readFileSync(`${folder}${copy.file}`)), copy.file).toBe(copy.here);
  });

  it("every file differs from the web's own only by the import specifier: with `./x.js` turned back into `./x.ts`, it has the upstream digest", () => {
    for (const copy of copies()) {
      const turnedBack = readFileSync(`${folder}${copy.file}`, "utf8").replace(/(from\s+")(\.\/[\w.-]+)\.js(")/g, "$1$2.ts$3");
      expect(digestOf(turnedBack), copy.file).toBe(copy.upstream);
    }
    expect(copies().map((copy) => copy.upstream)).not.toEqual(copies().map((copy) => copy.here));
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
      if (vector.expect.entries) expect(result.ok ? result.model.entries : undefined).toEqual(vector.expect.entries);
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
    expect(second.ok ? second.model.entries : undefined).toEqual(first.ok ? first.model.entries : undefined);
  });
});

describe("V5: paths of the section 5 table and the size edges", () => {
  it.each(each("V5").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.isValidPath(vector.path)).toEqual(vector.expect);
  });
});

describe("V5C: every character of rule 3", () => {
  it.each(each("V5C").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.isValidPath(vector.path)).toEqual(vector.expect);
  });
});

describe("V5R7: rule 7 against the live notes", () => {
  it.each(each("V5R7").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    if (vector.kind === "rule7" || vector.kind === "live") {
      expect(format.pathMeetsRule7(vector.path, vector.livePaths)).toBe(vector.expect);
      if (vector.live !== undefined) expect(format.isLivePath(vector.path, vector.livePaths)).toBe(vector.live);
      return;
    }
    for (const [path, expected] of Object.entries(vector.expect as Record<string, string[]>)) {
      const note = `---\npath: ${path}\ndx-save-count: 1\n---\nbody\n`;
      // As the web reads a vault: the live paths prepared once, and each note read against them.
      const read = format.readNote(utf8(note), `id-${path}`, { livePaths: format.prepareLivePaths(vector.livePaths) });
      expect(read.ok, `${vector.name}: ${path}`).toBe(true);
      expect(read.ok ? read.problems : [], `${vector.name}: ${path}`).toEqual(expected);
    }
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
    const result = format.bodyTags(vector.body);
    expect(result.code).toBe(null);
    const tags = result.tags;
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
    const result = format.findLinks(vector.body);
    expect(result.code).toBe(null);
    const links = result.links;
    if (vector.expect) {
      expect(links.length).toBe(vector.expect.length);
      for (let i = 0; i < vector.expect.length; i += 1) {
        const link = links[i]!;
        expect({ target: link.target, label: link.label, part: link.part, embed: link.embed }, `[${i}]`).toEqual(vector.expect[i]);
      }
    }
    if (vector.expectCount !== undefined) expect(links.length).toBe(vector.expectCount);
  });
});

describe("CORPUS: the 44 notes of the corpus give exactly the links and tags the format names", () => {
  it.each(each("CORPUS").map((note) => [note.id, note] as const))("%s", (_id, note) => {
    const links = format.findLinks(note.body);
    expect(links.code).toBe(null);
    expect(links.links).toEqual(note.links);
    const tags = format.bodyTags(note.body);
    expect(tags.code).toBe(null);
    expect(tags.tags).toEqual(note.tags);
  });
});

describe("V9: resolve links in five steps", () => {
  it.each(each("V9").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.resolveLink(vector.target, vector.livePaths)).toEqual(vector.expect);
  });
});

describe("V10: the save count form", () => {
  it.each(each("V10").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    expect(format.parseSaveCount(vector.raw)).toEqual(vector.expect);
  });
});

describe("V11: container size", () => {
  it.each(each("V11").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    // The web's `containerBytes(plainLength)` is `containerLength` here; `containerBytes` is this package's size of a note text under its meta.
    if (vector.plainLength !== undefined) {
      expect(format.containerLength(vector.plainLength)).toBe(vector.expect);
    } else {
      expect(format.textFitsContainer(vector.metaBytes, vector.textLength)).toBe(vector.expectFits);
    }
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
  it.each(each("V13").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const started = performance.now();
    let links = 0;
    let tags = 0;
    let unreadable = false;
    if (vector.kind === "links") {
      const result = format.findLinks(vector.body);
      expect(result.code).toBe(null);
      links = result.links.length;
    } else if (vector.kind === "body-tags") {
      const result = format.bodyTags(vector.body);
      expect(result.code).toBe(null);
      tags = result.tags.length;
    } else {
      const split = format.splitNoteText(vector.note);
      const read = split.block === null ? { ok: false } : format.readFrontMatter(split.block);
      unreadable = !read.ok || split.problem === "fm-no-end";
    }
    const elapsedMs = performance.now() - started;
    if (vector.linksCount !== undefined) expect(links).toBe(vector.linksCount);
    if (vector.maxLinks !== undefined) expect(links).toBeLessThanOrEqual(vector.maxLinks);
    if (vector.maxTags !== undefined) expect(tags).toBeLessThanOrEqual(vector.maxTags);
    if (vector.kind === "note-unreadable") expect(unreadable).toBe(true);
    if (vector.maxMs !== undefined) expect(elapsedMs, `${elapsedMs.toFixed(0)} ms`).toBeLessThan(vector.maxMs * TIME_MARGIN);
  });
});

describe("V14T: hostile bodies stay fast for both readers", () => {
  it.each(each("V14T").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const started = performance.now();
    const links = format.findLinks(vector.body);
    const tags = format.bodyTags(vector.body);
    const elapsedMs = performance.now() - started;
    expect(links.code).toBe(null);
    expect(tags.code).toBe(null);
    expect(links.links.length).toBeLessThanOrEqual(vector.maxLinks);
    expect(tags.tags.length).toBeLessThanOrEqual(vector.maxTags);
    expect(elapsedMs, `${elapsedMs.toFixed(0)} ms`).toBeLessThan(vector.maxMs * TIME_MARGIN);
  });
});

describe("V15: the prepared indexes meet the time bounds", () => {
  it.each(each("V15").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    if (vector.kind === "readnote") {
      const livePaths = Array.from({ length: vector.live }, (_, i) => `folder/note-${i}.md`);
      const prepared = format.prepareLivePaths(livePaths);
      const started = performance.now();
      for (let i = 0; i < vector.notes; i += 1) {
        const note = `---\npath: folder/note-${i}.md\ntitle: Note ${i}\ntags: [t]\ndx-save-count: 1\n---\nbody [[l]] #tag\n`;
        const read = format.readNote(utf8(note), `id-${i}`, { livePaths: prepared });
        expect(read.ok, vector.name).toBe(true);
      }
      const readMs = performance.now() - started;
      expect(readMs, `${vector.name}: ${readMs.toFixed(0)} ms`).toBeLessThan(vector.maxMs * TIME_MARGIN);
      return;
    }
    const taken = format.prepareTakenPaths(Array.from({ length: vector.taken }, (_, i) => `p/f${i % 100}/name-${i}.md`));
    const started = performance.now();
    const free = format.nextFreePath("p/f0/name-5000.md", taken);
    const copy = format.conflictCopyPath("p/f0/name-5000.md", new Date("2026-12-17T14:30:05Z"), taken);
    const freeMs = performance.now() - started;
    expect(free, vector.name).toBe("p/f0/name-5000 2.md");
    expect(copy.startsWith("p/f0/name-5000 (conflict copy 2026-12-17 143005 UTC)"), vector.name).toBe(true);
    expect(freeMs, `${vector.name}: ${freeMs.toFixed(2)} ms`).toBeLessThan(vector.maxMs * TIME_MARGIN);
  });
});

describe("V14: a note that breaks a rule, one per row of section 8", () => {
  it.each(each("V14").map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const result = format.readNote(utf8(vector.note), vector.id, { livePaths: vector.livePaths, metaName: vector.metaName });
    expect(result.ok).toBe(true);
    const wanted = vector.expect;
    if (!result.ok) return;
    if (wanted.shownPath !== undefined) expect(result.shownPath).toBe(wanted.shownPath);
    if (wanted.problems) expect(result.problems).toEqual(wanted.problems);
    if (wanted.marked !== undefined) expect(result.marked).toBe(wanted.marked);
    if (wanted.body !== undefined) expect(result.body).toBe(wanted.body);
    if (wanted.title !== undefined) expect(result.title).toBe(wanted.title);
    if (wanted.saveCountOk !== undefined) expect(result.saveCount?.ok).toBe(wanted.saveCountOk);
    if (wanted.tags) expect(format.frontMatterTags(format.modelValue(result.frontMatter, "tags"))).toEqual(wanted.tags);
  });
});
