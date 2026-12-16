// The item rules of src/items.ts. The name cases are the web app's own (dropitx-io/dropitx
// at 19e2cbd): lib/editor-encrypt.test.mjs for buildItemMeta and lib/item-display.test.mjs
// for the names a decrypted item shows. The file meta cases are the CLI's.
import { describe, expect, it } from "vitest";
import { validateItemMeta } from "../src/crypto/index.js";
import {
  FALLBACK_NAME,
  UNTITLED_NAME,
  buildItemMeta,
  displayName,
  downloadFileName,
  extensionOf,
  fileItemMeta,
  isValidUtf8,
  pageMime,
} from "../src/items.js";

const encoder = new TextEncoder();
const meta = (over: Partial<Parameters<typeof displayName>[0]> & { mime?: string; kind?: "text" | "binary" }) => ({
  v: 1 as const,
  name: "item",
  mime: "text/plain",
  kind: "text" as "text" | "binary",
  ...over,
});

describe("buildItemMeta", () => {
  it("carries the title, markdown and text", () => {
    const built = buildItemMeta("My page");
    expect(built).toEqual({ v: 1, name: "My page", mime: "text/markdown", kind: "text" });
    expect(() => validateItemMeta(built)).not.toThrow();
    expect(buildItemMeta("My page", "text/html")).toEqual({ v: 1, name: "My page", mime: "text/html", kind: "text" });
  });

  it("drops control characters, U+007F and the bidi overrides, then trims", () => {
    const dirty = "  A\u0000B\u007FC\u061CD\u200eE\u202BF\u2066G\u2069H ";
    expect(buildItemMeta(dirty).name).toBe("ABCDEFGH");
  });

  it("cuts at 1,024 code points, never inside a surrogate pair", () => {
    const long = "珠".repeat(1100);
    expect(Array.from(buildItemMeta(long).name).length).toBe(1024);
    const pairs = "𐀀".repeat(1200); // 1,200 code points of pairs
    const cut = buildItemMeta(pairs).name;
    expect(Array.from(cut).length).toBe(1024);
    expect(/[A-Za-z]/.test(cut)).toBe(false);
  });

  it("drops a lone surrogate: the name must survive UTF-8 and validation", () => {
    expect(() => validateItemMeta(buildItemMeta("broken \uD800 surrogate"))).not.toThrow();
    expect(buildItemMeta("broken \uD800 surrogate").name).toBe("broken  surrogate");
  });

  it("falls back to Untitled document when nothing is left", () => {
    expect(buildItemMeta("   ").name).toBe(UNTITLED_NAME);
    expect(buildItemMeta("\u0000\u007F").name).toBe(UNTITLED_NAME);
    expect(() => validateItemMeta(buildItemMeta(UNTITLED_NAME))).not.toThrow();
  });
});

describe("extensionOf / pageMime", () => {
  it("reads the extension lower-cased, from the file name alone", () => {
    expect(extensionOf("note.MD")).toBe("md");
    expect(extensionOf("dir/archive.tar.gz")).toBe("gz");
    expect(extensionOf("C:\\dir\\PHOTO.JPG")).toBe("jpg");
    expect(extensionOf("noext")).toBe("");
    expect(extensionOf("trailing.")).toBe("");
    expect(extensionOf("")).toBe("");
  });

  it("an encrypted page is HTML for .html and .htm, Markdown for everything else", () => {
    expect(pageMime("page.html")).toBe("text/html");
    expect(pageMime("page.HTM")).toBe("text/html");
    expect(pageMime("note.md")).toBe("text/markdown");
    expect(pageMime("notes.txt")).toBe("text/markdown");
    expect(pageMime(null)).toBe("text/markdown");
    expect(pageMime(undefined)).toBe("text/markdown");
  });
});

describe("isValidUtf8", () => {
  it("accepts well-formed UTF-8 (and an empty file) and refuses the rest", () => {
    expect(isValidUtf8(encoder.encode("báo cáo 🔐"))).toBe(true);
    expect(isValidUtf8(new Uint8Array(0))).toBe(true);
    expect(isValidUtf8(new Uint8Array([0xff, 0xfe, 0x00]))).toBe(false);
    expect(isValidUtf8(new Uint8Array([0xc0, 0x80]))).toBe(false);
    expect(isValidUtf8(new Uint8Array([0xe2, 0x82]))).toBe(false); // a truncated sequence
  });
});

describe("fileItemMeta", () => {
  it("is markdown for .md and HTML for .html and .htm when the bytes are valid UTF-8", () => {
    expect(fileItemMeta("notes.md", encoder.encode("# hi"))).toEqual({ v: 1, name: "notes.md", mime: "text/markdown", kind: "text" });
    expect(fileItemMeta("page.htm", encoder.encode("<p>hi</p>"))).toEqual({ v: 1, name: "page.htm", mime: "text/html", kind: "text" });
    expect(fileItemMeta("/tmp/page.HTML", encoder.encode("x"))).toEqual({ v: 1, name: "page.HTML", mime: "text/html", kind: "text" });
  });

  it("is a binary item whatever its extension when the bytes are not valid UTF-8: the web viewer cannot show such a page", () => {
    const bytes = new Uint8Array([0x23, 0x20, 0x48, 0xff, 0xfe, 0x0a]); // "# H", then two bytes no UTF-8 text holds
    expect(fileItemMeta("notes.md", bytes)).toEqual({ v: 1, name: "notes.md", mime: "application/octet-stream", kind: "binary" });
    expect(fileItemMeta("page.html", bytes)).toEqual({ v: 1, name: "page.html", mime: "application/octet-stream", kind: "binary" });
    expect(fileItemMeta("page.htm", bytes)).toEqual({ v: 1, name: "page.htm", mime: "application/octet-stream", kind: "binary" });
    // A binary type still comes from the extension table.
    expect(fileItemMeta("photo.png", bytes)).toEqual({ v: 1, name: "photo.png", mime: "image/png", kind: "binary" });
  });

  it("is text/plain for any other file whose bytes are valid UTF-8, with kind text", () => {
    expect(fileItemMeta("data.json", encoder.encode('{"a":1}'))).toEqual({ v: 1, name: "data.json", mime: "text/plain", kind: "text" });
    expect(fileItemMeta("no-extension", encoder.encode("hello"))).toEqual({ v: 1, name: "no-extension", mime: "text/plain", kind: "text" });
    expect(fileItemMeta("empty.bin", new Uint8Array(0))).toEqual({ v: 1, name: "empty.bin", mime: "text/plain", kind: "text" });
    // The extension alone does not make a text type: a file with a "binary" name that is UTF-8 is text/plain.
    expect(fileItemMeta("x.pdf", encoder.encode("not really a pdf")).kind).toBe("text");
  });

  it("is binary with a type from the extension table when the bytes are not UTF-8", () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    expect(fileItemMeta("photo.png", bytes)).toEqual({ v: 1, name: "photo.png", mime: "image/png", kind: "binary" });
    expect(fileItemMeta("ARCHIVE.ZIP", bytes).mime).toBe("application/zip");
    expect(fileItemMeta("a.jpeg", bytes).mime).toBe("image/jpeg");
    expect(fileItemMeta("a.tgz", bytes).mime).toBe("application/gzip");
    expect(fileItemMeta("clip.MOV", bytes).mime).toBe("video/quicktime");
  });

  it("is application/octet-stream for anything else, and never carries a charset parameter", () => {
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0xfe]);
    expect(fileItemMeta("blob.dat", bytes)).toEqual({ v: 1, name: "blob.dat", mime: "application/octet-stream", kind: "binary" });
    expect(fileItemMeta("blob", bytes).mime).toBe("application/octet-stream");
    for (const name of ["a.png", "a.pdf", "a.mp4", "a.7z", "a", "a.txt", "a.md", "a.html"]) {
      const { mime } = fileItemMeta(name, bytes);
      expect(mime, name).toMatch(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/);
      expect(mime.includes(";"), name).toBe(false);
      expect(() => validateItemMeta(fileItemMeta(name, bytes)), name).not.toThrow();
    }
  });

  it("cleans the name the way a page title is cleaned", () => {
    expect(fileItemMeta("a\u0000b\u202E.md", encoder.encode("x")).name).toBe("ab.md");
    expect(fileItemMeta("  spaced.txt  ", encoder.encode("x")).name).toBe("spaced.txt");
    expect(fileItemMeta("\u0000", encoder.encode("x")).name).toBe(UNTITLED_NAME);
  });
});

describe("displayName", () => {
  it("strips controls, bidi overrides and whitespace runs", () => {
    // The controls go first (newlines and tabs among them), then whitespace runs collapse.
    expect(displayName(meta({ name: "a\nb\tc\u0085d\u202Ee" }))).toBe("abcde");
    expect(displayName(meta({ name: "a b  c" })), "a whitespace run becomes one space").toBe("a b c");
    expect(displayName(meta({ name: "name\u202Eevac.exe" }))).toBe("nameevac.exe");
    expect(displayName(meta({ name: "  spaced   out  " }))).toBe("spaced out");
    expect(displayName(meta({ name: "" }))).toBe("Encrypted page");
    expect(displayName(meta({ name: "\u0000\u202E" })), "a name of only control characters").toBe("Encrypted page");
    expect(FALLBACK_NAME).toBe("Encrypted page");
  });

  it("removes zero-width, isolate, tag and variation-selector characters", () => {
    expect(displayName(meta({ name: "a\u200Bb\u200Cc\u200Dd\u2060e" })), "zero-width characters go").toBe("abcde");
    expect(displayName(meta({ name: "a\uFEFFb\u061Cc\u200Ed" })), "the byte order mark, the Arabic letter mark and the bidi isolate go").toBe("abcd");
    expect(displayName(meta({ name: "a\u{E0041}b\uFE0Fc" })), "a tag character and a variation selector go").toBe("abc");
    expect(displayName(meta({ name: "\u200B\uFE0F" })), "a name of only invisible characters").toBe("Encrypted page");
  });
});

describe("downloadFileName", () => {
  it("sanitises for the file system", () => {
    expect(downloadFileName(meta({ name: "name\u202Eevac.exe" }), "s"), "plain text always gains its extension").toBe("nameevac.exe.txt");
    expect(downloadFileName(meta({ name: "a/b\\c.txt" }), "s")).toBe("abc.txt");
    expect(downloadFileName(meta({ name: ".." }), "testslug"), "an empty result falls back to the slug").toBe("testslug");
    expect(downloadFileName(meta({ name: "a/../../b" }), "testslug"), "a text result with no extension gains one").toBe("ab.txt");
    expect(downloadFileName(meta({ name: "name...", mime: "application/pdf", kind: "binary" }), "s"), "trailing dots go").toBe("name");
    expect(downloadFileName(meta({ name: "" }), "s"), "the fallback name gains the text extension").toBe("Encrypted page.txt");
    const long = "x".repeat(1024);
    const cut = downloadFileName(meta({ name: long, mime: "application/pdf", kind: "binary" }), "s");
    expect([...cut].length).toBe(200);
    expect(cut).toBe("x".repeat(200));
    const cutText = downloadFileName(meta({ name: long }), "s");
    expect(cutText, "a cut text name still gains its extension").toBe(`${"x".repeat(200)}.txt`);
  });

  it("adds an extension by mime for text kinds only", () => {
    expect(downloadFileName(meta({ mime: "text/markdown", name: "readme" }), "s")).toBe("readme.md");
    expect(downloadFileName(meta({ mime: "text/html", name: "page" }), "s")).toBe("page.html");
    expect(downloadFileName(meta({ mime: "text/plain", name: "notes" }), "s")).toBe("notes.txt");
    expect(downloadFileName(meta({ mime: "application/json", name: "data" }), "s")).toBe("data");
    expect(downloadFileName(meta({ mime: "text/markdown", kind: "binary", name: "blob" }), "s")).toBe("blob");
    expect(downloadFileName(meta({ mime: "text/plain", name: "keep.txt" }), "s"), "an existing extension stays").toBe("keep.txt");
  });

  it("a text item's download name always ends with its mime's extension", () => {
    expect(downloadFileName(meta({ name: "invoice.pdf", mime: "text/html" }), "s"), "HTML bytes never travel under a PDF name").toBe(
      "invoice.pdf.html",
    );
    expect(downloadFileName(meta({ name: "x", mime: "text/html" }), "s")).toBe("x.html");
    expect(downloadFileName(meta({ name: "notes.md", mime: "text/markdown" }), "s"), "the right extension stays").toBe("notes.md");
    expect(downloadFileName(meta({ name: "x.exe", mime: "text/plain" }), "s")).toBe("x.exe.txt");
    expect(
      downloadFileName(meta({ name: "setup.exe", mime: "application/pdf", kind: "binary" }), "s"),
      "a binary item keeps its name",
    ).toBe("setup.exe");
  });

  it("never produces a path: no separator, no parent directory, no NUL", () => {
    const hostile = [
      "../../etc/passwd",
      "..\\..\\win\\system32",
      "a/./b",
      "a\\b/c\\d.txt",
      "..",
      ". ",
      " \u0000./",
      "\u0000\u0000",
      "a\u202E/../../b.md",
    ];
    for (const name of hostile) {
      const file = downloadFileName(meta({ name }), "slug");
      expect(file, JSON.stringify(name)).not.toMatch(/[/\\\u0000]/);
      expect(file, JSON.stringify(name)).not.toContain("..");
    }
  });

  it("falls back to the slug for a name that starts with a dot, so no hidden file is written", () => {
    const binary = (name: string) => meta({ name, mime: "application/octet-stream", kind: "binary" });
    expect(downloadFileName(meta({ name: "notes.zip", mime: "application/zip", kind: "binary" }), "s"), "an ordinary name stays").toBe("notes.zip");
    for (const name of [".zshenv", ".npmrc", ".gitconfig", " .profile", "\u200b.profile", "\u0000.zshenv", ".a .b"]) {
      expect(downloadFileName(binary(name), "bin-one"), JSON.stringify(name)).toBe("bin-one");
    }
  });

  it("falls back to the slug for a name that starts with a dash, which a shell would take as an option", () => {
    const octet = (name: string) => meta({ name, mime: "application/octet-stream", kind: "binary" });
    for (const name of ["-rf", "-report.pdf", " -x"]) {
      expect(downloadFileName(octet(name), "bin-one"), JSON.stringify(name)).toBe("bin-one");
      expect(downloadFileName(meta({ name }), "bin-one"), `a text item named ${JSON.stringify(name)}`).toBe("bin-one");
    }
    // Only a leading dash: one inside a name stays.
    expect(downloadFileName(meta({ name: "notes-v2.md", mime: "text/markdown" }), "s")).toBe("notes-v2.md");
    expect(downloadFileName(meta({ name: "a-b.txt" }), "s")).toBe("a-b.txt");
    // A custom slug may start with a dash as well: it must not hand the same name back.
    expect(downloadFileName(octet("-rf"), "-rf"), "a slug that starts with a dash").toBe("rf");
    // The fallback name is not a dash name: a text item still gains its extension.
    expect(downloadFileName(meta({ name: "" }), "s")).toBe("Encrypted page.txt");
  });
});
