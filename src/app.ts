/** The chat: reads what the user types and acts on it. */

import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { connect } from "./api/index.ts";
import { ApiError, type ModelClient } from "./api/types.ts";
import { summarize } from "./compaction.ts";
import { type Config, ConfigError, dataFolder, type Model } from "./config.ts";
import { History } from "./history.ts";
import { EndOfInput } from "./input.ts";
import { Agent, NOTE } from "./loop.ts";
import { describeMemory, MemoryStore } from "./memory.ts";
import { ModelList } from "./models.ts";
import { Permissions } from "./permissions.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { findSession, Session, SUMMARY_HEADER } from "./session.ts";
import type { Terminal } from "./terminal.ts";
import { clip, Interrupted, messageOf, today } from "./text.ts";
import { gmailKey } from "./tools/gmail/index.ts";
import { maySend } from "./tools/gmail/send.ts";
import { GoogleSignIn } from "./tools/gmail/sign-in.ts";
import { offeredTools, Toolbox } from "./tools/index.ts";
import { searchKey } from "./tools/web-search.ts";

const HELP = `\
/model [name]   show models, or switch (also provider:model-id)
/model ? <text> search all models that your providers offer
/memory         list saved memories
/forget <id>    delete a memory
/compact        summarize older messages now
/clear          start a new session
/help           this text
/exit           quit (or Ctrl-D)
!command        run a shell command yourself; the model sees the output
Ctrl-C          stop the current reply or command`;

export interface AppOptions {
  config: Config;
  ui: Terminal;
  model?: string;
  resume?: string; // the start of a session's file name, or "" for the newest
}

export class App {
  readonly #config: Config;
  readonly #ui: Terminal;
  readonly #cwd = realpathSync(process.cwd());
  readonly #data = dataFolder();
  readonly #sessions = join(this.#data, "sessions");
  readonly #signIn = new GoogleSignIn(this.#data);
  readonly #memory: MemoryStore;
  readonly #tools: Toolbox;
  readonly #agent: Agent;
  readonly #models: ModelList;
  #resumed = false;

  constructor({ config, ui, model, resume }: AppOptions) {
    this.#config = config;
    this.#ui = ui;
    this.#models = new ModelList(config, ui);
    this.#memory = new MemoryStore(join(this.#data, "memory.db"), this.#cwd);
    const permissions = new Permissions(this.#cwd, (request) => ui.ask(request));
    this.#tools = new Toolbox(this.#cwd, permissions, this.#memory, {
      secretEnv: config.secretNames(),
      signIn: this.#signIn,
    });
    const session =
      resume === undefined ? this.#newSession(config.resolve(model)) : this.#findSession(resume, model);
    const client = this.#connect(config.resolve(session.model));
    this.#agent = new Agent(client, this.#tools, session, ui);
    this.#limitOutput(client.model);
  }

  #connect(model: Model): ModelClient {
    return connect(model, { notify: (text) => this.#ui.notice(text) });
  }

  /** One tool result should not fill a small model's context. */
  #limitOutput(model: Model): void {
    this.#tools.maxOutput = Math.min(30_000, Math.max(model.contextWindow, 2_000));
  }

  #newSession(model: Model): Session {
    this.#tools.seen.clear();
    return new Session(this.#sessions, {
      cwd: this.#cwd,
      apiFormat: model.provider.apiFormat,
      model: model.name,
      date: today(),
      system: buildSystemPrompt(this.#cwd, this.#memory.recent().map(describeMemory)),
      tools: offeredTools(
        searchKey() !== "",
        gmailKey() !== "" || this.#signIn.isSaved(),
        maySend(this.#signIn),
      ),
    });
  }

  #findSession(wanted: string, modelName?: string): Session {
    const path = findSession(this.#sessions, this.#cwd, wanted);
    if (!path) throw new ConfigError("No saved session found for this folder.");
    const session = Session.load(path);
    const { apiFormat } = session.start;
    let model: Model;
    try {
      model = this.#config.resolve(modelName ?? session.model);
    } catch (error) {
      if (modelName !== undefined || !(error instanceof ConfigError)) throw error;
      throw new ConfigError(`${error.message}\nThis session used it last. Pick another one with --model.`);
    }
    if (model.provider.apiFormat !== apiFormat) {
      throw new ConfigError(
        `This session uses the ${apiFormat} API format, but ${model.name} uses ` +
          `${model.provider.apiFormat}. Resume it with another model, or start a new session.`,
      );
    }
    session.model = model.name;
    this.#resumed = true;
    return session;
  }

  async run(): Promise<void> {
    const { model } = this.#agent.client;
    this.#ui.say(`ModelT · ${model.id} via ${model.provider.name} · ${this.#cwd}`, "bold");
    this.#ui.say("/help for commands, Ctrl-D to quit", "dim");
    if (this.#resumed) {
      this.#ui.notice(`Resumed a session with ${this.#agent.session.messages.length} messages.`);
    }
    const history = new History(join(this.#data, "history"));
    while (true) {
      let text: string;
      try {
        text = await this.#ui.message(history.entries);
      } catch (error) {
        if (error instanceof Interrupted) continue;
        if (error instanceof EndOfInput) return;
        throw error;
      }
      history.add(text);
      if (text === "/exit" || text === "/quit") return;
      await this.#stoppable((signal) => this.handle(text, signal));
    }
  }

  /** Runs something that Ctrl-C can stop. */
  async #stoppable(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    const stop = () => {
      this.#ui.interrupted();
      controller.abort();
    };
    process.on("SIGINT", stop);
    try {
      await work(controller.signal);
    } catch (error) {
      if (error instanceof Interrupted) this.#ui.notice("Stopped.");
      else if (error instanceof ApiError || error instanceof ConfigError) this.#ui.error(error.message);
      else throw error;
    } finally {
      process.off("SIGINT", stop);
    }
  }

  async handle(text: string, signal: AbortSignal): Promise<void> {
    if (!text) return;
    if (text.startsWith("!")) {
      await this.#shell(text.slice(1).trim(), signal);
    } else if (/^\/[a-z]+(\s|$)/.test(text)) {
      // A message that starts with a path is not a command.
      const [, name = "", arg = ""] = text.match(/^\/([a-z]+)\s*(.*)$/s) ?? [];
      await this.#command(name, arg.trim(), signal);
    } else {
      this.#mentionDate();
      await this.#agent.run(text, signal);
    }
  }

  /** The system prompt holds the date on which the session started, and it never changes. */
  #mentionDate(): void {
    const date = today();
    if (this.#resumed && date !== this.#agent.session.start.date) {
      this.#note(`This session was resumed. The date is now ${date}.`);
    }
    this.#resumed = false;
  }

  #note(text: string): void {
    this.#agent.add(this.#agent.session.format.user(`${NOTE} ${text}`));
  }

  async #shell(command: string, signal: AbortSignal): Promise<void> {
    if (!command) return;
    const output = clip(await this.#tools.runShell(command, 600, signal), this.#tools.maxOutput);
    this.#ui.say(output);
    const text = `I ran \`${command}\` myself. Output:\n${output}`;
    this.#agent.add(this.#agent.session.format.user(text));
  }

  async #command(name: string, arg: string, signal: AbortSignal): Promise<void> {
    const ui = this.#ui;
    switch (name) {
      case "help":
        ui.say(HELP);
        break;
      case "model":
        // No model name starts with a question mark.
        if (arg.startsWith("?")) await this.#models.search(arg.slice(1), this.#agent.client.model, signal);
        else if (arg) await this.#switchModel(arg, signal);
        else await this.#models.show(this.#agent.client.model, signal);
        break;
      case "memory":
        ui.say(this.#memory.recent(200).map(describeMemory).join("\n") || "Nothing saved yet.");
        break;
      case "forget":
        this.#forget(arg);
        break;
      case "compact":
        ui.say((await this.#agent.compact(signal)) ? "Done." : "Nothing to summarize yet.");
        break;
      case "clear":
        this.#startOver(this.#agent.client.model);
        ui.say("New session.");
        break;
      default:
        ui.say(`Unknown command /${name}. /help lists them.`);
    }
  }

  #startOver(model: Model): void {
    this.#agent.session = this.#newSession(model);
    this.#resumed = false;
  }

  /** Finds the model, or says which ones have a similar name. */
  #findModel(name: string): Model {
    try {
      return this.#config.resolve(name);
    } catch (error) {
      const similar = error instanceof ConfigError ? this.#models.similar(name) : [];
      if (similar.length === 0) throw error;
      throw new ConfigError(`${messageOf(error)}\nSimilar: ${similar.join(", ")}`);
    }
  }

  async #switchModel(name: string, signal: AbortSignal): Promise<void> {
    const model = this.#findModel(name);
    const old = this.#agent.client;
    const { session } = this.#agent;
    const client = this.#connect(model); // before changing anything, since it fails if there is no key
    if (model.provider.apiFormat === session.start.apiFormat) {
      session.model = model.name;
    } else {
      // A session stays in one API format (docs/adr/0001-one-api-format-per-session.md).
      const summary = session.messages.length > 0 ? await this.#carryOver(old, session, signal) : "";
      this.#startOver(model);
      if (summary) this.#agent.add(this.#agent.session.format.user(SUMMARY_HEADER + summary));
    }
    this.#agent.client = client;
    this.#limitOutput(model);
    this.#ui.say(`Now using ${model.id}.`);
  }

  /** Asks whether to take a summary along, and has the old model write it. */
  async #carryOver(client: ModelClient, session: Session, signal: AbortSignal): Promise<string> {
    this.#ui.notice("This model uses another API format, so it needs a new session.");
    const id = basename(session.path, ".jsonl");
    this.#ui.say(`You can go back to this one later with: modelt --resume ${id}`, "dim");
    if (!(await this.#ui.confirm(`Take a summary along, written by ${client.model.id}?`))) return "";
    this.#ui.waiting("summarizing");
    try {
      return await summarize(client, session.messages, signal);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      this.#ui.notice(`Could not summarize, so the new session starts empty: ${error.message}`);
      return "";
    } finally {
      this.#ui.endReply();
    }
  }

  #forget(arg: string): void {
    const id = /^\d+$/.test(arg) ? Number(arg) : undefined;
    if (id === undefined || !this.#memory.forget(id)) {
      this.#ui.say("No memory with that id. /memory lists them.");
      return;
    }
    const { session, client } = this.#agent;
    if (session.messages.length === 0) {
      this.#startOver(client.model); // nothing has been sent, so the memory can simply be left out
      this.#ui.say("Deleted.");
      return;
    }
    this.#note(`The user deleted memory [${id}]. Do not use or mention it any more.`);
    this.#ui.say("Deleted. The model was told to ignore it, but its text stays in this session.");
  }
}
