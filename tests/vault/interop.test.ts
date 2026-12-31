/**
 * Interop proof for vault items: a note this package seals opens with the web app's own
 * crypto code (vendored unchanged under tests/interop/web-crypto/), and the other way
 * round; the same for a vault's name; and the container length the format computes is
 * the one both code bases produce.
 */
import { afterAll, describe, expect, it } from "vitest";
import { type UnlockedAccount, openOwnerItem, sealItem, unlockAccountKey } from "../../src/account-key.js";
import { PBKDF2_ITERATIONS, b64urlDecode, b64urlEncode, createAccount, utf8Decode, utf8Encode, wipe } from "../../src/crypto/index.js";
import type { AccountKeyRecord } from "../../src/e2ee-client.js";
import { VAULT_NAME_META, containerBytes, normalizeVaultName, noteMeta, parseNote, serializeNote } from "../../src/vault/format.js";
import { itemId, PASSPHRASE } from "../fake-api.js";
import { web } from "../interop/web.js";

let account: Promise<UnlockedAccount> | null = null;

/** One unlocked account for the file: the CLI's copy of the code unlocks what the web's copy would verify. */
function unlocked(): Promise<UnlockedAccount> {
  account ??= (async () => {
    const material = await createAccount(PASSPHRASE);
    const record: AccountKeyRecord = {
      v: 1,
      kdf: { id: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS },
      salt: b64urlEncode(material.salt),
      mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
      mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
      updated_at: null,
    };
    const unlockedAccount = await unlockAccountKey(record, PASSPHRASE);
    wipe(material.masterKey);
    return unlockedAccount;
  })();
  return account;
}

afterAll(async () => {
  (await account)?.wipe();
});

/** The document's example note (docs/vault-item-format.md, section 4). */
const DOC_NOTE = `---
path: projects/alpha/plan.md
title: Alpha plan
tags: [work, project/alpha]
dx-save-count: 4
owner: Dana
estimate-days: 3
---
# Alpha plan

See [[projects/alpha/risks|the risks]] and [[Standup#Monday]].
`;

describe("a vault item the CLI seals", () => {
  it("opens with the web's own code: the meta is the document's and the text is the note", async () => {
    const owner = await unlocked();
    const sealed = await sealItem(utf8Encode(DOC_NOTE), noteMeta("projects/alpha/plan.md", itemId(1)), owner);
    try {
      const opened = await web.decryptItem(sealed.container, sealed.dataKey);
      expect(JSON.stringify(opened.meta)).toBe(`{"v":1,"id":"${itemId(1)}","name":"projects/alpha/plan.md","mime":"text/markdown","kind":"text"}`);
      expect(utf8Decode(opened.plaintext)).toBe(DOC_NOTE);
      // The server's `dek_wrapped` is the owner's copy: the web unwraps it to the same data key.
      expect(b64urlEncode(await web.unwrapItemKey(sealed.container, sealed.dekWrapped, owner.itemWrapKey))).toBe(b64urlEncode(sealed.dataKey));
      expect(b64urlEncode(sealed.dekWrapped)).toMatch(/^[A-Za-z0-9_-]{80}$/);
    } finally {
      wipe(sealed.dataKey);
    }
  });

  it("is a container of the length the format computes, for one chunk and for several", async () => {
    const owner = await unlocked();
    for (const length of [0, 1, 300, 100_000, 1048576 - 80, 1048576 - 60, 3_000_000]) {
      const text = "a".repeat(length);
      const meta = noteMeta("plan.md", itemId(1));
      const sealed = await sealItem(utf8Encode(text), meta, owner);
      try {
        expect(sealed.container.length, `${length} bytes of text`).toBe(containerBytes(length, meta));
        expect((await web.decryptItem(sealed.container, sealed.dataKey)).plaintext.length).toBe(length);
      } finally {
        wipe(sealed.dataKey);
      }
    }
  });
});

describe("a vault item the web's code seals", () => {
  it("opens in the CLI with the owner's copy of the key, and reads as the same note", async () => {
    const owner = await unlocked();
    const sealed = await web.encryptItem(utf8Encode(DOC_NOTE), { v: 1, id: itemId(1), name: "projects/alpha/plan.md", mime: "text/markdown", kind: "text" });
    try {
      const wrapped = await web.wrapItemKey(sealed.container, sealed.dataKey, owner.itemWrapKey);
      const opened = await openOwnerItem(sealed.container, wrapped, owner);
      expect(JSON.stringify(opened.meta)).toBe(`{"v":1,"id":"${itemId(1)}","name":"projects/alpha/plan.md","mime":"text/markdown","kind":"text"}`);
      const note = parseNote(utf8Decode(opened.plaintext), itemId(1));
      expect(note).toMatchObject({ path: "projects/alpha/plan.md", title: "Alpha plan", tags: ["work", "project/alpha"], properties: { owner: "Dana", "estimate-days": 3 }, saveCount: 4, unsorted: false });
    } finally {
      wipe(sealed.dataKey);
    }
  });
});

describe("a vault's name", () => {
  it("a name the CLI seals opens with the web's own code, and one the web seals opens in the CLI", async () => {
    const owner = await unlocked();
    const name = normalizeVaultName("Công việc");
    const sealed = await sealItem(utf8Encode(name), VAULT_NAME_META, owner);
    try {
      expect(sealed.container.length).toBeLessThanOrEqual(4096);
      const opened = await web.decryptItem(sealed.container, sealed.dataKey);
      expect(JSON.stringify(opened.meta)).toBe('{"v":1,"name":"vault","mime":"text/plain","kind":"text"}');
      expect(utf8Decode(opened.plaintext)).toBe(name);
    } finally {
      wipe(sealed.dataKey);
    }
    const theirs = await web.encryptItem(utf8Encode(name), { v: 1, name: "vault", mime: "text/plain", kind: "text" });
    try {
      const openedHere = await openOwnerItem(theirs.container, await web.wrapItemKey(theirs.container, theirs.dataKey, owner.itemWrapKey), owner);
      expect(openedHere.meta).toEqual(VAULT_NAME_META);
      expect(utf8Decode(openedHere.plaintext)).toBe(name);
    } finally {
      wipe(theirs.dataKey);
    }
  });
});

describe("the format fixtures", () => {
  it("parse and serialize back to the same note, inside a container both code bases open", async () => {
    const owner = await unlocked();
    const fixtures = [
      DOC_NOTE,
      "---\npath: inbox/idea.md\n---\nJust a body.\n",
      '---\npath: a.md\ntitle: "123"\nestimate: 3\nlist: [1, two, null]\nnested:\n  a: 1\n---\nBody #tag\n',
      "No front matter at all.\n",
    ];
    for (const content of fixtures) {
      const first = parseNote(content, itemId(2));
      const text = first.unsorted ? content : serializeNote({ path: first.path, title: first.titleIsSet ? first.title : null, tags: first.frontTags, properties: first.properties, saveCount: first.saveCount }, first.body);
      const again = parseNote(text, itemId(2));
      expect({ ...again, content: first.content }, content).toEqual(first);

      const sealed = await sealItem(utf8Encode(text), noteMeta(first.path, itemId(2)), owner);
      try {
        const opened = await web.decryptItem(sealed.container, sealed.dataKey);
        expect(utf8Decode(opened.plaintext)).toBe(text);
        expect(opened.meta.name).toBe(first.path);
      } finally {
        wipe(sealed.dataKey);
      }
    }
  });
});
