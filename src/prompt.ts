import { closeSync, openSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { ReadStream, WriteStream } from "node:tty";

export type Ask = (question: string) => Promise<string>;

/** Thrown by readHidden when there is no terminal to read from (and stdin is not one). */
export class NoTerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoTerminalError";
  }
}

/** Asks for a non-empty password twice until both entries match. */
export async function askPasswordConfirmed(ask: Ask, warn: (message: string) => void): Promise<string> {
  for (;;) {
    const first = await ask("Password: ");
    if (!first) continue;
    if ((await ask("Repeat for confirmation: ")) === first) return first;
    warn("Error: The two entered values do not match.");
  }
}

/** Writes `question` and resolves with the next input line ("" at end of input). */
export function askLine(
  question: string,
  input: NodeJS.ReadableStream,
  write: (s: string) => void,
): Promise<string> {
  write(question);
  const rl = createInterface({ input, terminal: false });
  return new Promise((resolve) => {
    let answered = false;
    rl.once("line", (line) => {
      answered = true;
      rl.close();
      resolve(line.trim());
    });
    rl.once("close", () => {
      if (!answered) resolve("");
    });
  });
}

/**
 * Writes one line to the controlling terminal, where someone answering a hidden
 * prompt is looking: an MCP client usually takes stderr for its log, so a notice
 * meant for that person would not reach them there. stderr when there is no terminal.
 */
export function tellTerminal(line: string): void {
  let fd: number | undefined;
  try {
    fd = openSync("/dev/tty", "w");
    writeSync(fd, `${line}\n`);
  } catch {
    process.stderr.write(`${line}\n`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What the hidden prompt needs from the terminal it reads: a stream it can switch to raw mode. */
export interface HiddenInput {
  setRawMode(mode: boolean): unknown;
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  removeListener(event: "data", listener: (chunk: string) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}

/** What the hidden prompt writes its question to. */
export interface HiddenOutput {
  write(text: string): unknown;
}

/** How the hidden prompt hears a hang-up: the process, or a stand-in for it. */
export interface HangupSource {
  prependOnceListener(event: "SIGHUP", listener: () => void): unknown;
  removeListener(event: "SIGHUP", listener: () => void): unknown;
}

/** How the hidden prompt hears that its client is gone: the MCP server's stdin, or a stand-in for it. */
export interface ClientSource {
  once(event: "end", listener: () => void): unknown;
  removeListener(event: "end", listener: () => void): unknown;
  /** True once the stream has ended; absent on a stream that does not say. */
  readonly readableEnded?: boolean;
}

/** Raises the signal again, so the process ends by it as it would have: the prompt's own listener is gone by then. */
const raiseAgain = (signal: "SIGHUP"): void => {
  process.kill(process.pid, signal);
};

/**
 * Reads a line from the controlling terminal without echoing it. Uses /dev/tty
 * so it works while stdin is a pipe (`cat notes.txt | dropitx -p`). With the MCP
 * server's stdin as `client`, the prompt ends when that ends.
 */
export function readHidden(question: string, client?: ClientSource): Promise<string> {
  let input: ReadStream;
  let output: WriteStream;
  try {
    const fd = openSync("/dev/tty", "r+");
    input = new ReadStream(fd);
    output = new WriteStream(fd);
  } catch {
    if (!process.stdin.isTTY) {
      return Promise.reject(
        new NoTerminalError("Cannot prompt for a password without a terminal; pass it as --password <value>"),
      );
    }
    input = process.stdin as ReadStream;
    output = process.stderr as WriteStream;
  }

  const reading = readHiddenOn(question, input, output, process, raiseAgain, client);
  if (input !== process.stdin) reading.then(() => input.destroy(), () => input.destroy());
  return reading;
}

/** Why a prompt ends that nobody will answer: the client of the MCP server closed its side of stdio. */
export const CLIENT_GONE_MESSAGE = "Aborted: the client closed its connection while the passphrase was being typed.";

/**
 * The hidden prompt over an open terminal. Node puts a terminal back on SIGINT and on
 * SIGTERM, but not on a hang-up: so a hang-up while the prompt waits is heard here, the
 * terminal is put back first, and the signal is raised again for the process to end as it
 * would have. With the MCP server's stdin as `client`, the prompt ends when that ends,
 * since its client is gone and nobody will answer.
 */
export function readHiddenOn(
  question: string,
  input: HiddenInput,
  output: HiddenOutput,
  signals: HangupSource = process,
  raise: (signal: "SIGHUP") => void = raiseAgain,
  client?: ClientSource,
): Promise<string> {
  return new Promise((resolve, reject) => {
    // A client that is gone already ends the prompt before the terminal is touched.
    if (client?.readableEnded) return reject(new Error(CLIENT_GONE_MESSAGE));
    let value = "";
    /** Puts the terminal back and stops reading. */
    const putBack = (): void => {
      signals.removeListener("SIGHUP", onHangup);
      client?.removeListener("end", onClientGone);
      input.setRawMode(false);
      input.removeListener("data", onData);
      input.pause();
    };
    const finish = (err?: Error) => {
      putBack();
      output.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onHangup = (): void => {
      putBack();
      raise("SIGHUP");
    };
    /** Nobody will answer any more: the prompt ends as one aborted, with the terminal put back. */
    const onClientGone = (): void => finish(new Error(CLIENT_GONE_MESSAGE));
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("Aborted"));
        if (ch === "\u0004" && value === "") return finish(new Error("Aborted"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch === "\u0015") value = "";
        // The keys above are the ones the prompt answers to. Any other control character
        // (Ctrl-Z, a tab, NUL, ESC, and the C1 range, U+0080 to U+009F) is not text
        // someone means to put in a passphrase.
        else if (ch > "\u001f" && (ch < "\u0080" || ch > "\u009f")) value += ch;
      }
    };
    // Heard first, and ahead of any listener the process already has: the terminal is never
    // raw without the hang-up being heard, and it is back whatever that other one does. The
    // client's end is heard before raw mode as well.
    signals.prependOnceListener("SIGHUP", onHangup);
    if (client) client.once("end", onClientGone);
    output.write(question);
    input.setRawMode(true);
    input.setEncoding("utf8");
    input.on("data", onData);
    input.resume();
  });
}
