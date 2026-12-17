/**
 * Fixtures for src/vault/format.ts. Every example here is a table row or a sample of
 * dropitx-io/dropitx `docs/vault-item-format.md` (branch feat/vault-item-format-module, at
 * b7c41de). The examples that come from the
 * document name their section, so a reader can check each one. The web's own vectors and
 * corpus, one test per vector, are in tests/vault/web-vectors.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { utf8Encode } from "../../src/crypto/index.js";
import { readNote as webReadNote } from "../../src/vault/web/index.js";
import {
  CONFLICT_COPY_OF_KEY,
  SAVE_COUNT_KEY,
  bodyTags,
  conflictCopy,
  containerBytes,
  fileNameOf,
  isItemId,
  isNotePath,
  isTag,
  linksIn,
  MERGE_MAX_LINES,
  mergeNotes,
  newItemId,
  normalizeTags,
  normalizeVaultName,
  noteMeta,
  notePathProblem,
  parseNote,
  pathCollision,
  pathKey,
  preparePutText,
  resolveLinkId,
  sameNoteText,
  samePath,
  serializeNote,
  tagMatches,
  titleProblem,
  VAULT_NAME_CONTAINER_MAX_BYTES,
  VAULT_NAME_META,
  vaultNameProblem,
  visibleEscapes,
} from "../../src/vault/format.js";
import { itemId } from "../fake-api.js";
import { atItemLimit } from "./fixtures.js";

const ID = itemId(1);


/** Section 4, "The note text". */
const DOC_NOTE = `---
path: projects/alpha/plan.md
title: Alpha plan
tags: [work, project/alpha]
dx-save-count: 4
owner: Dana
estimate-days: 3
---
# Alpha plan

First line of the body.

See [[projects/alpha/risks|the risks]] and [[Standup#Monday]].

Status: #project/alpha #wip
`;
const DOC_BODY = DOC_NOTE.slice(DOC_NOTE.indexOf("---\n", 4) + 4);

const withFrontMatter = (frontMatter: string, body = "Body.\n") => `---\n${frontMatter}---\n${body}`;

describe("section 1 and 3: the item id and the container meta", () => {
  it("a new id is a UUID version 4, lowercase with hyphens, 36 characters, and never derived from the note", () => {
    const id = newItemId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id).toHaveLength(36);
    expect(newItemId()).not.toBe(id);
    expect(isItemId(id)).toBe(true);
  });

  it("an id is accepted only in that shape: nothing else becomes a file name on this machine", () => {
    for (const bad of ["", "plan.md", "../../etc/passwd", "state.json", "lock", "10000000-0000-4000-8000-00000000000", "10000000-0000-4000-8000-0000000000011", "10000000-0000-4000-8000-00000000000G", "10000000-0000-4000-8000-000000000001\n", " 10000000-0000-4000-8000-000000000001"]) {
      expect(isItemId(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isItemId("10000000-0000-4000-8000-000000000001")).toBe(true);
  });

  it("the meta of a note is exactly the document's: the path as the name, Markdown, text", () => {
    const meta = noteMeta("projects/alpha/plan.md");
    expect(JSON.stringify(meta)).toBe('{"v":1,"name":"projects/alpha/plan.md","mime":"text/markdown","kind":"text"}');
    expect(meta).toEqual({ v: 1, name: "projects/alpha/plan.md", mime: "text/markdown", kind: "text" });
  });

  it("a container is 16 + plain_len + 32 x count bytes, with plain_len = 4 + the meta + the text", () => {
    // 4 + 61 bytes of meta + 10 bytes of text = 75; one chunk.
    expect(containerBytes(10, noteMeta("plan.md"))).toBe(16 + 4 + JSON.stringify(noteMeta("plan.md")).length + 10 + 32);
    // Just over one chunk makes a second chunk: 1,048,576 + 1 bytes of plain text.
    const over = containerBytes(1048576 + 1 - 4 - JSON.stringify(noteMeta("plan.md")).length, noteMeta("plan.md"));
    expect(over).toBe(16 + 1048577 + 64);
  });

  it("the vault name's meta is exactly the document's", () => {
    expect(JSON.stringify(VAULT_NAME_META)).toBe('{"v":1,"name":"vault","mime":"text/plain","kind":"text"}');
    expect(VAULT_NAME_CONTAINER_MAX_BYTES).toBe(4096);
  });
});

describe("section 5: the path", () => {
  it.each(["plan.md", "projects/alpha/plan.md", "projects alpha/Plan 2.md", "a/b/c/d/e/f/g.md", "ti\u1ebfng-vi\u1ec7t.md", "x".repeat(252) + ".md", Array.from({ length: 5 }, () => "y".repeat(203)).join("/") + ".md"])("the table and the rules say %s is valid", (path) => {
    expect(notePathProblem(path)).toBeNull();
    expect(isNotePath(path)).toBe(true);
  });

  it.each([
    ["/plan.md", "a slash at the start"],
    ["plan.md/", "a slash at the end"],
    ["projects//plan.md", "an empty segment"],
    ["projects/../plan.md", "a segment that starts with a dot"],
    [".hidden/plan.md", "a segment that starts with a dot"],
    ["ideas/what?.md", "?"],
    ['ideas/what".md', '"'],
    ["ideas/what*.md", "*"],
    ["ideas/what:.md", ":"],
    ["ideas/what<>.md", "< >"],
    ["ideas/what|.md", "|"],
    ["ideas/what\\.md", "a backslash"],
    ["ideas/what#.md", "#"],
    ["ideas/what^.md", "^"],
    ["ideas/[draft].md", "[ and ]"],
    ["notes/plan.markdown", "not .md"],
    ["notes/Plan.MD", ".md in capitals"],
    ["notes/.md", "no name before .md"],
    ["aux.md", "a Windows device name"],
    ["CON.md", "a Windows device name"],
    ["Lpt9.md", "a Windows device name"],
    ["", "empty"],
    [" plan.md", "whitespace at an end"],
    ["plan.md ", "whitespace at an end"],
    ["a\u0000b.md", "a control character"],
    ["a\u007fb.md", "DEL"],
    ["x".repeat(253) + ".md", "a segment over 255 bytes"],
    ["é".repeat(128) + ".md", "a segment over 255 bytes"],
    [Array.from({ length: 5 }, () => "y".repeat(210)).join("/") + ".md", "over 1,024 code points"],
    ["e\u0301tude.md", "not in NFC"],
  ])("the table and the rules say %s is not valid (%s)", (path) => {
    expect(notePathProblem(path), path).not.toBeNull();
    expect(isNotePath(path)).toBe(false);
  });

  it("a device name is refused in any mix of cases, and only as the whole name", () => {
    for (const name of ["con", "PRN", "Aux", "nul", "com1", "COM9", "lpt1", "LPT9"]) expect(isNotePath(`${name}.md`), name).toBe(false);
    for (const fine of ["conclusion.md", "auxiliary.md", "con/plan.md", "aux/plan.md", "com10.md", "console.md", "lpt.md", "com.md", "nulex.md", "conx.1.md"]) expect(notePathProblem(fine), fine).toBeNull();
    // The name before its first dot counts too (round 2), and so do the superscript digits.
    for (const bad of ["nul.x.md", "con.1.md", "com¹.md", "LPT³.md", "aux..md".replace("..md", ".a.md")]) expect(notePathProblem(bad), bad).not.toBeNull();
  });

  it("two paths are the same path when they are equal after NFC and lower-casing", () => {
    expect(samePath("Plan.md", "plan.md")).toBe(true);
    expect(samePath("Projects/plan.md", "projects/plan.md")).toBe(true);
    expect(samePath("e\u0301tude.md", "\u00e9tude.md")).toBe(true);
    expect(pathKey("\u00e9tude.md")).toBe(pathKey("E\u0301tude.md"));
    expect(samePath("plan.md", "plans.md")).toBe(false);
    expect(samePath("a/plan.md", "b/plan.md")).toBe(false);
  });

  it("the file name of a path is its last segment without .md", () => {
    expect(fileNameOf("projects/alpha/plan.md")).toBe("plan");
    expect(fileNameOf("plan.md")).toBe("plan");
  });
});

describe("section 6: title, tags and properties", () => {
  it.each(["work", "project/alpha", "_draft", "a-b", "việt-nam", "café", "3/4", "a".repeat(100), "2026a"])("%s is a valid tag", (tag) => {
    expect(isTag(tag), tag).toBe(true);
  });

  it.each([
    ["", "empty"],
    ["/a", "an empty part"],
    ["a/", "an empty part"],
    ["a//b", "an empty part"],
    ["2026", "only digits"],
    ["00", "only digits"],
    ["a b", "a space"],
    ["a#b", "#"],
    ["a.b", "a dot"],
    ["a:b", "a colon"],
    ["a".repeat(101), "over 100 code points"],
    ["e\u0301", "not in NFC"],
    ["a\\b", "a backslash"],
  ])("%s is not a valid tag (%s)", (tag) => {
    expect(isTag(tag), tag).toBe(false);
  });

  it("the list keeps valid tags only, removes duplicates after NFC and lower-casing, keeps their order, and stops at 100", () => {
    // A tag that is not in NFC is not valid (section 6), so it is left out.
    expect(normalizeTags(["Work", "work", "WORK", "project/alpha", "cafe\u0301", "caf\u00e9", "2026", "a b", "/x", "ok"])).toEqual(["Work", "project/alpha", "caf\u00e9", "ok"]);
    expect(normalizeTags(["tag", "TAG"])).toEqual(["tag"]);
    const many = Array.from({ length: 130 }, (_, i) => `t${i}`);
    const kept = normalizeTags(many);
    expect(kept).toHaveLength(100);
    expect(kept.at(-1)).toBe("t99");
    // A duplicate does not use up a place.
    expect(normalizeTags([...many.slice(0, 99), "t1", "t99", "t100"])).toHaveLength(100);
  });

  it("a search for a tag also matches the tags nested under it, and not the other way round", () => {
    expect(tagMatches("project/alpha", "project")).toBe(true);
    expect(tagMatches("project", "project")).toBe(true);
    expect(tagMatches("project/alpha/plan", "project")).toBe(true);
    expect(tagMatches("project", "project/alpha")).toBe(false);
    expect(tagMatches("projects", "project")).toBe(false);
    expect(tagMatches("Project/Alpha", "PROJECT")).toBe(true);
  });

  it("the tags of the document's body example: # at the start of a line or after whitespace, and the rules that leave one out", () => {
    // Body tags are the web's own pass: it answers the tags and a code, null when the pass ran.
    expect(bodyTags("Status: #project/alpha #wip. Not tags: #2026, a#b, \\#x.")).toEqual({ code: null, tags: ["project/alpha", "wip"] });
    expect(bodyTags("#at-line-start\n\t#after-a-tab\nword#not\nx #yes")).toEqual({ code: null, tags: ["at-line-start", "after-a-tab", "yes"] });
  });

  it("a # inside a code block, an inline code span or the like is not a tag", () => {
    const body = ["```md", "#inside-fence", "```", "", "`#inline` after `x` #real", "~~~", "#tilde-fence", "~~~", "~~ #not-a-fence", "`` a # b ``", "#last"].join("\n");
    expect(bodyTags(body)).toEqual({ code: null, tags: ["real", "not-a-fence", "last"] });
  });
});

describe("section 4: reading the note text", () => {
  it("parses the document's example: path, title, tags, the two dx-free properties, the body and the save count", () => {
    const note = parseNote(DOC_NOTE, ID);
    expect(note).toMatchObject({
      path: "projects/alpha/plan.md",
      title: "Alpha plan",
      titleIsSet: true,
      tags: ["work", "project/alpha", "wip"],
      frontTags: ["work", "project/alpha"],
      properties: { owner: "Dana", "estimate-days": 3 },
      saveCount: 4,
      conflictCopyOf: null,
      unsorted: false,
      content: DOC_NOTE,
    });
    expect(note.body).toBe(DOC_BODY);
  });

  it("a single tags string is a list of one, and a value the core schema reads keeps its type", () => {
    const note = parseNote(
      withFrontMatter("path: a.md\ntags: work\nyes: yes\nnum: 3\nratio: 1.5\non: true\noff: false\nnone: null\ndate: 2026-12-17\nlist: [1, two]\nnested:\n  a: 1\n"),
      ID,
    );
    expect(note.tags).toEqual(["work"]);
    expect(note.properties).toEqual({ yes: "yes", num: 3, ratio: 1.5, on: true, off: false, none: null, date: "2026-12-17", list: [1, "two"], nested: { a: 1 } });
  });

  it("the front matter is over 65,536 bytes: its end line is outside them, so there is no block and the whole text is the body, under Unsorted", () => {
    const big = `long: "${"x".repeat(70_000)}"\n`;
    const content = withFrontMatter(`path: a.md\n${big}`, "Body.\n");
    const note = parseNote(content, ID);
    expect(note).toMatchObject({ path: `Unsorted/${ID}.md`, title: ID, body: content, unsorted: true, tags: [], properties: {}, saveCount: null, problems: ["front-matter-unreadable"], marked: true });
  });
});

describe("section 8: reading a note that breaks a rule", () => {
  const unsorted = (content: string, body: string) => {
    const note = parseNote(content, ID);
    expect(note).toMatchObject({ path: `Unsorted/${ID}.md`, title: ID, titleIsSet: false, body, tags: [], properties: {}, saveCount: null, conflictCopyOf: null, unsorted: true, content });
    return note;
  };

  it("no front matter at byte 0: the note is body text under Unsorted/<id>.md", () => {
    unsorted("# Just a title\n\nSome text.\n", "# Just a title\n\nSome text.\n");
    unsorted("", "");
  });

  it("a byte order mark at the start is removed before the block is looked for, so the front matter after it is read", () => {
    const content = withFrontMatter("path: a.md\ndx-save-count: 1\n", "Body.\n");
    expect(parseNote(`\uFEFF${content}`, ID)).toMatchObject({ path: "a.md", title: "a", body: "Body.\n", content, unsorted: false, saveCount: 1, problems: [] });
  });

  it("the front matter is not a YAML mapping: the body only", () => {
    unsorted(withFrontMatter("- a\n- b\n"), "Body.\n");
    unsorted(withFrontMatter("just text\n"), "Body.\n");
    unsorted("---\n---\nBody.\n", "Body.\n");
  });

  it("a key that appears twice, a tag outside the core schema, an anchor or an alias make the front matter invalid", () => {
    unsorted(withFrontMatter("path: a.md\npath: b.md\n"), "Body.\n");
    unsorted(withFrontMatter("path: a.md\nwho: !who Dana\n"), "Body.\n");
    unsorted(withFrontMatter("path: a.md\nwho: !!who Dana\n"), "Body.\n");
    unsorted(withFrontMatter("path: a.md\nwhen: !!timestamp 2026-12-17\n"), "Body.\n");
    unsorted(withFrontMatter("path: a.md\na: &x 1\nb: *x\n"), "Body.\n");
    unsorted(withFrontMatter("path: a.md\na: &x [1, 2]\n"), "Body.\n");
    unsorted(withFrontMatter("path: a.md\na: &x {k: v}\n"), "Body.\n");
  });

  it("a core-schema tag is inside the core schema", () => {
    expect(parseNote(withFrontMatter("path: a.md\nn: !!str 1\n"), ID)).toMatchObject({ path: "a.md", unsorted: false, properties: { n: "1" } });
  });

  it("reading a broken front matter prints nothing: not a tag name, not a key, not a value", () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const text of [
        withFrontMatter("path: a.md\nsecret-path-value: !secret-tag secret-value\n"),
        withFrontMatter("path: a.md\nsecret-path-value: 1\nsecret-path-value: 2\n"),
        withFrontMatter("path: a.md\n\tsecret-path-value: 1\n"),
      ]) {
        expect(parseNote(text, ID).unsorted).toBe(true);
      }
      expect(emitWarning).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it("path missing, not a string, or not valid: the note is filed under Unsorted, and its other keys stay properties", () => {
    for (const path of ["", "path: [a, b]\n", "path: 7\n", "path: /leading-slash.md\n", "path: notes/plan.MD\n"]) {
      const note = parseNote(withFrontMatter(`${path}title: Kept\ntags: [work]\nowner: Dana\n`, "Body. #here\n"), ID);
      expect(note, path).toMatchObject({ path: `Unsorted/${ID}.md`, title: "Kept", titleIsSet: true, tags: ["work", "here"], properties: { owner: "Dana" }, body: "Body. #here\n", unsorted: true });
    }
    // With no title either, it is the name of the Unsorted path.
    expect(parseNote(withFrontMatter("owner: Dana\n"), ID)).toMatchObject({ title: ID, titleIsSet: false, properties: { owner: "Dana" }, unsorted: true });
  });

  it("title missing, empty, not a string, over 255 code points or on two lines: the last segment without .md", () => {
    for (const title of ["title:\n", "title: ''\n", "title: 7\n", "title: [a]\n", `title: "${"t".repeat(256)}"\n`, 'title: "two\\nlines"\n']) {
      expect(parseNote(withFrontMatter(`path: projects/alpha/plan.md\n${title}`), ID).title, title).toBe("plan");
    }
    const set = parseNote(withFrontMatter(`path: projects/alpha/plan.md\ntitle: "${"t".repeat(255)}"\n`), ID);
    expect(set.title).toBe("t".repeat(255));
    expect(set.titleIsSet).toBe(true);
  });

  it("a title is refused with the rule it breaks: a line break, more than 255 code points, whitespace at an end, or a character rule 3 of section 5 forbids", () => {
    expect(titleProblem("Plan")).toBeNull();
    // 255 code points, whatever their UTF-16 length.
    expect(titleProblem("\u{1D11E}".repeat(255))).toBeNull();
    expect(titleProblem("One\nTwo")).toBe("The title has a line break in it: a title is one line.");
    expect(titleProblem("One\rTwo")).toBe("The title has a line break in it: a title is one line.");
    expect(titleProblem("x".repeat(256))).toBe("The title is over 255 characters (256).");
    expect(titleProblem("Padded ")).toBe("The title has whitespace at one of its ends.");
    for (const bad of ["Plan\u001b[31m", "Plan\u202E", "Plan\u200B", "Plan\uFEFF", "Plan\u00AD", "Plan\u3164"]) {
      expect(titleProblem(bad), JSON.stringify(bad)).toBe("The title has a character that is not allowed in it (a control, format or invisible one).");
    }
  });

  it("dx-save-count missing or not a whole number of 1 or more: the note opens without one", () => {
    for (const count of ["", `${SAVE_COUNT_KEY}: 0\n`, `${SAVE_COUNT_KEY}: -1\n`, `${SAVE_COUNT_KEY}: 1.5\n`, `${SAVE_COUNT_KEY}: 04\n`, `${SAVE_COUNT_KEY}: 1_000\n`, `${SAVE_COUNT_KEY}: 1e3\n`, `${SAVE_COUNT_KEY}: four\n`]) {
      expect(parseNote(withFrontMatter(`path: a.md\n${count}`), ID).saveCount, count).toBeNull();
      expect(parseNote(withFrontMatter(`path: a.md\n${count}`), ID).problems, count).toContain("save-count-invalid");
    }
    // Over the largest count a version may carry.
    expect(parseNote(withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: 9007199254740992\n`), ID).saveCount).toBeNull();
    // A count in quotes is the count: the web app's own reader gives `"4"` and `'4'` the value 4, and the two clients read alike.
    expect(parseNote(withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: "4"\n`), ID)).toMatchObject({ saveCount: 4, problems: [] });
    expect(parseNote(withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: '4'\n`), ID)).toMatchObject({ saveCount: 4, problems: [] });
    // A tag on a plain count does not change it.
    expect(parseNote(withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: !!int 12\n`), ID)).toMatchObject({ saveCount: 12, problems: [] });
    expect(parseNote(withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: 12\n${CONFLICT_COPY_OF_KEY}: ${itemId(9)}\n`), ID)).toMatchObject({ saveCount: 12, conflictCopyOf: itemId(9) });
  });

  it("the count is read as the web's own reader reads it: the raw scalar of the library's readFrontMatter through its parseSaveCount", () => {
    const spellings: [string, string][] = [
      ["4", "4\n"],
      ['"4"', '"4"\n'],
      ["'4'", "'4'\n"],
      ["a block, stripped", "|-\n  4\n"],
      ["a block, clipped", "|\n  4\n"],
      ["a trailing comment", "4 # four\n"],
      ["04", "04\n"],
      ["1_000", "1_000\n"],
      ["1.0", "1.0\n"],
      ["1e3", "1e3\n"],
      ['"04"', '"04"\n'],
      ["0", "0\n"],
      ["null", "null\n"],
      ["no value", "\n"],
    ];
    /** What a reader makes of the count in `text`. */
    const read = (text: string): { saveCount: number | null; invalid: boolean } => {
      const note = parseNote(text, ID);
      return { saveCount: note.saveCount, invalid: note.problems.includes("save-count-invalid") };
    };
    for (const [name, spelling] of spellings) {
      const text = withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: ${spelling}`);
      const web = webReadNote(utf8Encode(text), ID);
      const expected = { saveCount: web.ok && web.saveCount?.ok ? web.saveCount.value : null, invalid: web.ok && !web.saveCount?.ok };
      expect(read(text), name).toEqual(expected);
    }
    const missing = withFrontMatter("path: a.md\n");
    const webMissing = webReadNote(utf8Encode(missing), ID);
    expect(read(missing)).toEqual({ saveCount: null, invalid: webMissing.ok && !webMissing.saveCount?.ok });
  });

  it("a tag that is not valid is left out of the index; the text is not changed", () => {
    const content = withFrontMatter("path: a.md\ntags: [work, 2026, a b, /x, project/alpha]\n", "See #ok and #2026 and a#b.\n");
    const note = parseNote(content, ID);
    expect(note.tags).toEqual(["work", "project/alpha", "ok"]);
    expect(note.content).toBe(content);
  });

  it("the two tag lists stay apart: at most 100 in the front matter and at most 1,000 in the body, all of them indexed", () => {
    // 1,100 body tags: the first 1,000 are tags of the note (section 6); the rest stay text.
    const body = `${Array.from({ length: 1100 }, (_, i) => `#t${i}`).join(" ")}\n`;
    const many = parseNote(withFrontMatter("path: a.md\n", body), ID);
    expect(many.tags).toHaveLength(1000);
    expect([many.tags[0], many.tags[999]]).toEqual(["t0", "t999"]);
    expect(many.tags).not.toContain("t1000");
    // 100 tags in the front matter and 3 in the body: 103, the front matter's first, and a body tag that
    // is one of them (after NFC and full case folding) is not listed twice.
    const front = Array.from({ length: 100 }, (_, i) => `f${i}`);
    const both = parseNote(withFrontMatter(`path: a.md\ntags: [${front.join(", ")}]\n`, "See #b1 and #b2.\n\n#B3, #b3 again, and #f0.\n"), ID);
    expect(both.tags).toHaveLength(103);
    expect(both.tags.slice(0, 100)).toEqual(front);
    expect(both.tags.slice(100)).toEqual(["b1", "b2", "B3"]);
    expect(both.frontTags).toEqual(front);
  });

  it("dx- keys are kept apart from the user's properties, and are not properties", () => {
    const note = parseNote(withFrontMatter(`path: a.md\n${SAVE_COUNT_KEY}: 2\n${CONFLICT_COPY_OF_KEY}: ${itemId(3)}\ndx-later: anything\nowner: Dana\n`), ID);
    expect(note.properties).toEqual({ owner: "Dana" });
    expect(note.saveCount).toBe(2);
    expect(note.conflictCopyOf).toBe(itemId(3));
  });
});

describe("section 4: how a client writes the front matter", () => {
  it("writes the document's example: path, title, tags in flow style, the dx keys, then the properties in their order", () => {
    const text = serializeNote(
      { path: "projects/alpha/plan.md", title: "Alpha plan", tags: ["work", "project/alpha"], saveCount: 4, properties: { owner: "Dana", "estimate-days": 3 } },
      DOC_BODY,
    );
    expect(text).toBe(DOC_NOTE);
  });

  it("the fixtures parse and serialize back to the same note", () => {
    const note = parseNote(DOC_NOTE, ID);
    // The front matter's own tags go back into the front matter; body tags stay in the body.
    const again = parseNote(serializeNote({ path: note.path, title: note.title, tags: note.frontTags, saveCount: note.saveCount, properties: note.properties }, note.body), ID);
    expect(again).toEqual(note);
    expect(serializeNote({ path: note.path, title: note.title, tags: note.frontTags, saveCount: note.saveCount, properties: note.properties }, note.body)).toBe(DOC_NOTE);
  });

  it("title and tags are left out when they are not set, and a new note is never empty", () => {
    expect(serializeNote({ path: "plan.md", saveCount: 1 }, "")).toBe("---\npath: plan.md\ndx-save-count: 1\n---\n");
  });

  it("a string is written plain only when YAML 1.2 and YAML 1.1 both read it back as that same string, and double-quoted otherwise", () => {
    const note = serializeNote(
      {
        path: "plan.md",
        title: "123",
        tags: [],
        properties: { plain: "yes", number: "3", flag: "true", nothing: "null", hash: "#x", colon: "the plan: part 2", quote: 'say "hi"', both: 'say "hi" then: go', multi: "one\ntwo", empty: "", lead: " x" },
      },
      "",
    );
    const front = note.slice(0, note.indexOf("\n---\n", 4));
    // `yes` reads back as a boolean under YAML 1.1, so it is quoted, as `3`, `true` and `null` are under both.
    expect(front).toBe(
      [
        "---",
        "path: plan.md",
        'title: "123"',
        'plain: "yes"',
        'number: "3"',
        'flag: "true"',
        'nothing: "null"',
        'hash: "#x"',
        'colon: "the plan: part 2"',
        'quote: say "hi"',
        'both: "say \\"hi\\" then: go"',
        'multi: "one\\ntwo"',
        'empty: ""',
        'lead: " x"',
      ].join("\n"),
    );
    expect(parseNote(note, ID).properties).toEqual({ plain: "yes", number: "3", flag: "true", nothing: "null", hash: "#x", colon: "the plan: part 2", quote: 'say "hi"', both: 'say "hi" then: go', multi: "one\ntwo", empty: "", lead: " x" });
  });

  it("no line folding: a long value stays on its line", () => {
    const long = "word ".repeat(60).trim();
    const text = serializeNote({ path: "plan.md", properties: { long, list: ["one two", "three four"] } }, "");
    expect(text.split("\n").filter((line) => line.includes("word word"))).toHaveLength(1);
    expect(parseNote(text, ID).properties).toEqual({ long, list: ["one two", "three four"] });
  });

  it("a nested value is written as it reads back", () => {
    const properties = { nested: { a: 1, b: ["x", "y"] }, of: [1, true, null, "s"] };
    const text = serializeNote({ path: "plan.md", properties }, "");
    expect(parseNote(text, ID).properties).toEqual(properties);
  });

  it("when a client saves, CRLF and a lone CR become LF and nothing else in the text changes", () => {
    expect(serializeNote({ path: "plan.md" }, "a\r\nb\rc\n")).toBe("---\npath: plan.md\n---\na\nb\nc\n");
    // A U+FEFF inside the body is a character of the text, not a byte order mark.
    expect(serializeNote({ path: "plan.md" }, "x\uFEFFy")).toBe("---\npath: plan.md\n---\nx\uFEFFy");
  });
});

describe("the text a put saves", () => {
  it("a file without front matter gets the path and the save count before its first line; its text is the body", () => {
    const result = preparePutText("# Title\r\n\r\nText\r\n", "ideas/note.md", 1);
    expect(result).toEqual({ content: "---\npath: ideas/note.md\ndx-save-count: 1\n---\n# Title\n\nText\n" });
  });

  it("a byte order mark at byte 0 is dropped, so the front matter is where it must start", () => {
    expect(preparePutText(`\uFEFF${withFrontMatter("path: a.md\n", "Body.\r\n")}`, "a.md", 1)).toEqual({ content: "---\npath: a.md\ndx-save-count: 1\n---\nBody.\n" });
  });

  it("a file with front matter keeps it as it is (key order and comments too) and gets the new save count", () => {
    const file = withFrontMatter(`# my notes\ntitle: First\npath: ideas/note.md\n${SAVE_COUNT_KEY}: 4\nowner: Dana # me\n`, "Body.\n");
    const result = preparePutText(file, "ideas/note.md", 5);
    expect(result).toEqual({
      content: "---\n# my notes\ntitle: First\npath: ideas/note.md\ndx-save-count: 5\nowner: Dana # me\n---\nBody.\n",
    });
  });

  it("a file whose front matter has no save count yet gets one", () => {
    expect(preparePutText(withFrontMatter("path: a.md\n", "Body.\n"), "a.md", 1)).toEqual({
      content: "---\npath: a.md\ndx-save-count: 1\n---\nBody.\n",
    });
  });

  it("the path given on the command line is the note's path: the file's spelling gives way to it when the two fold equal or the file's path is not valid; a valid path that is another path is a mismatch", () => {
    const composed = "ti\u1EBFng-vi\u1EC7t";
    const decomposed = composed.normalize("NFD");
    expect(decomposed).not.toBe(composed);
    expect(isNotePath(`ideas/${decomposed}.md`)).toBe(false);
    // Another Unicode form, or another case: the command line's spelling is written in place of the file's.
    expect(preparePutText(withFrontMatter(`path: ideas/${decomposed}.md\ntitle: Ghi ch\u00FA\n`), `ideas/${composed}.md`, 1)).toEqual({
      content: `---\npath: ideas/${composed}.md\ntitle: Ghi ch\u00FA\ndx-save-count: 1\n---\nBody.\n`,
    });
    expect(preparePutText(withFrontMatter("path: Ideas/Note.md\n"), "ideas/note.md", 2)).toEqual({ content: "---\npath: ideas/note.md\ndx-save-count: 2\n---\nBody.\n" });
    // A path that is not valid is replaced too, wherever its key stands; the other keys and their comments stay.
    expect(preparePutText(withFrontMatter("title: First\npath: ideas/what?.md # mine\nowner: Dana\n"), "ideas/note.md", 2)).toEqual({
      content: "---\ntitle: First\npath: ideas/note.md # mine\nowner: Dana\ndx-save-count: 2\n---\nBody.\n",
    });
    // No path, or one that is not a string: the command line's is written as the first key.
    expect(preparePutText(withFrontMatter("title: First\nowner: Dana\n"), "a.md", 1)).toEqual({ content: "---\npath: a.md\ntitle: First\nowner: Dana\ndx-save-count: 1\n---\nBody.\n" });
    expect(preparePutText(withFrontMatter("path: [a]\nowner: Dana\n"), "a.md", 1)).toEqual({ content: "---\npath: a.md\nowner: Dana\ndx-save-count: 1\n---\nBody.\n" });
    // A valid path that is another path than the command line's is a mismatch.
    expect(preparePutText(withFrontMatter("path: other.md\n"), "ideas/note.md", 2)).toEqual({ mismatch: "other.md" });
    expect(preparePutText(withFrontMatter("path: ideas/note.md\n"), "other.md", 2)).toEqual({ mismatch: "ideas/note.md" });
  });

  it("a file whose front matter cannot be read is saved as body text under the given path", () => {
    const file = withFrontMatter("path: a.md\npath: b.md\n", "Body.\n");
    expect(preparePutText(file, "a.md", 1)).toEqual({ content: `---\npath: a.md\ndx-save-count: 1\n---\n${file}` });
  });
});

describe("section 9: the name of a conflict copy", () => {
  const NOW = new Date("2026-12-17T14:30:05Z");
  const never = () => false;

  it("inserts ` (conflict copy <date> <time> UTC)` before .md, read from the clock at the moment of the copy, and the title gets ` (conflict copy)`", () => {
    const note = parseNote(DOC_NOTE, ID);
    const copy = conflictCopy(note, ID, NOW, never);
    expect(copy.path).toBe("projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md");
    const parsed = parseNote(copy.content, itemId(50));
    expect(parsed).toMatchObject({
      path: copy.path,
      title: "Alpha plan (conflict copy)",
      titleIsSet: true,
      tags: ["work", "project/alpha", "wip"],
      properties: { owner: "Dana", "estimate-days": 3 },
      saveCount: 1,
      conflictCopyOf: ID,
    });
    expect(parsed.body).toBe(note.body);
    // The reserved keys come first, in the document's order.
    expect(copy.content.split("\n").slice(0, 7)).toEqual(["---", `path: ${copy.path}`, "title: Alpha plan (conflict copy)", "tags: [work, project/alpha]", "dx-save-count: 1", `dx-conflict-copy-of: ${ID}`, "owner: Dana"]);
  });

  it("when that path is taken, add ` 2`, ` 3` and so on after UTC, inside the brackets", () => {
    const note = parseNote(DOC_NOTE, ID);
    const taken = new Set(["projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md", "projects/alpha/plan (conflict copy 2026-12-17 143005 UTC 2).md"]);
    expect(conflictCopy(note, ID, NOW, (path) => taken.has(path)).path).toBe("projects/alpha/plan (conflict copy 2026-12-17 143005 UTC 3).md");
    // The same path after NFC and full case folding is taken too.
    expect(conflictCopy(note, ID, NOW, (path) => path.toUpperCase() === taken.values().next().value!.toUpperCase()).path).toBe(
      "projects/alpha/plan (conflict copy 2026-12-17 143005 UTC 2).md",
    );
  });

  it("a note that had no title gets none, and one without valid front matter is written with its text as the body", () => {
    const plain = parseNote(withFrontMatter("path: plan.md\n", "Body.\n"), ID);
    const copy = conflictCopy(plain, ID, NOW, never);
    expect(copy.content).toBe("---\npath: plan (conflict copy 2026-12-17 143005 UTC).md\ndx-save-count: 1\ndx-conflict-copy-of: 10000000-0000-4000-8000-000000000001\n---\nBody.\n");

    const loose = parseNote("# No front matter\n\ntext\n", ID);
    const looseCopy = conflictCopy(loose, ID, NOW, never);
    expect(looseCopy.path).toBe(`Unsorted/${ID} (conflict copy 2026-12-17 143005 UTC).md`);
    expect(looseCopy.content).toBe(`---\npath: ${looseCopy.path}\ndx-save-count: 1\ndx-conflict-copy-of: ${ID}\n---\n# No front matter\n\ntext\n`);
  });

  it("the copy is marked as the copy of the item it was split from, and its count starts at 1 even when the note had one", () => {
    const note = parseNote(withFrontMatter(`path: plan.md\ntitle: T\n${SAVE_COUNT_KEY}: 9\n${CONFLICT_COPY_OF_KEY}: ${itemId(2)}\n`), ID);
    const copy = parseNote(conflictCopy(note, itemId(77), NOW, never).content, itemId(50));
    expect(copy).toMatchObject({ saveCount: 1, conflictCopyOf: itemId(77) });
  });

  it("a long name is cut so the copy's path is still a valid path", () => {
    const note = parseNote(withFrontMatter(`path: ${"x".repeat(250)}.md\n`), ID);
    const copy = conflictCopy(note, ID, NOW, never);
    expect(notePathProblem(copy.path)).toBeNull();
    expect(copy.path.startsWith("x".repeat(200))).toBe(true);
    expect(copy.path.endsWith(" (conflict copy 2026-12-17 143005 UTC).md")).toBe(true);
  });

  it("comments and the user's own properties survive the copy", () => {
    const note = parseNote(withFrontMatter("# plan notes\npath: plan.md\ntitle: Plan\nestimate: 3\nowner: Dana # who\n"), ID);
    const copy = conflictCopy(note, ID, NOW, never);
    expect(copy.content).toContain("# plan notes");
    expect(copy.content).toContain("owner: Dana # who");
  });
});

describe("the same text, for a conflict", () => {
  it("two texts are the same text when they differ only in the save count each save writes", () => {
    expect(sameNoteText("---\npath: a.md\ndx-save-count: 3\n---\nBody.\n", "---\npath: a.md\ndx-save-count: 9\n---\nBody.\n")).toBe(true);
    expect(sameNoteText("---\npath: a.md\n---\nBody.\n", "---\npath: a.md\ndx-save-count: 2\n---\nBody.\n")).toBe(true);
    expect(sameNoteText("---\npath: a.md\ntitle: T\ndx-save-count: 1\nowner: Dana\n---\nBody.\n", "---\npath: a.md\ntitle: T\ndx-save-count: 4\nowner: Dana\n---\nBody.\n")).toBe(true);
  });

  it.each([
    ["a character of the body", "---\npath: a.md\n---\nBody.\n", "---\npath: a.md\n---\nBody."],
    ["the path", "---\npath: a.md\n---\nBody.\n", "---\npath: b.md\n---\nBody.\n"],
    ["a comment", "---\npath: a.md\n# mine\n---\nBody.\n", "---\npath: a.md\n---\nBody.\n"],
    ["a body line that starts like the key", "---\npath: a.md\n---\ndx-save-count: 5.\n", "---\npath: a.md\n---\ndx-save-count: 6.\n"],
    ["text without front matter", "dx-save-count: 1\n", "dx-save-count: 2\n"],
  ])("not the same text when they differ in %s", (_why, left, right) => {
    expect(sameNoteText(left, right)).toBe(false);
  });
});

describe("the document's second round (7acdeb3)", () => {
  it("no control, format, separator or lone surrogate character, and no noncharacter, in a path", () => {
    for (const bad of ["a\u200Eb.md", "a\u202Eb.md", "a\u200Bb.md", "a\u2028b.md", "a\u2029b.md", "a\uD800b.md", "a\u0001b.md", "a\uFDD0b.md", "a\uFFFEb.md", "a\u{1FFFE}b.md", "a\u{10FFFF}b.md", "a\u{FDEF}b.md"]) {
      expect(isNotePath(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const fine of ["a\u00A0b.md", "a\uFEFFb.md".replace("\uFEFF", "\uFF01"), "ti\u1ebfng.md", "a\u2764b.md"]) expect(notePathProblem(fine), JSON.stringify(fine)).toBeNull();
  });

  it("two paths are the same path after full case folding: stra\u00dfe.md and strasse.md, fi.md and the ligature", () => {
    expect(samePath("stra\u00dfe.md", "strasse.md")).toBe(true);
    expect(samePath("fi.md", "\uFB01.md")).toBe(true);
    expect(samePath("\uFB00aml.md", "ffaml.md")).toBe(true);
    expect(samePath("o\uFB03ce.md", "office.md")).toBe(true);
    expect(samePath("STRASSE.md", "stra\u00dfe.MD")).toBe(true);
    expect(samePath("plan.md", "plans.md")).toBe(false);
    expect(tagMatches("ProjeKT/Alpha", "projekt")).toBe(true);
  });

  it("a title has no whitespace at its ends and no unsafe character or noncharacter; else it is the file name", () => {
    for (const title of ['title: " padded "\n', 'title: "a\u200Eb"\n', 'title: "a\u202Eb"\n', 'title: "a\uFDD0b"\n', 'title: "a\tb"\n']) {
      expect(parseNote(withFrontMatter(`path: plan.md\n${title}`), ID).title, title).toBe("plan");
    }
    expect(validTitleExport("Kept \u00A0 title")).toBe("Kept \u00A0 title");
  });

  it("a vault name holds no format character either", () => {
    expect(vaultNameProblem("a\u200Eb")).not.toBeNull();
    expect(vaultNameProblem("a\u200Bb")).not.toBeNull();
    expect(vaultNameProblem("a\uFDD0b")).not.toBeNull();
  });

  it("an odd number of backslashes turns a link off and an even number leaves it on; a target over 1,024 code points is text", () => {
    const link = (backslashes: number, target: string): string => `${"\\".repeat(backslashes)}[[${target}]]`;
    expect(linksIn([link(0, "on0"), link(1, "off1"), link(2, "on2"), link(3, "off3"), link(4, "on4")].join(" ")).map((found) => found.target)).toEqual(["on0", "on2", "on4"]);
    expect(linksIn(`[[${"a".repeat(1024)}]] [[${"a".repeat(1025)}]]`).map((link) => link.target)).toEqual(["a".repeat(1024)]);
  });

  it("the line numbers cost one walk of the body, whatever the number of links: a long note with many links is read in time", () => {
    // Over 4 MiB of text with a link on every second line: the pass reads 1,000 of them, the most it reads, each far from the start.
    const line = `${"x".repeat(4092)}\n[[a]]\n`;
    const body = line.repeat(1040);
    expect(body.length).toBeGreaterThan(4 * 1024 * 1024);
    const started = performance.now();
    const links = linksIn(body);
    const elapsedMs = performance.now() - started;
    expect(links).toHaveLength(1000);
    expect(links[0]!.line).toBe(2);
    expect(links[999]!.line).toBe(2000);
    // The time bound is the web's own for a quarter of this size, widened: a guard against a rescan per link in its gross form.
    expect(elapsedMs, `${elapsedMs.toFixed(0)} ms`).toBeLessThan(2000);
  });

  it("at most 1,000 links and 1,000 body tags of one note are read", () => {
    const links = linksIn(Array.from({ length: 1500 }, (_, i) => `[[n${i}]]`).join(" "));
    expect(links).toHaveLength(1000);
    expect(links.at(-1)!.target).toBe("n999");
    expect(bodyTags(Array.from({ length: 1200 }, (_, i) => `#t${i}`).join(" ")).tags).toHaveLength(1000);
  });

  it("the path of the container's meta and the front matter's path differ: the front matter wins and the note is marked", () => {
    const note = parseNote(withFrontMatter("path: real.md\n"), ID, "other.md");
    expect(note).toMatchObject({ path: "real.md", metaDiffers: true, unsorted: false });
    expect(parseNote(withFrontMatter("path: real.md\n"), ID, "real.md").metaDiffers).toBe(false);
    expect(parseNote(withFrontMatter("path: real.md\n"), ID).metaDiffers).toBe(false);
  });

  it("a value nested deeper than 32 levels makes the block one that could not be read", () => {
    const nest = (depth: number): string => `a: ${"{b: ".repeat(depth)}1${"}".repeat(depth)}\n`;
    expect(parseNote(withFrontMatter(`path: a.md\n${nest(31)}`), ID).unsorted).toBe(false);
    expect(parseNote(withFrontMatter(`path: a.md\n${nest(32)}`), ID).unsorted).toBe(true);
  });

  it("a block with no end: the whole text is the body", () => {
    const text = "---\npath: a.md\ntitle: No end\n";
    const note = parseNote(text, ID);
    expect(note).toMatchObject({ path: `Unsorted/${ID}.md`, body: text, unsorted: true, properties: {} });
  });

  it("a path cannot be both a file and a folder: a.md and a.md/b.md cannot both exist", () => {
    expect(pathCollision("a.md/b.md", ["a.md"])).toBe("a.md");
    expect(pathCollision("a.md", ["a.md/b.md"])).toBe("a.md/b.md");
    // The same path in another case is the same folder.
    expect(pathCollision("A/b.md/c.md", ["x.md", "a/B.md"])).toBe("a/B.md");
    expect(pathCollision("a/b/c.md", ["A/B.md"])).toBeNull();
    // The note at the path itself is the one a save replaces, not a collision.
    expect(pathCollision("a.md", ["a.md"])).toBeNull();
    expect(pathCollision("ab.md", ["a.md", "a.md/c.md"])).toBeNull();
    expect(pathCollision("ideas/new.md", [])).toBeNull();
  });

  it("a format character is shown as a visible escape where a string is shown", () => {
    expect(visibleEscapes("a\u200Eb\u202Ec\u200B")).toBe("a\\u{200E}b\\u{202E}c\\u{200B}");
    expect(visibleEscapes("plain \u00e9 text")).toBe("plain \u00e9 text");
  });
});

function validTitleExport(value: string): string | null {
  return parseNote(withFrontMatter(`path: plan.md\ntitle: ${JSON.stringify(value)}\n`), ID).titleIsSet ? value : null;
}

describe("section 9: the line merge", () => {
  /** A note whose front matter carries the count, then the body. */
  const fm = (body: string, count = 1, middle = ""): string => `---\npath: a.md\n${middle}dx-save-count: ${count}\n---\n${body}`;
  const BASE = fm("one\ntwo\nthree\nfour\nfive\n");

  it("changes on different lines are both kept; the count line is left out of all three and written again where ours has it", () => {
    const ours = fm("ONE\ntwo\nthree\nfour\nfive\n", 2);
    const theirs = fm("one\ntwo\nthree\nFOUR\nfive\n", 3);
    expect(mergeNotes(BASE, ours, theirs, 4)).toEqual({ merged: true, text: fm("ONE\ntwo\nthree\nFOUR\nfive\n", 4) });
  });

  it("insertions at different places, a deletion elsewhere, and a line changed on one side all merge", () => {
    const ours = fm("zero\none\ntwo\nthree\nfour\nfive\n", 5);
    const theirs = fm("one\ntwo\n2.5\nthree\nfive\n", 9);
    expect(mergeNotes(BASE, ours, theirs, 10)).toEqual({ merged: true, text: fm("zero\none\ntwo\n2.5\nthree\nfive\n", 10) });
    expect(mergeNotes(BASE, fm("one\nTWO\nthree\nfour\nfive\n"), fm("one\ntwo\nthree\nfour\n", 7), 8)).toEqual({ merged: true, text: fm("one\nTWO\nthree\nfour\n", 8) });
  });

  it("a change both sides made is kept once", () => {
    const same = fm("one\ntwo\nTHREE\nfour\nfive\n");
    expect(mergeNotes(BASE, same, fm("one\ntwo\nTHREE\nfour\nfive\n", 6), 7)).toEqual({ merged: true, text: fm("one\ntwo\nTHREE\nfour\nfive\n", 7) });
  });

  it("the same line changed differently is a clash: no merge", () => {
    expect(mergeNotes(BASE, fm("one\n2\nthree\nfour\nfive\n", 2), fm("one\nTWO\nthree\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
    // One side's change covers lines the other's only partly covers: a clash too, though its first line is the same.
    expect(mergeNotes(BASE, fm("1\n2\nthree\nfour\nfive\n"), fm("1\ntwo\nthree\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
  });

  it("both sides insert at the same place: different lines is a clash, the same lines count once", () => {
    expect(mergeNotes(BASE, fm("one\nours\ntwo\nthree\nfour\nfive\n"), fm("one\ntheirs\ntwo\nthree\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
    expect(mergeNotes(BASE, fm("one\nboth\ntwo\nthree\nfour\nfive\n"), fm("one\nboth\ntwo\nthree\nfour\nfive\n"), 2)).toEqual({ merged: true, text: fm("one\nboth\ntwo\nthree\nfour\nfive\n", 2) });
    // At the very start and at the very end too.
    expect(mergeNotes(BASE, fm("start\none\ntwo\nthree\nfour\nfive\n"), fm("begin\none\ntwo\nthree\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
    expect(mergeNotes(BASE, fm("one\ntwo\nthree\nfour\nfive\nend\n"), fm("one\ntwo\nthree\nfour\nfive\nfin\n"), 2)).toEqual({ merged: false, reason: "clash" });
  });

  it("an insertion inside lines the other side changed or deleted is a clash; at their edge it is not", () => {
    expect(mergeNotes(BASE, fm("one\ntwo\n2.5\nthree\nfour\nfive\n"), fm("one\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
    // At the edge of the other side's lines it is not: right after a deleted line, or right before a changed one.
    expect(mergeNotes(BASE, fm("one\ntwo\n2.5\nthree\nfour\nfive\n"), fm("one\nthree\nfour\nfive\n"), 2)).toEqual({ merged: true, text: fm("one\n2.5\nthree\nfour\nfive\n", 2) });
    expect(mergeNotes(BASE, fm("one\ntwo\n3\nfour\nfive\n"), fm("zero\none\ntwo\nthree\nfour\nfive\n"), 2)).toEqual({ merged: true, text: fm("zero\none\ntwo\n3\nfour\nfive\n", 2) });
  });

  it("one side deletes lines the other changes is a clash: no merge", () => {
    expect(mergeNotes(BASE, fm("one\nthree\nfour\nfive\n"), fm("one\nTWO\nthree\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
    expect(mergeNotes(BASE, fm("one\nTWO\nthree\nfour\nfive\n"), fm("one\nthree\nfour\nfive\n"), 2)).toEqual({ merged: false, reason: "clash" });
  });

  it("a change to the front matter merges like any other line, and the count goes where ours has it", () => {
    const titled = (title: string, count: number, body = "one\ntwo\nthree\nfour\nfive\n"): string => `---\npath: a.md\ntitle: ${title}\ndx-save-count: ${count}\n---\n${body}`;

    expect(mergeNotes(titled("Old", 1), titled("Ours", 2), titled("Theirs", 3), 4)).toEqual({ merged: false, reason: "clash" });
    expect(mergeNotes(titled("Kept", 1), titled("Kept", 2, "ONE\ntwo\nthree\nfour\nfive\n"), titled("New", 3), 4)).toEqual({
      merged: true,
      text: `---\npath: a.md\ntitle: New\ndx-save-count: 4\n---\nONE\ntwo\nthree\nfour\nfive\n`,
    });
  });

  it("a merged text that would not be a note with a valid path and the count is not merged", () => {
    // Ours has no front matter: the count has nowhere to go.
    expect(mergeNotes(BASE, "one\ntwo\nthree\nfour\nfive\n", BASE, 2)).toEqual({ merged: false, reason: "not-a-note" });
    // Both sides changed the path to one that is not valid.
    expect(mergeNotes(BASE, "---\npath: a.md\ndx-save-count: 2\n---\none\ntwo\n", "---\npath: a.md\ndx-save-count: 2\n---\none\ntwo\n", 2)).toEqual({ merged: true, text: "---\npath: a.md\ndx-save-count: 2\n---\none\ntwo\n" });
    expect(mergeNotes(BASE, "---\npath: /bad.md\ndx-save-count: 2\n---\none\ntwo\n", "---\npath: a.md\ndx-save-count: 2\n---\none\ntwo\n", 2)).toEqual({ merged: false, reason: "not-a-note" });
  });

  it(`more than ${MERGE_MAX_LINES} lines on a side is not merged`, () => {
    const long = (body: string, count = 1): string => `---\npath: a.md\ndx-save-count: ${count}\n---\n${body}`;
    const lines = Array.from({ length: MERGE_MAX_LINES - 7 }, (_, i) => `line ${i}`);
    const atLimit = long(`${lines.join("\n")}\n`);
    // The base is three lines short of the limit, so each side may add lines and still be merged.
    expect(atLimit.split("\n").length).toBe(MERGE_MAX_LINES - 2);
    expect(long(`${lines.join("\n")}\nours\n`).split("\n").length).toBe(MERGE_MAX_LINES - 1);
    expect(mergeNotes(atLimit, long(`${lines.join("\n")}\nours\n`, 2), long(`theirs\n${lines.join("\n")}\n`, 2), 3)).toEqual({ merged: true, text: long(`theirs\n${lines.join("\n")}\nours\n`, 3) });
    // One line more on one side than the limit allows: no merge.
    const over = long(`a\nb\nc\nd\n${lines.join("\n")}\nours\n`, 2);
    expect(over.split("\n").length).toBeGreaterThan(MERGE_MAX_LINES);
    expect(mergeNotes(atLimit, over, long(`theirs\n${lines.join("\n")}\n`, 2), 3)).toEqual({ merged: false, reason: "too-long" });
    // And a base over the limit is not merged either.
    const overBase = long(`a\nb\nc\nd\n${lines.join("\n")}\n`);
    expect(overBase.split("\n").length).toBeGreaterThan(MERGE_MAX_LINES);
    expect(mergeNotes(overBase, long(`${lines.join("\n")}\nours\n`, 2), long(`theirs\n${lines.join("\n")}\n`, 2), 3)).toEqual({ merged: false, reason: "too-long" });
  });

  it("two texts that share too little to be compared line by line in time are not merged: a copy is the safe answer", () => {
    const long = (body: string): string => `---\npath: a.md\ndx-save-count: 1\n---\n${body}`;
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    const shuffled = [...lines].reverse();
    expect(mergeNotes(long(`${lines.join("\n")}\n`), long(`${shuffled.join("\n")}\n`), long(`${lines.join("\n")}\nlast\n`), 2)).toEqual({ merged: false, reason: "too-complex" });
  });

  it("a change that rewrites a line and adds lines under it is one change to that line: the same line changed on the server is a clash, even to the same text; lines added under an untouched line change no line", () => {
    // Ours rewrites the first line and adds a line under it; theirs rewrites the first line the same way. One change to that line meets another: a clash, and a copy is never wrong.
    expect(mergeNotes(BASE, fm("ONE\nunder\ntwo\nthree\nfour\nfive\n", 2), fm("ONE\ntwo\nthree\nfour\nfive\n", 3), 4)).toEqual({ merged: false, reason: "clash" });
    // Ours only adds a line under the first line, which stays as it was: no line is changed, and theirs' change merges with it.
    expect(mergeNotes(BASE, fm("one\nunder\ntwo\nthree\nfour\nfive\n", 2), fm("ONE\ntwo\nthree\nfour\nfive\n", 3), 4)).toEqual({ merged: true, text: fm("ONE\nunder\ntwo\nthree\nfour\nfive\n", 4) });
  });

  it("a merged text whose container would be over the limit for one item is not merged (rule 5): a copy is the safe answer", () => {
    const long = (body: string, count = 1): string => `---\npath: a.md\ndx-save-count: ${count}\n---\n${body}`;
    const base = long("one\ntwo\n");
    const ours = long("one and more\ntwo\n", 2);
    // Theirs fills the note to the limit exactly, on its own line. Each side fits alone; both together do not, by nine bytes.
    const theirs = atItemLimit(long("one\ntwo\n"), "a.md");
    const over = mergeNotes(base, ours, theirs, 3);
    expect(over.merged).toBe(false);
    expect(over.merged ? "" : over.reason).toBe("too-large");
    // Theirs nine bytes under the limit: the merged text fits exactly and is merged.
    const under = `${theirs.slice(0, -10)}\n`;
    const fits = mergeNotes(base, ours, under, 3);
    expect(fits.merged).toBe(true);
    expect(fits.merged && fits.text === under.replace("one\n", "one and more\n").replace("dx-save-count: 1\n", "dx-save-count: 3\n")).toBe(true);
  });
});

describe("section 7: links and backlinks", () => {
  it.each([
    ["[[plan]]", "plan"],
    ["[[projects/alpha/plan]]", "projects/alpha/plan"],
    // One trailing .md is removed from the target.
    ["[[projects/alpha/plan.md]]", "projects/alpha/plan"],
    ["[[plan|the plan]]", "plan"],
    ["[[plan#Monday]]", "plan"],
    ["[[plan#^abc123]]", "plan"],
    ["[[projects/alpha/plan#Monday|the plan]]", "projects/alpha/plan"],
    ["![[plan]]", "plan"],
    ["[[ plan ]]  [[other|a|b]]", "plan"],
  ])("%s has the target the table names", (written, target) => {
    expect(linksIn(written).map((link) => link.target)).toContain(target);
  });

  it("gives each link its line, its label, its part and whether it is an embed, and the whitespace at a target's ends is removed", () => {
    // The web's links carry their place in the body (`start`, `end`); this package adds the line.
    expect(linksIn("first\nsee [[a|one]] and [[ b#h ]]\n![[c]]\n")).toMatchObject([
      { target: "a", label: "one", part: null, embed: false, line: 2 },
      { target: "b", label: null, part: "h ", embed: false, line: 2 },
      { target: "c", label: null, part: null, embed: true, line: 3 },
    ]);
    // `start` is the offset of the `[[` in the body (the `!` of an embed is not part of it), `end` one past the `]]`.
    expect(linksIn("first\nsee [[a|one]] and [[ b#h ]]\n![[c]]\n").map((link) => [link.start, link.end])).toEqual([
      [10, 19],
      [24, 33],
      [35, 40],
    ]);
  });

  it("[[ inside a code block or an inline code span is not a link, a \\ right before it turns the link off, and a Markdown link stays text", () => {
    const body = ["```", "[[fenced]]", "```", "`[[inline]]` [[real]]", "\\[[off]]", "[[unclosed", "[text](plan.md)", "~~~", "[[tilded]]", "~~~", "x `a [[b]] c` [[last]]"].join("\n");
    // A link ends at the first `]]` before the next blank line (section 7). There is no blank line after `[[unclosed`:
    // the first `]]` outside code and code spans is the one of `[[last]]`, past a fence and a span. So the unclosed
    // `[[` makes one link of everything up to it, on the line it starts; `[[last]]` is part of it, not a link of its own.
    expect(linksIn(body)).toMatchObject([
      { target: "real", label: null, part: null, embed: false, line: 4 },
      {
        target: "unclosed\n[text](plan.md)\n~~~\n[[tilded]]\n~~~\nx `a [[b]] c` [[last",
        label: null,
        part: null,
        embed: false,
        line: 6,
      },
    ]);
  });

  const live = [
    { id: itemId(1), path: "plan.md" },
    { id: itemId(2), path: "projects/alpha/plan.md" },
    { id: itemId(3), path: "projects/alpha/risks.md" },
    { id: itemId(4), path: "Standup.md" },
  ];

  it("resolves in the document's order: the path, the path after NFC and full case folding, the file name, the file name after NFC and full case folding", () => {
    // 1. The path without .md, exactly. With the .md it is the same link.
    expect(resolveLinkId("projects/alpha/plan", live)).toBe(itemId(2));
    expect(resolveLinkId("projects/alpha/plan.md", live)).toBe(itemId(2));
    expect(resolveLinkId("plan", live)).toBe(itemId(1));
    // 2. The path after NFC and full case folding.
    expect(resolveLinkId("Projects/Alpha/Plan", live)).toBe(itemId(2));
    // 3. A target without a / by its file name, exactly: no note is `Risks.md`.
    expect(resolveLinkId("risks", live)).toBe(itemId(3));
    // 4. The same after NFC and full case folding.
    expect(resolveLinkId("Standup", live)).toBe(itemId(4));
    expect(resolveLinkId("STANDUP", live)).toBe(itemId(4));
    // A target with a / is not resolved by its file name.
    expect(resolveLinkId("elsewhere/plan", live)).toBeNull();
    expect(resolveLinkId("alpha/risks", live)).toBeNull();
  });

  it("a link is unresolved when no note matches, or when two live notes match", () => {
    expect(resolveLinkId("missing", live)).toBeNull();
    // Two notes with one file name, and no note at that path: the file name is ambiguous.
    const twins = [...live.filter((note) => note.id !== itemId(1)), { id: itemId(5), path: "archive/plan.md" }, { id: itemId(6), path: "backup/plan.md" }];
    expect(resolveLinkId("plan", twins)).toBeNull();
    // By full path there is still exactly one.
    expect(resolveLinkId("archive/plan", twins)).toBe(itemId(5));
    expect(resolveLinkId("projects/alpha/plan", twins)).toBe(itemId(2));
    // The path comes first: with a note at `plan.md`, `[[plan]]` is that note.
    expect(resolveLinkId("plan", [...live, { id: itemId(5), path: "archive/plan.md" }])).toBe(itemId(1));
    // Two live items with one path: every link to it is ambiguous.
    const doubled = [...live, { id: itemId(6), path: "plan.md" }];
    expect(resolveLinkId("plan", doubled)).toBeNull();
    expect(resolveLinkId("plan.md", doubled)).toBeNull();
    // The same path in another case (section 5) is a second match at step 2.
    const cased = [...live, { id: itemId(6), path: "PLAN.md" }];
    expect(resolveLinkId("Plan", cased)).toBeNull();
  });
});

describe("section 3: the vault name", () => {
  it("1 to 100 code points, NFC, no line break and no control character, no whitespace at the ends", () => {
    expect(normalizeVaultName("  Work\nnotes  \n")).toBe("Work\nnotes");
    expect(normalizeVaultName("cafe\u0301")).toBe("café");
    for (const good of ["a", "Work notes", "Ghi chú", "n".repeat(100), "x\u00a0y"]) expect(vaultNameProblem(good), good).toBeNull();
    expect(vaultNameProblem("")).not.toBeNull();
    expect(vaultNameProblem("n".repeat(101))).not.toBeNull();
    expect(vaultNameProblem("two\nlines")).not.toBeNull();
    expect(vaultNameProblem("two\r\nlines")).not.toBeNull();
    expect(vaultNameProblem("two\u2028lines")).not.toBeNull();
    expect(vaultNameProblem("tab\there")).not.toBeNull();
    expect(vaultNameProblem("bell\u0007")).not.toBeNull();
    expect(vaultNameProblem("c\u00851")).not.toBeNull();
    expect(vaultNameProblem("cafe\u0301")).not.toBeNull();
    expect(vaultNameProblem("\u00a0lead")).not.toBeNull();
    expect(vaultNameProblem("trail\u3000")).not.toBeNull();
  });
});
