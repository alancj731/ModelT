/** The agent loop: ask the model, run the tools it wants, repeat until it is done. */

import {
  ApiError,
  ContextOverflow,
  Declined,
  type EventKind,
  estimateTokens,
  IncompleteReply,
  type Message,
  type ModelClient,
  parseArguments,
  type Reply,
  type ToolCall,
} from "./api/types.ts";
import { cutPoint, summarize } from "./compaction.ts";
import { Denied } from "./permissions.ts";
import { repair, type Session, SUMMARY_HEADER } from "./session.ts";
import { Interrupted, messageOf } from "./text.ts";
import type { Toolbox } from "./tools/index.ts";

const COMPACT_AT = 0.75; // summarize when this much of the context window is used
const KEEP = 0.25; // and keep about this much of it, the most recent part, word for word

/** Starts every message that ModelT itself adds, so that the model can tell it from the user's words. */
export const NOTE = "[Note from ModelT, not typed by the user]";

const CUT_OFF_ADVICE =
  `${NOTE} Your previous reply was cut off by the server and discarded. If you were writing a long ` +
  "file, write it in parts of at most 150 lines, using append=true after the first part.";

export interface UI {
  waiting(): void;
  event(kind: EventKind, text: string): void;
  endReply(): void;
  toolStarted(name: string, args: Record<string, unknown>): void;
  toolFinished(name: string, result: string): void;
  notice(text: string): void;
  error(text: string): void;
  confirm(question: string): Promise<boolean>;
}

export class Agent {
  client: ModelClient;
  readonly #tools: Toolbox;
  readonly #ui: UI;
  readonly #maxSteps: number;
  #session: Session;
  #tokens = 0;
  #partial = "";

  constructor(client: ModelClient, tools: Toolbox, session: Session, ui: UI, maxSteps = 50) {
    this.client = client;
    this.#tools = tools;
    this.#session = session;
    this.#ui = ui;
    this.#maxSteps = maxSteps;
    this.#recount();
  }

  get session(): Session {
    return this.#session;
  }

  set session(session: Session) {
    this.#session = session;
    this.#recount();
  }

  /** Handle one turn: a user message and every step it leads to. */
  async run(userText: string, signal?: AbortSignal): Promise<void> {
    const question = this.client.format.user(userText);
    this.add(question);
    this.#partial = "";
    try {
      await this.#steps(signal);
    } catch (error) {
      this.#ui.endReply();
      if (error instanceof Interrupted) {
        this.#settle(error.message);
        this.#ui.notice(`Stopped. ${error.note || "Tell me what to do next."}`);
      } else if (error instanceof Declined) {
        this.#takeBack(question);
        this.#ui.error(error.message);
      } else if (error instanceof ApiError) {
        this.#settle("The model could not be reached.");
        this.#ui.error(error.message);
      } else {
        throw error;
      }
    }
  }

  add(message: Message): void {
    this.#session.add(message);
    this.#tokens += estimateTokens(message);
  }

  /** Replace older messages with a summary. Returns false if there was nothing to gain. */
  async compact(signal?: AbortSignal): Promise<boolean> {
    const { messages, format } = this.#session;
    // Our estimates can be far below the real count (Chinese text, for example), so scale by it.
    const scale = Math.min(1, this.#estimate() / this.#tokens);
    const budget = Math.min(this.client.model.contextWindow, this.#tokens) * KEEP;
    const cut = cutPoint(format, messages, Math.floor(budget * scale));
    const first = messages[0];
    const already = cut === 1 && first !== undefined && format.textOf(first).startsWith(SUMMARY_HEADER);
    if (cut === 0 || already) return false;
    this.#ui.notice("Summarizing older messages to free up space...");
    this.#ui.waiting();
    let summary: string;
    try {
      summary = await summarize(this.client, messages.slice(0, cut), signal);
    } finally {
      this.#ui.endReply();
    }
    this.#session.compact(summary, messages.length - cut);
    this.#recount();
    return true;
  }

  #estimate(): number {
    const { start, messages } = this.#session;
    return estimateTokens([start.system, start.tools, messages]);
  }

  #recount(): void {
    this.#tokens = this.#estimate();
  }

  async #steps(signal?: AbortSignal): Promise<void> {
    for (let steps = 0; ; steps++) {
      if (steps > 0 && steps % this.#maxSteps === 0) {
        if (!(await this.#ui.confirm(`${steps} steps so far. Keep going?`))) {
          this.#settle("Paused by the user at the step limit.");
          return;
        }
      }
      if (this.#tokens > this.client.model.contextWindow * COMPACT_AT) {
        try {
          await this.compact(signal);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          this.#ui.notice(`Could not summarize: ${error.message}`); // carry on; there may still be room
        }
      }
      const reply = await this.#askModel(signal);
      this.add(reply.message);
      this.#tokens = reply.tokens;
      this.#partial = "";
      if (reply.calls.length === 0) {
        if (!reply.complete) this.#ui.notice(`The reply ended early (${reply.finishReason}).`);
        else if (!reply.text.trim()) {
          this.#ui.notice("The model sent an empty reply. Try rephrasing, or another model.");
        }
        return;
      }
      for (const call of reply.calls) {
        this.add(this.#session.format.toolResult(call.id, await this.#runTool(call, reply, signal)));
      }
    }
  }

  async #askModel(signal?: AbortSignal): Promise<Reply> {
    let retried = false;
    let compacted = false;
    while (true) {
      this.#partial = "";
      this.#ui.waiting();
      const { start, messages } = this.#session;
      try {
        const reply = await this.client.reply(
          { system: start.system, messages, tools: start.tools },
          { signal, onEvent: (kind, text) => this.#onEvent(kind, text) },
        );
        this.#ui.endReply();
        return reply;
      } catch (error) {
        this.#ui.endReply();
        if (error instanceof IncompleteReply && !retried) {
          retried = true;
          this.#ui.notice(`${error.message} Trying once more.`);
          this.#partial = "";
          this.add(this.#session.format.user(CUT_OFF_ADVICE));
        } else if (error instanceof ContextOverflow && !compacted && (await this.compact(signal))) {
          compacted = true;
        } else {
          throw error;
        }
      }
    }
  }

  #onEvent(kind: EventKind, text: string): void {
    if (kind === "text") this.#partial += text;
    this.#ui.event(kind, text);
  }

  async #runTool({ name, arguments: raw }: ToolCall, reply: Reply, signal?: AbortSignal): Promise<string> {
    // A half-written command must never run.
    if (!reply.complete) {
      this.#ui.notice(`Skipped ${name}: the reply ended early (${reply.finishReason}).`);
      return `Not run: your reply ended early (${reply.finishReason}), so this call may be incomplete. Use smaller steps.`;
    }
    let args: Record<string, unknown>;
    try {
      args = parseArguments(raw);
    } catch (error) {
      this.#ui.notice(`${name}: the model sent arguments that are not valid JSON.`);
      return `Error: the arguments were not valid JSON (${messageOf(error)}). Send the call again.`;
    }
    this.#ui.toolStarted(name, args);
    let result: string;
    try {
      result = await this.#tools.run(name, args, signal);
    } catch (error) {
      if (error instanceof Interrupted) throw error; // it can say what was already done
      if (signal?.aborted) throw new Interrupted();
      // Any tool failure is something the model can react to.
      result = error instanceof Denied ? error.message : `Error: ${messageOf(error)}`;
    }
    this.#ui.toolFinished(name, result);
    return result;
  }

  /** Remove a declined turn, because everything sent after it would be declined as well. */
  #takeBack(question: Message): void {
    this.#partial = ""; // an unfinished, declined reply is not worth keeping
    const { messages } = this.#session;
    const start = messages.indexOf(question);
    if (start === -1) {
      this.#settle("The model declined to go on."); // the question is already part of a summary
      return;
    }
    const steps = messages.length - start > 1;
    this.#session.drop(messages.length - start);
    this.#recount();
    this.#ui.notice(
      "Your last message was taken out of the session, so you can go on." +
        (steps ? " Changes that were already made to files are still there, but the model forgot them." : ""),
    );
  }

  /** Leave the conversation in a state the next request can build on. */
  #settle(note: string): void {
    const { format, messages } = this.#session;
    const lastReply = Math.max(
      messages.findLastIndex((m) => format.answers(m) === undefined),
      0,
    );
    const recent = messages.slice(lastReply);
    for (const missing of repair(format, recent, `Not finished: ${note}`).slice(recent.length)) {
      this.add(missing);
    }
    const text = this.#partial.trim();
    const last = this.#session.messages.at(-1);
    if (text || (last && format.answers(last) !== undefined)) {
      this.add(format.assistant(`${text}\n\n[${note}]`.trim()));
    }
    this.#partial = "";
  }
}
