/**
 * Where the CLI reads a `[[link]]` or a `#tag` differently from the web app, one test per body.
 *
 * The CLI finds links and tags line by line, with fenced blocks and inline code left out; the web app
 * reads a CommonMark tree. The approximation stays as it is (the ruling for this package is to list
 * the differences, not to tune it), and it runs without a Markdown parser. The differences are
 * listed, not hidden: tests/vault/link-differences.json is the table made by running both on the same
 * bodies (the web's lib/vault at dropitx-io/dropitx 674c8d5, this package's linksIn and bodyTags at
 * d2c81be), copied unchanged with its checksum in tests/vault/SHA256SUMS. The comment over each test
 * is the table's own record of what the web reads; the assertion is what the CLI reads. README.md
 * lists the same groups in words.
 *
 * The list is not to be shortened by tuning the approximation. A change to linksIn or bodyTags that
 * moves a row here fails these tests on purpose: it needs a ruling first, then a new table.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bodyTags, linksIn } from "../../src/vault/format.js";

interface Answers {
  links: string[];
  tags: string[];
}

/** A row of `differ`: a body, what the web reads in it (`web`, quoted in the comment over its test) and what the CLI read at d2c81be (`cli`, asserted). */
interface Row {
  id: string;
  name: string;
  class: string;
  body: string;
  web: Answers;
  cli: Answers;
}

interface Table {
  differ: Row[];
  fix: { name: string; body: string; what: string };
  mustAgree: { note: string; cases: { id: string; name: string; cli: Answers }[] };
}

const table = JSON.parse(readFileSync(new URL("link-differences.json", import.meta.url), "utf8")) as Table;
const vectors = JSON.parse(readFileSync(new URL("web-vectors.json", import.meta.url), "utf8")) as { groups: Record<string, { name: string; body: string }[]> };

const row = (id: string): Row => {
  const found = table.differ.find((item) => item.id === id);
  if (found === undefined) throw new Error(`No row ${id} in the table.`);
  return found;
};

/** What a client reads in a body, in the table's shape: the link targets with one trailing `.md` removed, and the tags. */
const answers = (body: string): Answers => ({ links: linksIn(body).map((link) => link.target.replace(/\.md$/, "").trim()), tags: bodyTags(body) });

/** A row's body. The table keeps a body of over 300 characters as a cut of it, so D20's is the one the script that built the table ran. */
const bodyOf = (id: string): string => (id === "D20" ? `[[plan|${"x".repeat(2000)}]]\n` : row(id).body);

/** The bodies of the table's agreed cases that are not web vectors: the script that built the table ran these, by id. */
const SCRIPT_BODIES: Readonly<Record<string, string>> = {
  S1: "see [[plan]] here\n",
  S2: "# [[plan]]\n",
  S3: "**[[plan]]**\n",
  S4: "| a |\n|---|\n| [[plan]] |\n",
  S5: "- [[plan]]\n",
  S6: "> [[plan]]\n",
  S7: "~~[[plan]]~~\n",
  S8: "~~~\n[[plan]]\n~~~\n\n[[real]]\n",
  S9: "``a ` b`` [[real]]\n",
  S10: "![[plan]]\n",
  S11: "```\n[[plan]]\n",
  S12: "````\n```\n[[plan]]\n```\n````\n\n[[real]]\n",
  S13: "`code` then [[real]]\n",
  S14: "a ` b [[real]]\n",
  S15: "`code`\n[[real]]\n",
  D21: "<b>[[plan]]</b>\n",
  T10: "<b>#tag</b> #real\n",
  D4: "- item\n\n  ```\n  [[plan]]\n  ```\n",
  D5: "- item\n\n    [[plan]]\n",
};

/** The body of an agreed case: the script's, or the web vector it is named after. */
const agreedBody = (id: string, name: string): string => {
  if (id !== "V8" && id !== "V7B") return SCRIPT_BODIES[id]!;
  const vectorName = name.slice(id.length + 1);
  const vector = vectors.groups[id]!.find((item) => item.name === vectorName);
  if (vector === undefined) throw new Error(`No ${id} vector named ${vectorName}.`);
  return vector.body;
};

describe("the table and the code", () => {
  /** The digest the table came with, in the message that delivered it. */
  const TABLE_SHA256 = "4c2a7e342c6658ad37615d049c6890c7d9f29192848408e034ab5bb162792ac7";

  it("link-differences.json is the table as it came, unchanged: the digest it came with, and the one SHA256SUMS names", () => {
    const digest = createHash("sha256").update(readFileSync(new URL("link-differences.json", import.meta.url))).digest("hex");
    expect(digest).toBe(TABLE_SHA256);
    const line = readFileSync(new URL("SHA256SUMS", import.meta.url), "utf8").split("\n").find((item) => item.endsWith("  link-differences.json"));
    expect(line).toBe(`${TABLE_SHA256}  link-differences.json`);
  });

  it("no row of `differ` has its body cut in the table, except D20, whose whole body is written out in bodyOf", () => {
    const cut = table.differ.filter((item) => /… \(\d+ characters\)$/.test(item.body)).map((item) => item.id);
    expect(cut).toEqual(["D20"]);
  });

  it("the CLI reads each row of `differ` as the table recorded: the approximation was not tuned", () => {
    for (const item of table.differ) {
      expect(answers(bodyOf(item.id)), item.id).toEqual(item.cli);
    }
  });

  it.each(table.mustAgree.cases.map((item) => [item.name, item] as const))("agrees with the web: %s", (_name, item) => {
    expect(answers(agreedBody(item.id, item.name))).toEqual(item.cli);
  });

  it("the one web vector the CLI got wrong at d2c81be: two backslashes before # leave the tag on", () => {
    expect(answers(table.fix.body)).toEqual({ links: [], tags: ["yes"] });
  });
});

describe("the CLI reads a body differently from the web app", () => {
  // D1, group A1. Body: "    [[plan]]\n"
  // Indented code: a line that starts with four spaces or a tab is code in the web app. The CLI still reads a link
  // or a tag on it.
  // The web app reads links [], tags [].
  it("differs from the web: D1 an indented code block", () => {
    expect(answers(bodyOf("D1"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D2, group A1 again (see D1). Body: "\t[[plan]]\n"
  // The web app reads links [], tags [].
  it("differs from the web: D2 a tab-indented code block", () => {
    expect(answers(bodyOf("D2"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D3, group A2. Body: "> ```\n> [[plan]]\n> ```\n"
  // Code after a quoted line (a fence or an indented line that follows a > mark) is code in the web app. The CLI
  // still reads a link or a tag there.
  // The web app reads links [], tags [].
  it("differs from the web: D3 a fence inside a block quote", () => {
    expect(answers(bodyOf("D3"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D6, group A2 again (see D3). Body: ">     [[plan]]\n"
  // The web app reads links [], tags [].
  it("differs from the web: D6 a code block inside a block quote", () => {
    expect(answers(bodyOf("D6"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D7, group A3. Body: "a `code\n[[plan]] code` b\n"
  // A code span that runs over two lines: the web app leaves all of it out. The CLI reads a link or a tag on the
  // lines after the first.
  // The web app reads links [], tags [].
  it("differs from the web: D7 an inline code span over two lines", () => {
    expect(answers(bodyOf("D7"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D8, group B1. Body: "\\` [[plan]] \\`\n"
  // An escaped backtick (a backtick with one backslash before it) is plain text in the web app, so a link or a tag
  // after it counts. The CLI takes it for the start of code and leaves the text up to the next backtick out.
  // The web app reads links ["plan"], tags [].
  it("differs from the web: D8 an escaped backtick before a link", () => {
    expect(answers(bodyOf("D8"))).toEqual({ links: [], tags: [] });
  });

  // D9, group B2. Body: "```foo`bar\n[[plan]]\n```\n"
  // A fence whose first line has a backtick in its text is not code in the web app. The CLI takes it for a code
  // block.
  // The web app reads links ["plan"], tags [].
  it("differs from the web: D9 a backtick fence whose info string has a backtick", () => {
    expect(answers(bodyOf("D9"))).toEqual({ links: [], tags: [] });
  });

  // D10, group A4. Body: "<div>\n[[plan]]\n</div>\n"
  // An HTML block (a line that starts with a tag such as <div>) or an HTML comment: the web app leaves it out. The
  // CLI reads a link or a tag in it.
  // The web app reads links [], tags [].
  it("differs from the web: D10 an HTML block", () => {
    expect(answers(bodyOf("D10"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D11, group A4 again (see D10). Body: "<!-- [[plan]] -->\n"
  // The web app reads links [], tags [].
  it("differs from the web: D11 an HTML comment", () => {
    expect(answers(bodyOf("D11"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D12, group C3. Body: "[[a **b]]**\n"
  // A link whose closing ]] sits inside bold or italic text: the web app sees no link. The CLI reads a link with a
  // target that holds the Markdown marks.
  // The web app reads links [], tags [].
  it("differs from the web: D12 a link closed inside bold", () => {
    expect(answers(bodyOf("D12"))).toEqual({ links: ["a **b"], tags: [] });
  });

  // D13, group D1. Body: "[[a]b]]\n"
  // One bracket inside a link, as in [[a]b]]: the web app reads a link whose target is a]b. The CLI reads no link.
  // Such a target can never match a path, so nothing is lost either way.
  // The web app reads links ["a]b"], tags [].
  it("differs from the web: D13 one bracket inside", () => {
    expect(answers(bodyOf("D13"))).toEqual({ links: [], tags: [] });
  });

  // D14, group D3. Body: "[[]]\n"
  // An empty or blank target, as in [[]]: the web app reports a link with an empty target, which can never match a
  // note. The CLI reports no link.
  // The web app reads links [""], tags [].
  it("differs from the web: D14 an empty target", () => {
    expect(answers(bodyOf("D14"))).toEqual({ links: [], tags: [] });
  });

  // D15, group D3 again (see D14). Body: "[[ ]]\n"
  // The web app reads links [""], tags [].
  it("differs from the web: D15 a blank target", () => {
    expect(answers(bodyOf("D15"))).toEqual({ links: [], tags: [] });
  });

  // D16, group C1. Body: "[[plan]](http://example.com)\n"
  // A wikilink that Markdown uses for something else: written as a Markdown link ([[plan]] followed by a URL in
  // brackets), inside the alt text of an image, or with a reference definition of the same name. The web app does
  // not see a wikilink there. The CLI does.
  // The web app reads links [], tags [].
  it("differs from the web: D16 a wikilink used as a Markdown link label", () => {
    expect(answers(bodyOf("D16"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D17, group C1 again (see D16). Body: "![alt [[plan]]](x.png)\n"
  // The web app reads links [], tags [].
  it("differs from the web: D17 a wikilink in an image alt", () => {
    expect(answers(bodyOf("D17"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D18, group C1 again (see D16). Body: "[[plan]]\n\n[plan]: http://example.com\n"
  // The web app reads links [], tags [].
  it("differs from the web: D18 a shortcut reference link", () => {
    expect(answers(bodyOf("D18"))).toEqual({ links: ["plan"], tags: [] });
  });

  // D19, group D2. Body: "[[plan\n]]\n"
  // A link that runs over two lines: the web app reads it. The CLI reads no link.
  // The web app reads links ["plan"], tags [].
  it("differs from the web: D19 a link over two lines", () => {
    expect(answers(bodyOf("D19"))).toEqual({ links: [], tags: [] });
  });

  // D20, group D4. Body:
  // "[[plan|" + 2,000 x + "]]\n" (the table shows a cut of it)
  // The 1,024-character limit of a link: the web app counts the label too, the CLI counts the target only (the words
  // of the document). A short target with a label of 2,000 characters is no link in the web app and a link in the
  // CLI.
  // The web app reads links [], tags [].
  it("differs from the web: D20 a short target with a 2,000-character label", () => {
    expect(answers(bodyOf("D20"))).toEqual({ links: ["plan"], tags: [] });
  });

  // T2, group A1 again (see D1). Body: "    #indented\n\n#real\n"
  // The web app reads links [], tags ["real"].
  it("differs from the web: T2 an indented code block with a tag", () => {
    expect(answers(bodyOf("T2"))).toEqual({ links: [], tags: ["indented", "real"] });
  });

  // T3, group A2 again (see D3). Body: "> ```\n> #fenced\n> ```\n\n#real\n"
  // The web app reads links [], tags ["real"].
  it("differs from the web: T3 a fence inside a block quote with a tag", () => {
    expect(answers(bodyOf("T3"))).toEqual({ links: [], tags: ["fenced", "real"] });
  });

  // T4, group A3 again (see D7). Body: "a `code\n#code code` b #real\n"
  // The web app reads links [], tags ["real"].
  it("differs from the web: T4 a code span over two lines with a tag", () => {
    expect(answers(bodyOf("T4"))).toEqual({ links: [], tags: ["code", "real"] });
  });

  // T5, group B1 again (see D8). Body: "\\` #tag \\`\n\n#real\n"
  // The web app reads links [], tags ["tag", "real"].
  it("differs from the web: T5 an escaped backtick before a tag", () => {
    expect(answers(bodyOf("T5"))).toEqual({ links: [], tags: ["real"] });
  });

  // T6, group A4 again (see D10). Body: "<div>\n#tag\n</div>\n\n#real\n"
  // The web app reads links [], tags ["real"].
  it("differs from the web: T6 a tag in an HTML block", () => {
    expect(answers(bodyOf("T6"))).toEqual({ links: [], tags: ["tag", "real"] });
  });

  // T7, group C2. Body: "![a #tag](x.png)\n\n#real\n"
  // A tag inside the alt text of an image, inside the title of a Markdown link, or inside a reference definition:
  // not a tag in the web app. The CLI reads it as a tag.
  // The web app reads links [], tags ["real"].
  it("differs from the web: T7 a tag in an image alt", () => {
    expect(answers(bodyOf("T7"))).toEqual({ links: [], tags: ["tag", "real"] });
  });

  // T8, group C2 again (see T7). Body: "[text](x.png \"a #tag\")\n\n#real\n"
  // The web app reads links [], tags ["real"].
  it("differs from the web: T8 a tag in a link title", () => {
    expect(answers(bodyOf("T8"))).toEqual({ links: [], tags: ["tag", "real"] });
  });

  // T9, group C2 again (see T7). Body: "[text]: x.png \"a #tag\"\n\n#real\n"
  // The web app reads links [], tags ["real"].
  it("differs from the web: T9 a tag in a reference definition", () => {
    expect(answers(bodyOf("T9"))).toEqual({ links: [], tags: ["tag", "real"] });
  });
});
