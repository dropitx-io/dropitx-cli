import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { Argument, Command, CommanderError } from "commander";
import {
  type KeyFlags,
  type SealedItem,
  type UnlockedAccount,
  createAccountKey,
  loadUnlockedAccount,
  openOwnerItem,
  readNewPassphrase,
  sealItem,
} from "./account-key.js";
import { getApiKey, getApiUrl, setApiKey, setApiUrl } from "./config.js";
import { CryptoError, b64urlDecode, type ItemMeta, utf8Encode, withKeyFragment, wipe } from "./crypto/index.js";
import { type EncryptedItemResult, createEncryptedItem, getAccountKey } from "./e2ee-client.js";
import { UNTITLED_NAME, buildItemMeta, displayName, downloadFileName, fileItemMeta, pageMime } from "./items.js";
import { formatEncryptedUpload, formatTable, formatUploadResult, maskKey, painter } from "./output.js";
import { ConfirmRequiredError, type OpenedItem, type PageTarget, PageError, parsePageTarget, readEncryptedPage } from "./page-reader.js";
import { type Ask, askLine, askPasswordConfirmed } from "./prompt.js";
import { qrTerminal, saveQrImage } from "./qr.js";
import { BUNDLED_SKILL_DIR, installSkill, skillDestination } from "./skill-install.js";
import { terminalSafe } from "./terminal.js";
import { addComment, listComments } from "./v1-client.js";
import { type UploadOptions, type UploadResult, uploadFile, uploadStdin, uploadText } from "./uploader.js";
import { registerVaultCommands } from "./vault/commands.js";
import { VERSION } from "./version.js";

/** Everything the CLI touches outside the process, so tests can drive it in memory. */
export interface CliIO {
  stdin: NodeJS.ReadableStream;
  /** False when input is piped in. */
  stdinIsTTY: boolean;
  out: (s: string) => void;
  err: (s: string) => void;
  color: boolean;
  /** Reads one line without echo (passwords). */
  askHidden: Ask;
  /** Writes raw bytes (a decrypted page) to the output. Without it they are written as UTF-8 text. */
  writeBytes?: (bytes: Uint8Array) => void;
  /** This process, for the lock of a vault folder: its id, and whether a process with an id is running. */
  pid: number;
  alive: (pid: number) => boolean;
}

/** Thrown by actions to stop with an exit code after printing their own message. */
class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

interface UploadFlags {
  password?: string | true;
  expires?: string;
  burn?: boolean;
  slug?: string;
  qr?: boolean;
  qrFile?: string;
  /** Seal on this machine before anything is uploaded. */
  encrypt?: boolean;
  /** The account passphrase is on stdin (one line). */
  keyStdin?: boolean;
}

interface GetFlags {
  out?: string;
  key?: string;
  unlock?: boolean;
  keyStdin?: boolean;
  yes?: boolean;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function buildProgram(io: CliIO): Command {
  const p = painter(io.color);
  const line = (s = "") => io.out(`${s}\n`);
  /** Prints the error (and usage hints) to stderr and exits 1. */
  const fail = (message: string, ...hints: string[]): never => {
    io.err(`${p.red(message)}\n`);
    for (const h of hints) io.err(`${h}\n`);
    throw new Exit(1);
  };

  /** Prints the error (and usage hints) to stderr and exits 2: the arguments cannot be right. */
  const failUsage = (message: string, ...hints: string[]): never => {
    io.err(`${p.red(message)}\n`);
    for (const h of hints) io.err(`${h}\n`);
    throw new Exit(2);
  };

  /** `-p` with no value means "ask me"; a value is used as-is. */
  const resolvePassword = async (password: string | true | undefined) =>
    password === true ? askPasswordConfirmed(io.askHidden, (w) => io.err(`${w}\n`)) : password;

  const uploadOptions = async (f: UploadFlags): Promise<UploadOptions> => ({
    password: await resolvePassword(f.password),
    expires: f.expires,
    burn: f.burn,
    slug: f.slug,
  });

  const outBytes = (bytes: Uint8Array): void => {
    if (io.writeBytes) io.writeBytes(bytes);
    else io.out(Buffer.from(bytes).toString("utf8"));
  };

  /** Reads a stream to the end. */
  async function readAll(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    return new Uint8Array(Buffer.concat(chunks));
  }

  const ENCRYPTED_EXPIRES = ["1h", "6h", "24h", "7d", "30d"];

  /** `--expires` for an encrypted page: the server reads 1h, 6h, 24h, 7d, 30d or a number of seconds; anything else means 30 days there. */
  const encryptedExpires = (expires: string | undefined): string | undefined => {
    if (expires === undefined || ENCRYPTED_EXPIRES.includes(expires) || /^\d+$/.test(expires)) return expires;
    io.err(
      `${p.yellow(`Warning: --expires ${expires} is not one of 1h, 6h, 24h, 7d, 30d or a number of seconds: the server keeps the page for 30 days.`)}\n`,
    );
    return undefined;
  };

  /** The unlocked account key, or the error and exit 1. The caller wipes it in a finally block. */
  const unlockAccount = async (f: KeyFlags): Promise<UnlockedAccount> => {
    try {
      return await loadUnlockedAccount(io, f, (m) => io.err(`${p.yellow(m)}\n`));
    } catch (e) {
      return fail(`Error: ${errorMessage(e)}`);
    }
  };

  const sealError = (e: unknown, name: string): string =>
    e instanceof CryptoError && e.code === "TOO_LARGE"
      ? `${name} is over the 50 MiB limit for encrypted items.`
      : errorMessage(e);

  interface ToSeal {
    /** What to call the item in the result block. */
    label: string;
    /** How an error names it: the path as it was given, or the label. */
    source?: string;
    plaintext: Uint8Array;
    meta: ItemMeta;
  }

  /** Seals one item, stores it, prints its result and returns the link with its key. */
  async function publishEncrypted(item: ToSeal, opts: UploadOptions, account: UnlockedAccount): Promise<string> {
    let sealed: SealedItem;
    try {
      sealed = await sealItem(item.plaintext, item.meta, account);
    } catch (e) {
      return fail(`Error: ${sealError(e, item.source ?? item.label)}`);
    }
    try {
      let result: EncryptedItemResult;
      try {
        result = await createEncryptedItem(sealed.container, sealed.dekWrapped, {
          expiresIn: opts.expires,
          burnAfterReading: opts.burn === true,
          password: opts.password,
          customSlug: opts.slug,
        });
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      if (!result.url) return fail("Error: The server did not send the page address.");
      const urlWithKey = withKeyFragment(result.url, sealed.dataKey);
      io.out(formatEncryptedUpload(result, urlWithKey, item.label, p));
      return urlWithKey;
    } finally {
      wipe(sealed.dataKey);
    }
  }

  /** What follows every encrypted upload: the warning about the key in the link, then the QR options. */
  async function afterEncrypted(links: string[], f: UploadFlags): Promise<void> {
    io.err(`${p.yellow("The key is in the link after #key=. Anyone with the full link can read it.")}\n`);
    if (f.qr) await showQr(links[0], links.length === 1 ? "QR Code:" : "QR Code (first file):");
    if (f.qrFile) {
      await saveQrImage(links[0], f.qrFile);
      line();
      line(p.green(`QR code saved to: ${f.qrFile}`));
    }
  }

  const REFUSE_KEY_STDIN_PIPE = "Error: With --key-stdin, stdin carries the passphrase: give upload file arguments instead.";
  const REFUSE_KEY_STDIN_TERMINAL = "Error: --key-stdin was given but stdin is a terminal: the passphrase would show as it is typed.";

  /** On a terminal --key-stdin would echo the passphrase as it is typed: refuse it before anything is asked or fetched. */
  const refuseKeyStdinOnTerminal = (f: KeyFlags): void => {
    if (f.keyStdin && io.stdinIsTTY) fail(REFUSE_KEY_STDIN_TERMINAL, "Leave --key-stdin out to be asked for the passphrase, or pipe it in.");
  };

  /** `upload <file>... --encrypt`: one passphrase for all files, each sealed on its own. */
  async function uploadFilesEncrypted(files: string[], f: UploadFlags) {
    refuseKeyStdinOnTerminal(f);
    const opts = await uploadOptions({ ...f, expires: encryptedExpires(f.expires), slug: files.length === 1 ? f.slug : undefined });
    const account = await unlockAccount({ keyStdin: f.keyStdin });
    try {
      const links: string[] = [];
      for (const file of files) {
        io.err(`${p.dim(`Encrypting ${file}...`)}\n`);
        let bytes: Uint8Array;
        try {
          bytes = readFileSync(file);
        } catch (e) {
          return fail(`Error reading ${file}: ${errorMessage(e)}`);
        }
        links.push(
          await publishEncrypted({ label: basename(file), source: file, plaintext: bytes, meta: fileItemMeta(file, bytes) }, opts, account),
        );
      }
      await afterEncrypted(links, f);
    } finally {
      account.wipe();
    }
  }

  /** A pipe into `--encrypt`: the piped bytes are sealed as stdin.txt; the passphrase comes from the environment or the prompt. */
  async function uploadPipedEncrypted(f: UploadFlags) {
    const bytes = await readAll(io.stdin);
    if (bytes.length === 0) fail("Error: No content from stdin");
    const opts = await uploadOptions({ ...f, expires: encryptedExpires(f.expires) });
    const account = await unlockAccount({});
    try {
      await afterEncrypted([await publishEncrypted({ label: "stdin.txt", plaintext: bytes, meta: fileItemMeta("stdin.txt", bytes) }, opts, account)], f);
    } finally {
      account.wipe();
    }
  }

  async function showQr(url: string, heading: string) {
    line();
    line(p.bold(heading));
    io.out(await qrTerminal(url, { color: io.color }));
  }

  async function printResult(result: UploadResult, f: Pick<UploadFlags, "qr" | "qrFile">) {
    io.out(formatUploadResult(result, p));
    if (f.qr) await showQr(result.url, "QR Code:");
    if (f.qrFile) {
      await saveQrImage(result.url, f.qrFile);
      line();
      line(p.green(`QR code saved to: ${f.qrFile}`));
    }
  }

  async function uploadPiped(f: UploadFlags) {
    const opts = await uploadOptions(f);
    let result: UploadResult;
    try {
      result = await uploadStdin(io.stdin, opts);
    } catch (e) {
      return fail(`Error: ${errorMessage(e)}`);
    }
    await printResult(result, f);
  }

  const withUploadOptions = (cmd: Command, { qrFile = true } = {}) => {
    cmd
      .option("-p, --password [password]", "Password protection (prompts if no value)")
      .option("-e, --expires <time>", "Expiration time (e.g., 1h, 7d, 1w)")
      .option("-b, --burn", "Burn after reading")
      .option("-s, --slug <slug>", "Custom slug (3-32 chars)")
      .option("-q, --qr", "Show QR code")
      .option("--encrypt", "Encrypt on this machine before uploading (needs `dropitx key init`)")
      .option("--key-stdin", "Read the account passphrase from stdin (one line)");
    if (qrFile) cmd.option("--qr-file <path>", "Save QR code to file");
    return cmd;
  };

  const program = new Command("dropitx");
  program
    .description(
      [
        "DropItX — Developer-friendly file sharing from the command line.",
        "",
        "Upload files, text, and pipes to DropItX with simple commands.",
        "",
        "Examples:",
        "  dropitx upload file.txt",
        "  echo hello | dropitx",
        "  dropitx upload file.txt --expires 1h --password",
        "  dropitx upload secret.txt --encrypt",
        "  dropitx get https://dropitx.site/s/abc#key=...",
        "  dropitx config set-key shk_xxx",
      ].join("\n"),
    )
    .version(VERSION, "--version", "Show the version and exit")
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeOut: io.out, writeErr: io.err });
  withUploadOptions(program).action(async (f: UploadFlags) => {
    if (io.stdinIsTTY) {
      program.outputHelp();
      return;
    }
    if (f.encrypt && f.keyStdin) fail(REFUSE_KEY_STDIN_PIPE, "Usage: dropitx upload <file> --encrypt --key-stdin");
    if (f.encrypt) {
      await uploadPipedEncrypted(f);
      return;
    }
    await uploadPiped(f);
  });

  withUploadOptions(
    program
      .command("upload")
      .description("Upload files to DropItX. With no files, uploads piped stdin.")
      .argument("[files...]", "Files to upload"),
  ).action(async (files: string[], f: UploadFlags) => {
    for (const file of files) {
      if (!existsSync(file)) {
        io.err(`${p.red(`Error: Invalid value for '[FILES]...': Path '${file}' does not exist.`)}\n`);
        throw new Exit(2); // usage error, like a bad argument
      }
    }
    if (files.length === 0) {
      if (io.stdinIsTTY) {
        fail("Error: No files specified and no input from stdin", "Usage: dropitx upload <file> or echo hello | dropitx");
      }
      if (f.encrypt && f.keyStdin) fail(REFUSE_KEY_STDIN_PIPE, "Usage: dropitx upload <file> --encrypt --key-stdin");
      if (f.encrypt) {
        await uploadPipedEncrypted(f);
        return;
      }
      await uploadPiped(f);
      return;
    }
    if (f.encrypt) {
      await uploadFilesEncrypted(files, f);
      return;
    }

    const opts = await uploadOptions(f);
    const results: UploadResult[] = [];
    for (const file of files) {
      io.err(`${p.dim(`Uploading ${file}...`)}\n`);
      try {
        // A custom slug only makes sense for a single file.
        results.push(await uploadFile(file, { ...opts, slug: files.length === 1 ? opts.slug : undefined }));
      } catch (e) {
        fail(`Error uploading ${file}: ${errorMessage(e)}`);
      }
    }

    if (results.length === 1) {
      await printResult(results[0], f);
      return;
    }
    io.out(formatTable("Upload Results", ["File", "URL", "Slug"], results.map((r) => [r.filename, r.url, r.slug]), p));
    if (f.qr) await showQr(results[0].url, "QR Code (first file):");
  });

  withUploadOptions(
    program
      .command("text")
      .description("Upload text content directly.")
      .argument("<content>", "Text to upload")
      .option("-f, --filename <name>", "Filename for the content"),
    { qrFile: false },
  ).action(async (content: string, f: UploadFlags & { filename?: string }) => {
    if (f.encrypt) {
      refuseKeyStdinOnTerminal(f);
      const meta = buildItemMeta(f.filename ?? UNTITLED_NAME, pageMime(f.filename));
      const opts = await uploadOptions({ ...f, expires: encryptedExpires(f.expires) });
      const account = await unlockAccount({ keyStdin: f.keyStdin });
      try {
        await afterEncrypted([await publishEncrypted({ label: meta.name, plaintext: utf8Encode(content), meta }, opts, account)], f);
      } finally {
        account.wipe();
      }
      return;
    }
    const opts = await uploadOptions(f);
    let result: UploadResult;
    try {
      result = await uploadText(content, { ...opts, filename: f.filename });
    } catch (e) {
      return fail(`Error: ${errorMessage(e)}`);
    }
    await printResult(result, { qr: f.qr });
  });

  program
    .command("config")
    .description("Manage DropItX CLI configuration (~/.dropitx/config.json).")
    .addArgument(new Argument("<action>", "set-key <api_key> | show | set-url <url>").choices(["set-key", "show", "set-url"]))
    .argument("[value]", "API key or URL")
    .action((action: string, value: string | undefined) => {
      if (action === "set-key") {
        if (!value) fail("Error: API key required", "Usage: dropitx config set-key <your-api-key>");
        setApiKey(value as string);
        line(p.green("API key saved successfully"));
        line(p.dim("Config file: ~/.dropitx/config.json"));
      } else if (action === "show") {
        const key = getApiKey();
        io.out(
          formatTable(
            "DropItX Configuration",
            ["Setting", "Value"],
            [
              ["API URL", getApiUrl()],
              ["API Key", key ? maskKey(key) : "Not set"],
            ],
            p,
          ),
        );
      } else {
        if (!value) fail("Error: URL required", "Usage: dropitx config set-url https://api.dropitx.site");
        setApiUrl(value as string);
        line(p.green(`API URL set to: ${value}`));
      }
    });

  const keyCommand = program
    .command("key")
    .description("Manage the account key that encrypted pages are sealed with (needs an API key).");

  keyCommand
    .command("init")
    .description("Create the account key and print its recovery code once. Asks for a passphrase, typed twice and hidden.")
    .option("--key-stdin", "Read the passphrase from stdin (one line)")
    .action(async (f: KeyFlags) => {
      refuseKeyStdinOnTerminal(f);
      let existing: Awaited<ReturnType<typeof getAccountKey>>;
      try {
        existing = await getAccountKey();
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      if (existing !== null) {
        return fail(`Error: An account key is already set up${existing.updated_at ? ` (updated ${existing.updated_at})` : ""}. Nothing was changed.`);
      }
      let passphrase: string;
      try {
        passphrase = await readNewPassphrase(io, f, (m) => io.err(`${p.yellow(m)}\n`));
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      let created: Awaited<ReturnType<typeof createAccountKey>>;
      try {
        created = await createAccountKey(passphrase);
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      line(p.green("Account key created."));
      line(`Recovery code: ${p.bold(created.recoveryCode)}`);
      line();
      line("Keep this code somewhere safe: it is shown only this once. It recovers the account");
      line("key if the passphrase is lost. Without the passphrase and the code, the pages");
      line("encrypted with this key cannot be opened again.");
    });

  keyCommand
    .command("status")
    .description("Say whether the account key exists, and when it was last updated. Never shows key material.")
    .action(async () => {
      let record: Awaited<ReturnType<typeof getAccountKey>>;
      try {
        record = await getAccountKey();
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      if (record === null) {
        line("Account key: not set up");
        line(p.dim("Run `dropitx key init` to create one."));
        return;
      }
      io.out(
        formatTable(
          "Account Key",
          ["Setting", "Value"],
          [
            ["Status", "set up"],
            ["Updated", record.updated_at ?? "unknown"],
            ["Key derivation", `${terminalSafe(record.kdf.id)} (${record.kdf.iterations.toLocaleString("en-US")} iterations)`],
          ],
          p,
        ),
      );
    });

  program
    .command("get")
    .description(
      "Fetch a page. An encrypted page is decrypted on this machine: give the full link with its #key=..., " +
        "pass --key, or use --unlock for a page encrypted with your own account key.",
    )
    .argument("<url|slug>", "A page link (https://dropitx.site/s/<slug>) or a slug")
    .option("-o, --out <file>", "Write the content to this file instead of stdout")
    .option("--key <base64url>", "The data key of the encrypted page, when the link has no #key=")
    .option("--unlock", "Open your own copy of the page with the account passphrase")
    .option("--key-stdin", "Read the account passphrase from stdin (one line)")
    .option("-y, --yes", "Read the page even when reading uses it up (burn after reading, one download)")
    .action(async (target: string, f: GetFlags) => {
      if (f.unlock === true) refuseKeyStdinOnTerminal(f);
      let page: PageTarget;
      try {
        page = parsePageTarget(target);
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      let key = page.key;
      if (f.unlock === true) {
        if (key) wipe(key);
        key = null;
      } else if (key === null && f.key !== undefined) {
        try {
          key = b64urlDecode(f.key);
        } catch {
          key = null;
        }
        if (key === null || key.length !== 32) {
          return fail("Error: --key must be the data key of the link: the 43 characters after #key=.");
        }
      }
      let opened: OpenedItem;
      try {
        opened = await readEncryptedPage({
          slug: page.slug,
          url: page.url,
          key,
          useOwner: f.unlock === true,
          confirm: f.yes,
          ask: async (question) => {
            if (!io.stdinIsTTY) {
              throw new PageError("Reading this page uses it up and there is no terminal to ask: pass --yes to continue.");
            }
            return /^y(es)?$/i.test(await askLine(question, io.stdin, io.err));
          },
          unlockOwner: async () => {
            const account = await unlockAccount({ keyStdin: f.keyStdin });
            return { open: (container, dekWrapped) => openOwnerItem(container, dekWrapped, account), close: () => account.wipe() };
          },
        });
      } catch (e) {
        if (e instanceof Exit) throw e;
        if (e instanceof ConfirmRequiredError) return fail(`Error: ${e.message} Pass --yes to read it anyway.`);
        return fail(`Error: ${errorMessage(e)}`);
      }
      const name = displayName(opened.meta);
      try {
        if (f.out) {
          writeFileSync(f.out, opened.plaintext);
          line(p.green(`Saved to: ${f.out}`));
          if (name !== basename(f.out)) line(`Name: ${name}`);
          return;
        }
        if (opened.meta.kind === "binary") {
          const file = downloadFileName(opened.meta, page.slug);
          if (existsSync(file)) return fail(`Error: ${file} already exists: pass --out <file> to choose another name.`);
          writeFileSync(file, opened.plaintext, { flag: "wx" });
          line(p.green(`Saved to: ${file}`));
          return;
        }
        // The name goes to stderr, so stdout holds the page and nothing else.
        io.err(`${p.dim(`Name: ${name}`)}\n`);
        outBytes(opened.plaintext);
      } catch (e) {
        if (e instanceof Exit) throw e;
        return fail(`Error: ${errorMessage(e)}`);
      }
    });

  program
    .command("qr")
    .description("Generate a QR code for a DropItX URL.")
    .argument("<url>", "URL to encode")
    .option("-o, --output <path>", "Save the QR code image to a file instead of printing it")
    .action(async (url: string, f: { output?: string }) => {
      if (f.output) {
        await saveQrImage(url, f.output);
        line(p.green(`QR code saved to: ${f.output}`));
      } else {
        io.out(await qrTerminal(url, { color: io.color }));
      }
    });

  const comments = program.command("comments").description("Read and post comments on a DropItX page (needs an API key).");

  // Anyone can post a comment, so each of its strings is cleaned where it is shown. The
  // text is cleaned line by line: it keeps its line breaks, which terminalSafe removes.
  const printComment = (c: Record<string, unknown>) => {
    const parent = terminalSafe(String(c.parent_id ?? ""));
    const reply = typeof c.parent_id === "string" && c.parent_id ? `  ${p.dim(`reply to ${parent}`)}` : "";
    const who = `${terminalSafe(String(c.author_name ?? ""))} (${c.verified === true ? "verified" : "unverified"})`;
    line(`${p.bold(terminalSafe(String(c.id ?? "")))}  ${who}  ${p.dim(terminalSafe(String(c.created_at ?? "")))}${reply}`);
    for (const text of String(c.content ?? "").split("\n")) line(`    ${terminalSafe(text)}`);
  };

  comments
    .command("list")
    .description("List the comments on a page. With --since, only newer ones, oldest first.")
    .argument("<slug>", "Page slug")
    .option("--since <timestamp>", "Only comments after this ISO 8601 timestamp")
    .option("--password <password>", "Share password of a password-protected page")
    .action(async (slug: string, f: { since?: string; password?: string }) => {
      let data: Record<string, unknown>;
      try {
        data = await listComments(slug, { since: f.since, password: f.password });
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      const items = Array.isArray(data.comments) ? (data.comments as Record<string, unknown>[]) : [];
      if (items.length === 0) line(p.dim("No comments."));
      for (const c of items) printComment(c);
    });

  comments
    .command("add")
    .description("Post a comment, signed by your API key.")
    .argument("<slug>", "Page slug")
    .argument("<text>", "Comment text")
    .option("--reply-to <id>", "Id of the comment you are replying to")
    .option("--password <password>", "Share password of a password-protected page")
    .action(async (slug: string, text: string, f: { replyTo?: string; password?: string }) => {
      let data: Record<string, unknown>;
      try {
        data = await addComment(slug, text, { parentId: f.replyTo, password: f.password });
      } catch (e) {
        return fail(`Error: ${errorMessage(e)}`);
      }
      line(p.green("Comment posted"));
      printComment(data);
    });

  program
    .command("mcp")
    .summary("Start the MCP stdio server for AI agents")
    .description(
      [
        "Start the MCP stdio server for AI agents.",
        "",
        "Exposes 14 tools: publish_page, update_page, get_page, list_pages, delete_page,",
        "list_revisions, get_revision, restore_revision, list_comments, add_comment,",
        "vault_search, vault_read, vault_write, vault_backlinks.",
        "",
        "Configure in Claude Code:",
        "  claude mcp add dropitx --env DROPITX_API_KEY=shk_... -- npx -y dropitx mcp",
      ].join("\n"),
    )
    .action(async () => {
      const { runServer } = await import("./mcp-server.js");
      await runServer();
    });

  program
    .command("skill")
    .description("Manage the drop-plan Claude Code skill.")
    .command("install")
    .summary("Install the drop-plan Claude Code skill")
    .description(
      "Install the drop-plan Claude Code skill to ~/.claude/skills/drop-plan.\n" +
        "Re-run with --force to pick up the copy bundled with a newer dropitx.",
    )
    .option("--force", "Overwrite an existing installed copy")
    .action(async (f: { force?: boolean }) => {
      if (!existsSync(BUNDLED_SKILL_DIR)) fail("Error: bundled skill content not found in this install");
      const dest = skillDestination();
      if (existsSync(dest)) {
        if (!f.force) {
          line(p.yellow(`Already installed at ${dest}`));
          line("Use --force to overwrite with the bundled copy.");
          return;
        }
        const answer = await askLine(`Overwrite ${dest}? [y/N]: `, io.stdin, io.out);
        if (!/^y(es)?$/i.test(answer)) {
          line();
          line(p.dim("Aborted, no changes made"));
          return;
        }
      }
      installSkill(dest);
      line(p.green(`Installed drop-plan skill to: ${dest}`));
      line(p.dim('Try: /drop-plan, or just say "share this plan"'));
    });

  registerVaultCommands(program, {
    io,
    paint: p,
    fail,
    failUsage,
    unlock: (f) => unlockAccount(f),
    refuseKeyStdinOnTerminal,
  });

  return program;
}

/** Parses `argv` (without node and script) and returns the exit code. */
export async function run(argv: string[], io: CliIO): Promise<number> {
  try {
    await buildProgram(io).parseAsync(argv, { from: "user" });
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    if (e instanceof CommanderError) return e.exitCode;
    io.err(`Error: ${errorMessage(e)}\n`);
    return 1;
  }
}
