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

/**
 * Reads a line from the controlling terminal without echoing it. Uses /dev/tty
 * so it works while stdin is a pipe (`cat notes.txt | dropitx -p`).
 */
export function readHidden(question: string): Promise<string> {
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

  output.write(question);
  input.setRawMode(true);
  input.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (err?: Error) => {
      input.setRawMode(false);
      input.removeListener("data", onData);
      input.pause();
      output.write("\n");
      if (input !== process.stdin) input.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("Aborted"));
        if (ch === "\u0004" && value === "") return finish(new Error("Aborted"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on("data", onData);
    input.resume();
  });
}
