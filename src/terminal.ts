/** Everything the user sees, and the questions they are asked. */

import { styleText } from "node:util";
import type { EventKind } from "./api/types.ts";
import { EndOfInput, type LineReader } from "./input.ts";
import type { UI } from "./loop.ts";
import { type ApprovalRequest, MAX_DETAIL_LINES } from "./permissions.ts";
import { clip, visible, widthOf } from "./text.ts";

type Style = Parameters<typeof styleText>[0];
export type Output = NodeJS.WritableStream & { isTTY?: boolean; columns?: number };

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const CLEAR_LINE = "\r\x1b[2K";
const ANSWERS = new Map(
  Object.entries({ y: "yes", yes: "yes", n: "no", no: "no", a: "always", always: "always" }),
);

export class Terminal implements UI {
  readonly #output: Output;
  readonly #input: LineReader;
  #midLine = false;
  #spinner: { label: string; started: number; timer: NodeJS.Timeout } | undefined;

  constructor(output: Output, input: LineReader) {
    this.#output = output;
    this.#input = input;
  }

  #style(style: Style | undefined, text: string): string {
    if (!style || !text) return text;
    // Without the stream, colours would also end up in files and pipes.
    return styleText(style, text, { stream: this.#output as NodeJS.WriteStream });
  }

  say(text: string, style?: Style): void {
    this.endReply();
    this.#output.write(`${this.#style(style, visible(text))}\n`);
  }

  /** A label with a running clock, so a stall never looks like a freeze. */
  waiting(label = "waiting for the model"): void {
    if (this.#spinner?.label === label) return;
    this.#stopWaiting();
    if (!this.#output.isTTY) return;
    const started = performance.now();
    let frame = 0;
    const draw = () => {
      const seconds = Math.floor((performance.now() - started) / 1000);
      const hint = seconds >= 20 ? "  (nothing yet; Ctrl-C to stop)" : "";
      const line = `${FRAMES[frame++ % FRAMES.length]} ${label}... ${seconds}s${hint}`;
      this.#output.write(CLEAR_LINE + this.#style("dim", line));
    };
    this.#spinner = { label, started, timer: setInterval(draw, 100) };
    draw();
  }

  #stopWaiting(): void {
    if (!this.#spinner) return;
    clearInterval(this.#spinner.timer);
    this.#spinner = undefined;
    this.#output.write(CLEAR_LINE);
  }

  event(kind: EventKind, text: string): void {
    if (kind === "text") {
      this.#stopWaiting();
      this.#output.write(visible(text));
      this.#midLine = !text.endsWith("\n");
      return;
    }
    if (this.#midLine) this.endReply();
    this.waiting(kind === "reasoning" ? "thinking" : "preparing a tool call");
  }

  endReply(): void {
    this.#stopWaiting();
    if (this.#midLine) {
      this.#output.write("\n");
      this.#midLine = false;
    }
  }

  /** The terminal has just printed ^C, so what comes next belongs on a new line. */
  interrupted(): void {
    if (this.#output.isTTY) this.#midLine = true;
  }

  toolStarted(name: string, args: Record<string, unknown>): void {
    const main = ["command", "path", "pattern", "query", "text"].find((key) => key in args);
    this.say(`● ${name} ${main ? clip(String(args[main]), 200) : ""}`.trimEnd(), "cyan");
  }

  toolFinished(name: string, result: string): void {
    // File contents are for the model. For everything else a few lines are useful to see.
    const lines = result.split("\n");
    if (name === "read_file" && !/^(Error|The user)/.test(result)) {
      this.say(`  ${lines.length} lines`, "dim");
      return;
    }
    const shown =
      lines.length <= 8
        ? lines
        : [...lines.slice(0, 3), `... ${lines.length - 7} more lines ...`, ...lines.slice(-4)];
    this.say(shown.map((line) => `  ${clip(line, 300)}`).join("\n"), "dim");
  }

  notice(text: string): void {
    this.say(text, "yellow");
  }

  error(text: string): void {
    this.say(text, ["bold", "red"]);
  }

  async ask(request: ApprovalRequest): Promise<string> {
    const lines = request.detail ? visible(request.detail).split("\n") : [];
    const once = request.always === undefined;
    if (once) this.#assertFits(lines);
    this.say(request.title, ["bold", "yellow"]);
    const colours = new Map<string, Style>([
      ["+", "green"],
      ["-", "red"],
      ["@", "cyan"],
    ]);
    for (const line of lines.slice(0, MAX_DETAIL_LINES)) {
      const style = lines.length > 1 ? colours.get(line[0] ?? "") : undefined;
      this.#output.write(`${this.#style(style, `  ${line}`)}\n`);
    }
    if (lines.length > MAX_DETAIL_LINES) {
      this.notice(`  ${lines.length - MAX_DETAIL_LINES} more lines are NOT shown.`);
    }
    const always = once ? "" : ` [a]lways (${request.always}, until you quit),`;
    this.say(`[y]es, [n]o,${always} or type what to do instead`, "dim");
    while (true) {
      const typed = await this.#answer(once);
      if (!typed) continue;
      const answer = ANSWERS.get(typed.toLowerCase()) ?? typed;
      if (!once || answer !== "always") return answer;
      this.notice('There is no "always" for this, so that counts as a no.');
      return "no";
    }
  }

  /** The user must see all of it, and no line may be wrapped, because its rest could look like our own text. */
  #assertFits(lines: string[]): void {
    if (lines.length > MAX_DETAIL_LINES) {
      throw new Error(`this needs more than ${MAX_DETAIL_LINES} lines, so the user cannot be asked about it`);
    }
    const { columns } = this.#output;
    const needed = Math.max(0, ...lines.map(widthOf)) + 2;
    if (columns && columns < needed) {
      throw new Error(
        `the terminal is too narrow to ask the user about this. It has ${columns} columns and needs ${needed}. ` +
          "Nothing was done. The user can make the window wider, and then ask for it again",
      );
    }
  }

  async confirm(question: string): Promise<boolean> {
    this.say(`${question} [y/n]`, ["bold", "yellow"]);
    return ["y", "yes"].includes((await this.#answer()).toLowerCase());
  }

  /** With `fresh`, what was typed before the question does not count. */
  async #answer(fresh = false): Promise<string> {
    try {
      return (await this.#input.read("> ", [], fresh)).trim();
    } catch (error) {
      if (error instanceof EndOfInput) return "no"; // nobody there to approve
      throw error;
    }
  }

  /** Asks for a value during setup. Without a default, it keeps asking. */
  async question(text: string, otherwise?: string): Promise<string> {
    this.endReply();
    while (true) {
      const answer = (await this.#input.read(`${text}${otherwise ? ` [${otherwise}]` : ""}: `)).trim();
      if (answer || otherwise !== undefined) return answer || (otherwise ?? "");
    }
  }

  /** Reads the user's next message. */
  async message(history: readonly string[]): Promise<string> {
    this.endReply();
    this.#output.write("\n");
    return (await this.#input.read("› ", history)).trim();
  }
}
