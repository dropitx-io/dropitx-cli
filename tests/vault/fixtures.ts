/**
 * Fixtures of the vault tests that take more than a line to build.
 */
import { utf8Encode } from "../../src/crypto/index.js";
import { itemId } from "../fake-api.js";
import { containerBytes, ITEM_MAX_CONTAINER_BYTES, noteMeta } from "../../src/vault/format.js";

/**
 * A note text with its body lengthened by plain characters, so that its container is
 * exactly at the API's limit for one item (the format document, rule 5: the size is
 * computed before anything is sealed). Each 1 MiB chunk of a container adds a 32-byte
 * tag, so the room is measured on the padded text, not on the short one.
 */
export function atItemLimit(text: string, path: string): string {
  const pad = (extra: number): string => text.replace(/\n$/, `${"x".repeat(extra)}\n`);
  const sizeOf = (note: string): number => containerBytes(utf8Encode(note).length, noteMeta(path, itemId(1)));
  let room = ITEM_MAX_CONTAINER_BYTES - sizeOf(text);
  for (;;) {
    const over = sizeOf(pad(room)) - ITEM_MAX_CONTAINER_BYTES;
    if (over === 0) return pad(room);
    // In the top chunk the size grows one byte per character, so one step lands exactly.
    if (over > 0) room -= over;
    else throw new Error("that note does not reach the limit");
  }
}
