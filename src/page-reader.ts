/**
 * Reading an encrypted page: the one pipeline the CLI's `get` and the MCP
 * server's `get_page` share.
 *
 * The metadata is read first and has no side effects. A page that burns after
 * reading or allows one download is read only once the caller has said yes,
 * because the content read uses such a page up. The container arrives from the
 * API as standard base64 and is decoded strictly, then opened with the data key
 * of the link, or with the owner's copy of that key through the account key.
 * Messages here are ready to show and never hold a key or a passphrase.
 */
import {
  CryptoError,
  DEFAULT_MAX_PLAIN,
  type ItemMeta,
  b64urlDecode,
  decryptItem,
  parseKeyFragment,
  wipe,
} from "./crypto/index.js";
import { getFrontendUrl } from "./config.js";
import { GONE_MESSAGE, getShareContent, getShareMeta, PASSWORD_PROTECTED_MESSAGE } from "./e2ee-client.js";

/** What readEncryptedPage returns: the opened item and the encryption version the server named for it. */
export type ReadItem = OpenedItem & { encVersion: number | null };

/** A failure of a page read; its message is the whole sentence to show. */
export class PageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageError";
  }
}

/** The page was not read: reading it would use it up and the caller did not say yes. */
export class ConfirmRequiredError extends PageError {
  constructor() {
    super(
      "This page deletes itself once read (burn after reading or one download), so reading it now uses it up.",
    );
    this.name = "ConfirmRequiredError";
  }
}

export interface PageTarget {
  slug: string;
  /** The page's address without any fragment. */
  url: string;
  /** The data key of the link's `#key=`, when it carries one. */
  key: Uint8Array | null;
}

export interface OpenedItem {
  meta: ItemMeta;
  plaintext: Uint8Array;
}

/** Opens the owner's copy of a page's key. `close()` undoes what `unlockOwner` did once the read is over. */
export interface OwnerOpener {
  open: (container: Uint8Array, dekWrapped: Uint8Array) => Promise<OpenedItem>;
  close: () => void;
}

const SLUG = /^[A-Za-z0-9_-]{1,100}$/;

/** `#key=` of a fragment: the 32 bytes, null without one; an error for one that is not a valid key. */
function keyOf(hash: string): Uint8Array | null {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  const hasKey = text.split("&").some((part) => part.startsWith("key="));
  const key = parseKeyFragment(hash);
  if (key === null && hasKey) throw new PageError("The #key= in this link is not a valid data key.");
  return key;
}

/**
 * A slug, a page link (`https://dropitx.site/s/<slug>`), or either with `#key=`:
 * the slug, the address without its fragment, and the key when there is one.
 */
export function parsePageTarget(input: string): PageTarget {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new PageError("That is not a valid link.");
    }
    const match = /^\/s\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) throw new PageError("That is not a DropItX page link: expected https://dropitx.site/s/<slug>.");
    let slug = match[1];
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // keep the raw segment
    }
    if (!SLUG.test(slug)) throw new PageError("That is not a DropItX page link: expected https://dropitx.site/s/<slug>.");
    return { slug, url: `${url.origin}/s/${match[1]}`, key: keyOf(url.hash) };
  }
  const hashIndex = trimmed.indexOf("#");
  const slug = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  if (!SLUG.test(slug)) {
    throw new PageError("That is not a DropItX page link or slug: expected https://dropitx.site/s/<slug> or a slug.");
  }
  return { slug, url: `${getFrontendUrl()}/s/${slug}`, key: keyOf(hashIndex >= 0 ? trimmed.slice(hashIndex) : "") };
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Standard base64, strict: alphabet, length a multiple of four, at most two
 * padding characters and only at the end. Returns null on anything else.
 */
export function decodeStrictBase64(text: string): Uint8Array | null {
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (const symbol of text) {
    if (symbol === "=") break;
    const value = BASE64_ALPHABET.indexOf(symbol);
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = (buffer >> bits) & 0xff;
    }
  }
  return written === out.length ? out : null;
}

/** The owner's copy of the key as bytes; null when the server sent none, or something that does not decode. */
function ownerWrap(value: string | null): Uint8Array | null {
  if (!value) return null;
  try {
    return b64urlDecode(value);
  } catch {
    return null;
  }
}

/** The sentence for a container this CLI could not open, by the module's error code. */
function openErrorMessage(error: unknown): string {
  if (error instanceof CryptoError) {
    if (error.code === "TOO_LARGE") return "This page is larger than 50 MiB and cannot be opened here.";
    // DECRYPT_FAILED and the rest keep the module's fixed message for their code.
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface ReadOptions {
  slug: string;
  /** The page's address, for the sentences that name it. */
  url: string;
  /** The data key of the link or of `--key`, when there is one. Wiped by the read. */
  key: Uint8Array | null;
  /** Open the owner's copy of the key with the account key instead of `key`. */
  useOwner: boolean;
  /** Unlocks the account key for an owner-copy read; required with `useOwner`. */
  unlockOwner?: () => Promise<OwnerOpener>;
  /** True reads a self-deleting page; false refuses it; undefined asks through `ask`. */
  confirm?: boolean;
  /** Asks whether a self-deleting page may be read now; resolves true to go on. */
  ask?: (question: string) => Promise<boolean>;
}

/**
 * Reads an encrypted page and opens it. No content is fetched, and no page is
 * used up, before every reason to refuse has been checked: the metadata read
 * has no side effects.
 */
export async function readEncryptedPage(opts: ReadOptions): Promise<ReadItem> {
  if (opts.useOwner && !opts.unlockOwner) throw new Error("Reading the owner's copy needs a way to unlock the account key.");
  const meta = await getShareMeta(opts.slug);
  const notEncrypted = (): PageError => new PageError(`This page is not encrypted. Open ${opts.url}`);
  if (!meta.encrypted || meta.enc_version === null) throw notEncrypted();
  if (meta.enc_version !== 1) {
    throw new PageError(`This page uses encryption version ${meta.enc_version}, which this version of the CLI cannot open: update dropitx.`);
  }
  if (meta.has_password) throw new PageError(PASSWORD_PROTECTED_MESSAGE);
  // Already burned: say so now, before any question, instead of asking about a page that is gone.
  if (meta.burned) throw new PageError(GONE_MESSAGE);
  if (!opts.useOwner && !opts.key) {
    throw new PageError(
      "This page is encrypted: give the full link with its #key=..., pass --key <base64url>, or use --unlock for your own page.",
    );
  }
  if (meta.burn_after_reading || meta.one_time_download) {
    if (opts.confirm !== true) {
      if (opts.confirm === false || !opts.ask) throw new ConfirmRequiredError();
      const how = meta.burn_after_reading ? "burns after reading" : "allows one download";
      if (!(await opts.ask(`This page ${how}: reading it now uses it up. Continue? [y/N] `))) {
        throw new ConfirmRequiredError();
      }
    }
  }

  const opener = opts.useOwner ? await opts.unlockOwner?.() : undefined;
  try {
    const content = await getShareContent(opts.slug);
    if (content.password_protected) throw new PageError(PASSWORD_PROTECTED_MESSAGE);
    if (!content.encrypted || content.enc_version === null) throw notEncrypted();
    const container = content.encoding === "base64" ? decodeStrictBase64(content.content) : null;
    if (container === null) throw new PageError("The server sent a page that is not a valid encrypted page.");

    if (opener) {
      const dekWrapped = ownerWrap(content.dek_wrapped_owner);
      if (!dekWrapped) {
        throw new PageError("The server sent no owner copy of this page's key: use the full link (with #key=) instead.");
      }
      try {
        return { ...(await opener.open(container, dekWrapped)), encVersion: content.enc_version };
      } catch (error) {
        if (error instanceof CryptoError && error.code === "DECRYPT_FAILED") {
          throw new PageError(
            "The owner's copy of this page's key did not open with your account key: the page may belong to another account. Use the full link (with #key=) instead.",
          );
        }
        throw new PageError(openErrorMessage(error));
      }
    }

    const key = opts.key as Uint8Array;
    try {
      return { ...(await decryptItem(container, key, { maxPlainSize: DEFAULT_MAX_PLAIN })), encVersion: content.enc_version };
    } catch (error) {
      throw new PageError(openErrorMessage(error));
    } finally {
      wipe(key);
    }
  } finally {
    opener?.close();
  }
}
