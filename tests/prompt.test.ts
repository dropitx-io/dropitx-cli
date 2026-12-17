import { EventEmitter, once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { CLIENT_GONE_MESSAGE, type ClientSource, askLine, askPasswordConfirmed, readHiddenOn } from "../src/prompt.js";
import { Terminal } from "./helpers.js";

/** A prompt over a stand-in terminal, with the signals it hears and the ones it raises recorded. */
function prompt(client?: ClientSource) {
  const terminal = new Terminal();
  const signals = new EventEmitter();
  const raised: string[] = [];
  const answer = readHiddenOn("Account passphrase: ", terminal, terminal, signals, (signal) => raised.push(signal), client);
  return { terminal, signals, raised, answer };
}

function scripted(answers: string[]) {
  const asked: string[] = [];
  return {
    asked,
    ask: async (q: string) => {
      asked.push(q);
      const a = answers.shift();
      if (a === undefined) throw new Error("no more input");
      return a;
    },
  };
}

describe("askPasswordConfirmed", () => {
  it("returns the password once it is entered twice", async () => {
    const s = scripted(["s3cret", "s3cret"]);
    expect(await askPasswordConfirmed(s.ask, () => {})).toBe("s3cret");
    expect(s.asked).toEqual(["Password: ", "Repeat for confirmation: "]);
  });

  it("asks again after a mismatch and after an empty entry", async () => {
    const warnings: string[] = [];
    const s = scripted(["a", "b", "", "c", "c"]);
    expect(await askPasswordConfirmed(s.ask, (w) => warnings.push(w))).toBe("c");
    expect(warnings).toEqual(["Error: The two entered values do not match."]);
    expect(s.asked).toHaveLength(5);
  });
});

describe("askLine", () => {
  it("reads one line from the input stream", async () => {
    const out: string[] = [];
    const answer = await askLine("Overwrite? [y/N]: ", Readable.from(["yes\nrest\n"]), (s) => out.push(s));
    expect(answer).toBe("yes");
    expect(out.join("")).toBe("Overwrite? [y/N]: ");
  });

  it("resolves to an empty string at end of input", async () => {
    expect(await askLine("q? ", Readable.from([]), () => {})).toBe("");
  });
});

describe("readHiddenOn", () => {
  it("takes typed text only: a control key it does not handle is ignored, and Ctrl-U clears the line", async () => {
    const cases: [string, string, string][] = [
      ["\u001aphrase\u001a", "phrase", "Ctrl-Z, before and after"],
      ["a\tb", "ab", "the tab"],
      ["a\u0000b\u0007c\u001bdc", "abcdc", "NUL, BEL and ESC"],
      ["ab\u0004c", "abc", "Ctrl-D on a line that is not empty"],
      ["\u001b[A\u001b[Bphrase", "[A[Bphrase", "an escape sequence: its ESC is dropped, the rest is typed text"],
      ["wrong\u0015right", "right", "Ctrl-U clears what was typed"],
      ["ab\u0015\u0015c", "c", "Ctrl-U on an empty line changes nothing"],
      ["ab\u007fc", "ac", "DEL erases"],
      ["ab\bc", "ac", "Ctrl-H erases"],
      ["phrase é 中文", "phrase é 中文", "letters outside ASCII are typed text"],
    ];
    for (const [typed, expected, name] of cases) {
      const { terminal, answer } = prompt();
      terminal.type(typed);
      terminal.type("\r");
      expect(await answer, name).toBe(expected);
      expect(terminal.written, name).toBe("Account passphrase: \n");
    }
  });

  it("ignores the C1 control characters (U+0080 to U+009F), and nothing above them", async () => {
    const cases: [string, string, string][] = [
      ["a\u009Bb\u0085c", "abc", "CSI and NEL between letters"],
      ["x\u0080\u009Fy", "xy", "the first and the last of the range"],
      ["a\u00A0b", "a\u00A0b", "the character after the range is typed text"],
    ];
    for (const [typed, expected, name] of cases) {
      const { terminal, answer } = prompt();
      terminal.type(typed);
      terminal.type("\r");
      expect(await answer, name).toBe(expected);
      expect(terminal.written, name).toBe("Account passphrase: \n");
    }
  });

  it("Ctrl-C, and Ctrl-D on an empty line, abort with the terminal put back", async () => {
    for (const typed of ["\u0003", "\u0004", "never\u0015\u0004"]) {
      const { terminal, answer } = prompt();
      terminal.type(typed);
      await expect(answer, JSON.stringify(typed)).rejects.toThrow("Aborted");
      expect(terminal.modes).toEqual([true, false]);
      expect(terminal.written).toBe("Account passphrase: \n");
    }
  });

  it("asks without echoing, reads until Enter, and puts the terminal back", async () => {
    const { terminal, raised, answer } = prompt();
    terminal.type("sec");
    terminal.type("ret\r");
    expect(await answer).toBe("secret");
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.written).toBe("Account passphrase: \n");
    expect(raised).toEqual([]);
  });

  it("a hang-up while it waits puts the terminal back first, then ends as that signal ends any process", async () => {
    const { terminal, signals, raised, answer } = prompt();
    let settled = false;
    void answer.then(
      () => (settled = true),
      () => (settled = true),
    );
    terminal.type("sec");
    signals.emit("SIGHUP");
    expect(terminal.modes).toEqual([true, false]);
    expect(raised).toEqual(["SIGHUP"]);
    expect(signals.listenerCount("SIGHUP")).toBe(0);
    // Nothing is read after the hang-up, and the prompt neither answers nor fails: the process is ending.
    terminal.type("ret\r");
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(terminal.written).toBe("Account passphrase: ");
  });

  it("hears the hang-up ahead of a listener the process already had, so the terminal is back before that one runs", async () => {
    const order: string[] = [];
    const { terminal, signals, raised, answer } = prompt();
    signals.prependOnceListener("SIGHUP", () => order.push("an earlier listener, heard after the prompt's"));
    signals.emit("SIGHUP");
    expect(terminal.modes).toEqual([true, false]);
    expect(order).toEqual(["an earlier listener, heard after the prompt's"]);
    expect(raised).toEqual(["SIGHUP"]);
    void answer.catch(() => {});
  });

  it("once it has answered, a hang-up is no longer its business", async () => {
    const { terminal, signals, raised, answer } = prompt();
    terminal.type("done\n");
    expect(await answer).toBe("done");
    signals.emit("SIGHUP");
    expect(terminal.modes).toEqual([true, false]);
    expect(raised).toEqual([]);
  });

  it("hears a hang-up that arrives as the terminal goes raw: there is no moment where the terminal is raw and none is heard", async () => {
    const terminal = new Terminal();
    const signals = new EventEmitter();
    const raised: string[] = [];
    const setRawMode = terminal.setRawMode.bind(terminal);
    terminal.setRawMode = (mode: boolean) => {
      const back = setRawMode(mode);
      if (mode) signals.emit("SIGHUP");
      return back;
    };
    const answer = readHiddenOn("Account passphrase: ", terminal, terminal, signals, (signal) => raised.push(signal));
    expect(terminal.modes).toEqual([true, false]);
    expect(raised).toEqual(["SIGHUP"]);
    void answer.catch(() => {});
  });

  it("ends when the client's stdin ends, since nobody will answer it: the prompt rejects and the terminal is put back", async () => {
    const stdin = new PassThrough();
    const { terminal, raised, answer } = prompt(stdin);
    expect(terminal.modes).toEqual([true]);
    stdin.emit("end");
    await expect(answer).rejects.toThrow(CLIENT_GONE_MESSAGE);
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.written).toBe("Account passphrase: \n");
    expect(raised).toEqual([]);
  });

  it("a client that is gone already ends the prompt before the terminal is touched", async () => {
    const gone = new PassThrough();
    gone.resume();
    gone.push(null);
    await once(gone, "end");
    expect(gone.readableEnded).toBe(true);
    const { terminal, answer } = prompt(gone);
    await expect(answer).rejects.toThrow(CLIENT_GONE_MESSAGE);
    expect(terminal.modes).toEqual([]);
    expect(terminal.written).toBe("");
  });

  it("once it has answered, the client's end is no longer its business", async () => {
    const stdin = new PassThrough();
    const { terminal, answer } = prompt(stdin);
    terminal.type("done\r");
    expect(await answer).toBe("done");
    stdin.emit("end");
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.written).toBe("Account passphrase: \n");
  });
});
