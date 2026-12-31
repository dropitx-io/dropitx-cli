/**
 * Interop proof: the CLI's src/crypto and the web app's own lib/crypto (vendored
 * unchanged under tests/interop/web-crypto/, dropitx-io/dropitx at 7b9eaef, and
 * item.ts at bc2fa0b, which adds the item id of the meta)
 * produce and accept the same bytes.
 *
 *   A  the copy is exact
 *   B  CLI to web: the CLI seals, the web opens
 *   C  web to CLI: the web seals, the CLI opens
 *   D  account both ways: create on one side, unlock and recover on the other
 *   E  item wrap and link fragment both ways
 *
 * `web` is a second copy of the code with its own module instance: a CryptoError
 * thrown there is not an instance of the CLI's CryptoError class, so errors are
 * compared by their `code`.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as cli from "../src/crypto/index.js";
import { hexDecode, loadVectors, streamRng } from "./crypto/test-support.js";
import { web } from "./interop/web.js";

type Module = typeof cli;

const VENDORED = new URL("./interop/web-crypto/", import.meta.url);
const VECTORS_SHA256 = "7933d4a421630fc361dc6c43ff365c5e4adb404add6428d56cb09cb26a5228b6";
const MODULE_FILES = ["account.ts", "bytes.ts", "errors.ts", "index.ts", "item.ts", "link.ts", "recovery.ts"];
const ALL_FILES = [...MODULE_FILES, "dxe1-vectors.json"];
const BOTH_SIDES: [string, Module][] = [
  ["CLI", cli],
  ["web", web],
];

const hex = cli.hexEncode;
const vendoredBytes = (name: string): Buffer => readFileSync(new URL(name, VENDORED));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const hashOf = (link: string): string => link.slice(link.indexOf("#"));
/** What `run` rejects with (it must reject), reduced to the name and code so the two modules compare. */
const rejection = (run: PromiseLike<unknown>): Promise<{ name: string; code: string }> =>
  Promise.resolve(run).then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => {
      const coded = error as { name?: unknown; code?: unknown } | null;
      if (typeof coded?.name !== "string" || typeof coded.code !== "string") {
        throw new Error(`expected a coded Error, got ${String(error)}`);
      }
      return { name: coded.name, code: coded.code };
    },
  );

const vectors = loadVectors();

describe("A, the copy is exact", () => {
  test.each(MODULE_FILES)("%s differs from the vendored web file only in the import specifier", (name) => {
    const specifierOnly = vendoredBytes(name).toString("utf8").replace(/(from "\.\/[A-Za-z/]+)\.ts"/g, '$1.js"');
    expect(specifierOnly).toBe(readFileSync(new URL(`../src/crypto/${name}`, import.meta.url), "utf8"));
  });

  test("every vendored file matches tests/interop/web-crypto/SHA256SUMS, and the folder holds nothing else", () => {
    const sums = new Map(
      vendoredBytes("SHA256SUMS")
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line): [string, string] => {
          const [digest, name] = line.split(/\s+/);
          return [name as string, digest as string];
        }),
    );
    expect([...sums.keys()].sort()).toEqual([...ALL_FILES].sort());
    for (const name of ALL_FILES) {
      expect(sha256(vendoredBytes(name)), name).toBe(sums.get(name));
    }
    expect(readdirSync(VENDORED).sort()).toEqual([...ALL_FILES, "SHA256SUMS"].sort());
  });

  test("the two vectors files are byte-identical and hash to the pinned value", () => {
    const ours = readFileSync(new URL("../src/crypto/dxe1-vectors.json", import.meta.url));
    expect(ours.equals(vendoredBytes("dxe1-vectors.json"))).toBe(true);
    expect(sha256(ours)).toBe(VECTORS_SHA256);
  });

  test("the vendored module is a second copy of the code, not the CLI's own module", () => {
    expect(web.encryptItem).not.toBe(cli.encryptItem);
    expect(web.CryptoError).not.toBe(cli.CryptoError);
  });
});

describe("B, CLI to web", () => {
  test.each(vectors.containers)("the CLI seals $name to the vector's bytes and the web opens it", async (vector) => {
    const dataKey = hexDecode(vector.dataKey);
    const sealed = await cli.encryptItem(hexDecode(vector.contentHex), vector.meta, streamRng(vector.dataKey + vector.ivs.join("")), {
      chunkSize: vector.chunkSize,
    });
    expect(cli.b64urlEncode(sealed.container)).toBe(vector.containerB64url);
    const opened = await web.decryptItem(sealed.container, dataKey);
    expect(opened.meta).toEqual(vector.meta);
    expect(hex(opened.plaintext)).toBe(vector.contentHex);
  });

  test("the web opens an item the CLI sealed with real randomness", async () => {
    const plaintext = new TextEncoder().encode("sealed by the CLI, opened by the web\n");
    const sealed = await cli.encryptItem(plaintext, { v: 1, name: "cli.txt", mime: "text/plain", kind: "text" });
    const opened = await web.decryptItem(sealed.container, sealed.dataKey);
    expect(opened.meta).toEqual({ v: 1, name: "cli.txt", mime: "text/plain", kind: "text" });
    expect(opened.plaintext).toEqual(plaintext);
  });

  test("for every container vector, a data key the CLI wraps is the vector's wrap and the web unwraps it", async () => {
    for (const vector of vectors.containers) {
      const container = cli.b64urlDecode(vector.containerB64url);
      const dataKey = hexDecode(vector.dataKey);
      const itemWrapKey = hexDecode(vector.itemWrapKey);
      const cliWrap = await cli.wrapItemKey(container, dataKey, itemWrapKey, streamRng(vector.wrapIv));
      expect(cli.b64urlEncode(cliWrap), vector.name).toBe(vector.dataKeyWrapped);
      expect(hex(await web.unwrapItemKey(container, cliWrap, itemWrapKey)), vector.name).toBe(vector.dataKey);
    }
  });
});

describe("C, web to CLI", () => {
  test.each(vectors.containers)("the web seals $name to the vector's bytes and the CLI opens it", async (vector) => {
    const dataKey = hexDecode(vector.dataKey);
    const sealed = await web.encryptItem(hexDecode(vector.contentHex), vector.meta, streamRng(vector.dataKey + vector.ivs.join("")), {
      chunkSize: vector.chunkSize,
    });
    expect(cli.b64urlEncode(sealed.container)).toBe(vector.containerB64url);
    expect(hex(sealed.dataKey)).toBe(vector.dataKey);
    const opened = await cli.decryptItem(sealed.container, dataKey);
    expect(opened.meta).toEqual(vector.meta);
    expect(hex(opened.plaintext)).toBe(vector.contentHex);
  });

  test("the CLI opens an item the web sealed with real randomness", async () => {
    const plaintext = new TextEncoder().encode("sealed by the web, opened by the CLI\n");
    const sealed = await web.encryptItem(plaintext, { v: 1, name: "web.txt", mime: "text/plain", kind: "text" });
    const opened = await cli.decryptItem(sealed.container, sealed.dataKey);
    expect(opened.meta).toEqual({ v: 1, name: "web.txt", mime: "text/plain", kind: "text" });
    expect(opened.plaintext).toEqual(plaintext);
  });

  test("for every container vector, a data key the web wraps is the vector's wrap and the CLI unwraps it", async () => {
    for (const vector of vectors.containers) {
      const container = cli.b64urlDecode(vector.containerB64url);
      const dataKey = hexDecode(vector.dataKey);
      const itemWrapKey = hexDecode(vector.itemWrapKey);
      const webWrap = await web.wrapItemKey(container, dataKey, itemWrapKey, streamRng(vector.wrapIv));
      expect(cli.b64urlEncode(webWrap), vector.name).toBe(vector.dataKeyWrapped);
      expect(hex(await cli.unwrapItemKey(container, webWrap, itemWrapKey)), vector.name).toBe(vector.dataKey);
    }
  });
});

describe("D, account both ways", () => {
  const PASSPHRASE = "tangerine vault soda quilt";

  test("an account the CLI creates, the web unlocks and recovers to the same master key", async () => {
    const material = await cli.createAccount(PASSPHRASE);
    expect(hex(await web.unlockAccount(PASSPHRASE, material.salt, material.mkWrappedPass))).toBe(hex(material.masterKey));
    expect(hex(await web.recoverAccount(material.recoveryCode, material.salt, material.mkWrappedRecovery))).toBe(hex(material.masterKey));
    expect(hex(await web.deriveItemWrapKey(material.masterKey, material.salt))).toBe(
      hex(await cli.deriveItemWrapKey(material.masterKey, material.salt)),
    );
  });

  test("an account the web creates, the CLI unlocks and recovers to the same master key", async () => {
    const material = await web.createAccount(PASSPHRASE);
    expect(hex(await cli.unlockAccount(PASSPHRASE, material.salt, material.mkWrappedPass))).toBe(hex(material.masterKey));
    expect(hex(await cli.recoverAccount(material.recoveryCode, material.salt, material.mkWrappedRecovery))).toBe(hex(material.masterKey));
    expect(hex(await cli.deriveItemWrapKey(material.masterKey, material.salt))).toBe(
      hex(await web.deriveItemWrapKey(material.masterKey, material.salt)),
    );
  });

  test.each(BOTH_SIDES)("a wrong passphrase and a wrong recovery code are refused with the same codes on the %s side", async (_label, side) => {
    const material = await cli.createAccount(PASSPHRASE);
    await expect(rejection(side.unlockAccount("not the passphrase at all", material.salt, material.mkWrappedPass))).resolves.toEqual({
      name: "CryptoError",
      code: "WRONG_PASSPHRASE",
    });
    const wrongCode = material.recoveryCode.slice(0, -1) + (material.recoveryCode.endsWith("G") ? "7" : "G");
    await expect(rejection(side.recoverAccount(wrongCode, material.salt, material.mkWrappedRecovery))).resolves.toEqual({
      name: "CryptoError",
      code: "WRONG_RECOVERY_CODE",
    });
  });
});

describe("E, wrap and link both ways", () => {
  test("an owner wrap made on one side opens on the other, for one container only", async () => {
    const ownerKey = crypto.getRandomValues(new Uint8Array(32));
    const first = await cli.encryptItem(new TextEncoder().encode("first"), { v: 1, name: "a.md", mime: "text/markdown", kind: "text" });
    const second = await web.encryptItem(new TextEncoder().encode("second"), { v: 1, name: "b.md", mime: "text/markdown", kind: "text" });
    const cliWrap = await cli.wrapItemKey(first.container, first.dataKey, ownerKey);
    expect(hex(await web.unwrapItemKey(first.container, cliWrap, ownerKey))).toBe(hex(first.dataKey));
    const webWrap = await web.wrapItemKey(second.container, second.dataKey, ownerKey);
    expect(hex(await cli.unwrapItemKey(second.container, webWrap, ownerKey))).toBe(hex(second.dataKey));
    // A wrapped key opens only the container it was made for, whichever side asks.
    await expect(rejection(web.unwrapItemKey(second.container, cliWrap, ownerKey))).resolves.toMatchObject({ code: "DECRYPT_FAILED" });
    await expect(rejection(cli.unwrapItemKey(first.container, webWrap, ownerKey))).resolves.toMatchObject({ code: "DECRYPT_FAILED" });
  });

  test("a link built on one side parses on the other", () => {
    const dataKey = cli.b64urlDecode(vectors.fragment.dataKey);
    const url = "https://dropitx.site/s/abc";
    const cliLink = cli.withKeyFragment(url, dataKey);
    const webLink = web.withKeyFragment(url, dataKey);
    expect(cliLink).toBe(url + vectors.fragment.fragment);
    expect(webLink).toBe(cliLink);
    expect(cli.b64urlEncode(web.parseKeyFragment(hashOf(cliLink)) ?? new Uint8Array(0))).toBe(vectors.fragment.dataKey);
    expect(web.b64urlEncode(cli.parseKeyFragment(hashOf(webLink)) ?? new Uint8Array(0))).toBe(vectors.fragment.dataKey);
    expect(web.stripFragment(cliLink)).toBe(url);
    expect(cli.stripFragment(webLink)).toBe(url);
  });
});
