/** Reading lines from the keyboard, with history and pasting of several lines. */

import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { Interrupted } from "./text.ts";

/** There is nobody left to answer: Ctrl-D, or the end of a pipe. */
export class EndOfInput extends Error {
  constructor() {
    super("There is no more input.");
  }
}

export interface LineReader {
  /**
   * Reads one line. Rejects with Interrupted on Ctrl-C and EndOfInput on Ctrl-D. With `fresh`, whatever was typed
   * on the keyboard before is thrown away, so that it cannot answer a question the user had not seen yet.
   */
  read(prompt: string, history?: readonly string[], fresh?: boolean): Promise<string>;
}

export type Keyboard = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (on: boolean) => unknown;
};

export function openReader(input: Keyboard, output: NodeJS.WritableStream): LineReader {
  return input.isTTY ? new KeyboardReader(input, output) : new PipeReader(input, output);
}

// Terminals wrap pasted text in these markers when asked to. Without them a pasted line break
// looks like the Enter key, and every line would be sent as a message of its own.
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MARK_PASTES = "\x1b[?2004h";
const STOP_MARKING = "\x1b[?2004l";
/** Stands for a line break while the text is being edited on one line. */
const LINE_BREAK = "␤";
/** Keys that were typed early arrive as soon as we start to read. Nobody answers a new question this fast. */
const EARLY = 100;

// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

const toOneLine = (text: string) =>
  text.replace(/\r\n?/g, "\n").replace(CONTROL, "").replaceAll("\n", LINE_BREAK);

class KeyboardReader implements LineReader {
  readonly #input: Keyboard;
  readonly #output: NodeJS.WritableStream;
  #pending = ""; // typed or pasted, but not used yet

  constructor(input: Keyboard, output: NodeJS.WritableStream) {
    this.#input = input;
    this.#output = output;
    input.setEncoding("utf8");
    input.pause();
  }

  read(prompt: string, history: readonly string[] = [], fresh = false): Promise<string> {
    if (fresh) this.#pending = "";
    const ignoreUntil = fresh ? performance.now() + EARLY : 0;
    // readline edits the line, but gets its keys from us, so that we can treat pastes separately.
    const keys = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: (on: boolean) => this.#input.setRawMode?.(on),
    });
    const editor = createInterface({
      input: keys,
      output: this.#output,
      terminal: true,
      prompt,
      history: history.map(toOneLine),
      historySize: 1_000,
    });
    this.#output.write(MARK_PASTES);

    return new Promise((resolve, reject) => {
      let open = true;
      const finish = (settle: () => void) => {
        if (!open) return;
        open = false;
        this.#input.off("data", onData);
        this.#input.off("end", onEnd);
        this.#input.pause();
        this.#output.write(STOP_MARKING);
        editor.close();
        settle();
      };
      const onData = (data: string | Buffer) => {
        if (performance.now() < ignoreUntil && !data.includes("\x03")) return; // Ctrl-C always counts
        this.#pending += data;
        feed();
      };
      const onEnd = () => finish(() => reject(new EndOfInput()));
      const feed = () => {
        while (open && this.#pending) {
          const step = nextStep(this.#pending);
          if (!step) return; // half a marker; wait for the rest
          this.#pending = this.#pending.slice(step.used);
          if (step.paste !== undefined) editor.write(toOneLine(step.paste));
          else keys.emit("data", step.keys);
        }
      };
      editor.on("line", (line) => finish(() => resolve(line.replaceAll(LINE_BREAK, "\n"))));
      editor.on("SIGINT", () => {
        this.#output.write("\n");
        finish(() => reject(new Interrupted()));
      });
      editor.on("close", () => finish(() => reject(new EndOfInput()))); // Ctrl-D
      this.#input.on("data", onData);
      this.#input.on("end", onEnd);
      this.#input.resume();
      editor.prompt();
      feed();
    });
  }
}

/** Splits off the next paste, or the keys up to the next Enter or paste. */
function nextStep(text: string): { used: number; paste?: string; keys?: string } | undefined {
  if (text.startsWith(PASTE_START)) {
    const end = text.indexOf(PASTE_END);
    if (end === -1) return undefined;
    return { used: end + PASTE_END.length, paste: text.slice(PASTE_START.length, end) };
  }
  let stop = text.length;
  const paste = text.indexOf(PASTE_START);
  if (paste !== -1) stop = paste;
  const enter = text.search(/[\r\n]/);
  if (enter !== -1 && enter < stop) stop = enter + 1;
  else if (paste === -1) {
    // The marker may arrive in two pieces.
    const half = [5, 4, 3].find((length) => text.endsWith(PASTE_START.slice(0, length))) ?? 0;
    if (half === text.length) return undefined;
    stop -= half;
  }
  return { used: stop, keys: text.slice(0, stop) };
}

/** Used when input comes from a file or another program. */
class PipeReader implements LineReader {
  readonly #input: NodeJS.ReadableStream;
  readonly #output: NodeJS.WritableStream;
  #lines: AsyncIterator<string> | undefined;

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
    this.#input = input;
    this.#output = output;
  }

  async read(prompt: string): Promise<string> {
    this.#output.write(prompt);
    // Opened on first use, because an open pipe keeps the program from ending.
    this.#lines ??= createInterface({ input: this.#input })[Symbol.asyncIterator]();
    const { done, value } = await this.#lines.next();
    if (done) throw new EndOfInput();
    this.#output.write("\n");
    return value;
  }
}
