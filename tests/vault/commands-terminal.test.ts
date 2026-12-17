/**
 * A vault command prints everything through the terminal-safe and visible-escape steps
 * (src/terminal.ts), whoever's text it is. One sentence came to the terminal as it was:
 * the warning that the server could not be reached, which is built from the sentence of a
 * network error. Here the service that reads a vault is replaced, so that sentence is
 * whatever this test says, with a terminal escape and a bidirectional override in it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/program.js";
import { VaultIndex, type NoteRecord } from "../../src/vault/index.js";
import { parseNote } from "../../src/vault/format.js";
import { type OpenedVault } from "../../src/vault/service.js";
import { type FakeApi, itemId, PASSPHRASE, startFakeApi, VAULT_1 } from "../fake-api.js";
import { type FakeIO, fakeIO, useIsolatedHome } from "../helpers.js";

/** What the mocked `openVault` answers; the test sets it. */
const read = vi.hoisted(() => ({ opened: null as null | { index: unknown; syncError: string; repaired: unknown[] } }));

vi.mock("../../src/vault/service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/vault/service.js")>();
  return { ...actual, openVault: vi.fn(async () => read.opened as OpenedVault) };
});

useIsolatedHome();

let api: FakeApi;
beforeEach(async () => {
  api = await startFakeApi();
  process.env.DROPITX_API_URL = api.stub.url;
  process.env.DROPITX_API_KEY = "shk_test";
  process.env.DROPITX_PASSPHRASE = PASSPHRASE;
});
afterEach(async () => {
  await api.close();
});

describe("the warning that the server could not be reached", () => {
  it("carries no control character to the terminal, and shows a format character as a visible escape", async () => {
    const note = parseNote("---\npath: a.md\ntitle: Alpha\ndx-save-count: 1\n---\nThe alpha body.\n", itemId(1));
    const record: NoteRecord = { ...note, id: itemId(1), revision: 1, seq: 1, updatedAt: "2026-12-17T14:30:05.000Z", duplicate: false, refused: false, links: [] };
    read.opened = { index: VaultIndex.of([record], 0), syncError: "Network error: socket \u001b[31mhang up \u202Ewas not\u202C", repaired: [] };
    const io = await fakeIO();
    const code = await run(["vault", "search", VAULT_1, "the alpha body"], io);
    expect(code).toBe(0);
    expect(io.stdout()).toBe("a.md  Alpha  6: The alpha body.\n");
    // A control character is dropped, a format character is a visible escape: the escape sequence loses its ESC, and each override is shown.
    expect(io.stderr()).toBe("Warning: the server could not be reached (Network error: socket [31mhang up \\u{202E}was not\\u{202C}); this is the local copy as of the last pull.\n");
    expect(io.stderr()).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u);
  });
});
