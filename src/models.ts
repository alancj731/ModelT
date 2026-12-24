/** What `/model` shows: the configured models, and what the providers offer right now. */

import { listModels, whyNoList } from "./api/index.ts";
import { apiKey, type Config, ConfigError, type Model, type Provider } from "./config.ts";
import type { Terminal } from "./terminal.ts";
import { Interrupted, oneLine, wrapped } from "./text.ts";

const MOST_SHOWN = 40; // for each provider
const MOST_SUGGESTED = 3;
const PATIENCE = 5_000; // milliseconds
const WIDEST = 200; // columns for one name; real ones are far shorter

/** Kinds of models that only do something else than chat. When the id leaves any doubt, it is not in here. */
const CANNOT_CHAT = new RegExp(
  `(?<![a-z])(?:${[
    "embed(?!ded)|bge(?![a-z])|rerank",
    "whisper|parakeet|transcri(?:be|ption)|(?:tts|asr)(?![a-z])|speech-to-text|text-to-(?:speech|image|video)",
    "dall-e|gpt-image|(?:imagen|flux|sdxl|sora)(?![a-z])|stable-(?:video-)?diffusion",
    "moderation",
  ].join("|")})`,
  "i",
);

export const canChat = (id: string) => !CANNOT_CHAT.test(id);

/** The list of one provider, or why there is none. Neither if the user pressed Ctrl-C. */
interface Offer {
  provider: Provider;
  ids?: readonly string[];
  problem?: string;
}

export class ModelList {
  readonly #config: Config;
  readonly #ui: Terminal;
  readonly #patience: number;
  /** By provider. Kept until ModelT quits. Failures are not in here, so they are tried again. */
  readonly #loaded = new Map<string, readonly string[]>();

  constructor(config: Config, ui: Terminal, patience = PATIENCE) {
    this.#config = config;
    this.#ui = ui;
    this.#patience = patience;
  }

  /** The configured models at once, and then what else each provider offers. */
  async show(current: Model, signal: AbortSignal): Promise<void> {
    const configured = this.#configured(current);
    for (const model of configured) this.#ui.say(configuredLine(model, current));
    let shown = 0;
    await this.#eachOffer(current, signal, (provider, ids) => {
      const others = ids.filter((id) => !includes(configured, provider, id));
      const chat = others.filter(canChat);
      shown += chat.length;
      const notes: string[] = [];
      if (chat.length > MOST_SHOWN) {
        notes.push(`... and ${chat.length - MOST_SHOWN} more. Search all of them with: /model ? <text>`);
      }
      const hidden = others.length - chat.length;
      if (hidden > 0) {
        notes.push(
          `${hidden} left out because they cannot chat, such as embedding models. A search finds them.`,
        );
      }
      this.#section(
        chat.length > 0
          ? `${provider.name} offers ${chat.length} more:`
          : `${provider.name} offers no other chat models.`,
        chat.slice(0, MOST_SHOWN).map((id) => `  ${shownName(provider, id)}`),
        notes,
      );
    });
    if (shown > 0) this.#advise();
  }

  /** Everything whose name has all words of `text` in it. */
  async search(text: string, current: Model, signal: AbortSignal): Promise<void> {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      this.#ui.say("Type what to look for, such as: /model ? glm");
      return;
    }
    const matches = (name: string) => words.every((word) => name.toLowerCase().includes(word));
    const configured = this.#configured(current);
    let found = 0;
    for (const model of configured) {
      if (!matches(`${model.name} ${model.provider.name}:${model.id}`)) continue;
      this.#ui.say(configuredLine(model, current));
      found++;
    }
    let shown = 0;
    await this.#eachOffer(current, signal, (provider, ids) => {
      const others = ids.filter(
        (id) => !includes(configured, provider, id) && matches(`${provider.name}:${id}`),
      );
      if (others.length === 0) return;
      shown += others.length;
      this.#section(
        `${provider.name} offers ${others.length} that match:`,
        others
          .slice(0, MOST_SHOWN)
          .map((id) => `  ${shownName(provider, id)}${canChat(id) ? "" : "  (cannot chat)"}`),
        others.length > MOST_SHOWN
          ? [`... and ${others.length - MOST_SHOWN} more. Add another word to see fewer.`]
          : [],
      );
    });
    if (shown > 0) this.#advise();
    else if (found === 0) this.#ui.say("Nothing matches.");
  }

  /** Names like the one that was typed, from the lists that are already here. */
  similar(typed: string): string[] {
    const wanted = typed.toLowerCase();
    if (wanted.length > WIDEST) return [];
    const allowed = wanted.length < 5 ? 0 : Math.floor(wanted.length / 4);
    const found: { name: string; edits: number }[] = [];
    for (const provider of this.#config.providers.values()) {
      for (const id of this.#loaded.get(provider.name) ?? []) {
        if (!canChat(id) || id.length > WIDEST) continue;
        const edits = editsToFind(wanted, `${provider.name}:${id}`.toLowerCase());
        if (edits > allowed) continue;
        // The configured name also brings the settings of that model.
        const known = [...this.#config.models.values()].find((m) => isAt(m, provider, id));
        found.push({ name: known?.name ?? shownName(provider, id), edits });
      }
    }
    found.sort((a, b) => a.edits - b.edits);
    return [...new Set(found.map((f) => f.name))].slice(0, MOST_SUGGESTED);
  }

  #configured(current: Model): Model[] {
    const models = [...this.#config.models.values()];
    if (!models.some((m) => m.name === current.name)) models.push(current);
    return models;
  }

  /**
   * Asks all providers at the same time, and hands over their lists in a fixed order. After Ctrl-C it still
   * hands over those that have arrived.
   */
  async #eachOffer(
    current: Model,
    signal: AbortSignal,
    onList: (provider: Provider, ids: readonly string[]) => void,
  ): Promise<void> {
    const providers = new Set([current.provider, ...this.#config.providers.values()]);
    const offers = [...providers].map((provider) => this.#ask(provider, signal));
    try {
      for (const offer of offers) {
        this.#ui.waiting("loading the lists of models");
        const { provider, ids, problem } = await offer;
        if (ids) onList(provider, ids);
        else if (problem) this.#ui.notice(`${provider.name}: ${problem}.`);
      }
    } finally {
      this.#ui.endReply();
    }
    if (signal.aborted) throw new Interrupted();
  }

  /** Never rejects, so that one provider cannot spoil the rest. */
  async #ask(provider: Provider, signal: AbortSignal): Promise<Offer> {
    const known = this.#loaded.get(provider.name);
    if (known) return { provider, ids: known };
    try {
      apiKey(provider);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return { provider, problem: `not asked, because ${provider.apiKeyEnv} is not set` };
    }
    try {
      const answer: unknown[] = await within(this.#patience, signal, (stop) => listModels(provider, stop));
      const ids = [...new Set(answer.filter((id) => typeof id === "string" && id !== ""))] as string[];
      if (ids.length === 0) return { provider, problem: "the provider sent an empty list" };
      this.#loaded.set(provider.name, ids);
      return { provider, ids };
    } catch (error) {
      if (error instanceof Interrupted) return { provider };
      if (error instanceof TooSlow) {
        return { provider, problem: `no answer within ${this.#patience / 1000} seconds` };
      }
      return { provider, problem: whyNoList(error, provider) };
    }
  }

  #section(title: string, lines: string[], notes: string[]): void {
    this.#ui.say(`\n${title}`, "bold");
    if (lines.length > 0) this.#ui.say(lines.join("\n"));
    for (const note of notes) this.#ui.say(`  ${note}`, "dim");
  }

  #advise(): void {
    this.#ui.say(
      "\nBeing listed does not mean that a model works well with tools. To test one: modelt check <name>",
      "dim",
    );
  }
}

const isAt = (model: Model, provider: Provider, id: string) =>
  model.provider.name === provider.name && model.id === id;

const includes = (models: Model[], provider: Provider, id: string) =>
  models.some((m) => isAt(m, provider, id));

function configuredLine(model: Model, current: Model): string {
  const mark = model.name === current.name ? "*" : " ";
  return `${mark} ${model.name}  (${model.id} via ${model.provider.name})`;
}

/** What to type after `/model`. The id comes from a server, so whatever cannot be seen becomes a code. */
function shownName(provider: Provider, id: string): string {
  return oneLine(wrapped(`${provider.name}:${id}`, Number.POSITIVE_INFINITY).join(""), WIDEST);
}

class TooSlow extends Error {}

/** Stops waiting after `limit` milliseconds or on Ctrl-C, even if the work does not react to its signal. */
async function within<T>(
  limit: number,
  user: AbortSignal,
  work: (stop: AbortSignal) => Promise<T>,
): Promise<T> {
  if (user.aborted) throw new Interrupted();
  const controller = new AbortController();
  const { promise, reject } = Promise.withResolvers<never>();
  const interrupt = () => reject(new Interrupted());
  user.addEventListener("abort", interrupt);
  const timer = setTimeout(() => reject(new TooSlow()), limit);
  try {
    return await Promise.race([work(controller.signal), promise]);
  } finally {
    clearTimeout(timer);
    user.removeEventListener("abort", interrupt);
    controller.abort();
  }
}

/** How many letters to change, add or drop in `wanted` until it is somewhere in `text`. */
function editsToFind(wanted: string, text: string): number {
  // Each row holds the edits for one more letter of `wanted`, ending at each place in `text`.
  let row = new Array<number>(text.length + 1).fill(0);
  for (const [i, letter] of [...wanted].entries()) {
    const next = [i + 1];
    for (let j = 1; j <= text.length; j++) {
      const change = (row[j - 1] ?? 0) + (text[j - 1] === letter ? 0 : 1);
      next.push(Math.min(change, (row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1));
    }
    row = next;
  }
  return Math.min(...row);
}
