/** Sending requests: limits, waiting, retrying and explaining failures. The same for every API format. */

import type { Model } from "../config.ts";
import { type Clock, Interrupted, messageOf, realClock } from "../text.ts";
import { ApiError, ContextOverflow, IncompleteReply } from "./types.ts";

/**
 * Longest silence to accept. NVIDIA's gateway is reported to give up after 300 s, and so does Node's
 * fetch, with a less helpful message. This is just below both.
 */
const SILENCE_LIMIT = 290_000;
const RATE_LIMIT_WAITS = [15_000, 30_000, 60_000];
const SERVER_ERROR_WAITS = [2_000, 5_000];

export type Notify = (text: string) => void;

export interface ConnectionOptions {
  notify?: Notify;
  silenceLimit?: number; // milliseconds
  clock?: Clock;
}

/** What an SDK error means, worked out by each API format. */
export type Problem =
  | { kind: "rate-limit" | "quota" | "overflow" | "rejected" | "access" | "not-found"; message: string }
  | { kind: "status"; status: number; message: string }
  | { kind: "unreachable"; message: string; connectTimeout: boolean }
  | { kind: "sign-in"; message: string } // there are no credentials to send
  | { kind: "changed-request" } // the format dropped an unsupported option; send again at once
  | { kind: "unknown" };

/** Keeps us under a requests-per-minute limit. */
export class Throttle {
  readonly #perMinute: number | undefined;
  readonly #clock: Clock;
  #sent: number[] = [];

  constructor(perMinute: number | undefined, clock: Clock) {
    this.#perMinute = perMinute;
    this.#clock = clock;
  }

  async wait(notify: Notify, signal?: AbortSignal): Promise<void> {
    if (!this.#perMinute) return;
    const now = this.#clock.now();
    this.#sent = this.#sent.filter((time) => now - time < 60_000);
    const oldest = this.#sent[0];
    if (oldest !== undefined && this.#sent.length >= this.#perMinute) {
      const pause = 60_000 - (now - oldest);
      notify(`Waiting ${Math.ceil(pause / 1000)}s to stay under ${this.#perMinute} requests a minute.`);
      await this.#clock.sleep(pause, signal);
      this.#sent.shift();
    }
    this.#sent.push(this.#clock.now());
  }
}

/** Aborts a request when nothing has arrived for too long, or when the user presses Ctrl-C. */
class Watch {
  readonly #controller = new AbortController();
  readonly #limit: number;
  readonly #user: AbortSignal | undefined;
  readonly #interrupt = () => this.#controller.abort();
  #timer: NodeJS.Timeout | undefined;
  silent = false;

  constructor(limit: number, user: AbortSignal | undefined) {
    this.#limit = limit;
    this.#user = user;
    if (user?.aborted) this.#interrupt();
    user?.addEventListener("abort", this.#interrupt);
    this.heard();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  heard(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.silent = true;
      this.#controller.abort();
    }, this.#limit);
  }

  stop(): void {
    clearTimeout(this.#timer);
    this.#user?.removeEventListener("abort", this.#interrupt);
  }
}

export interface Exchange<Stream> {
  /**
   * Sends the request and resolves when the server starts to answer. Every chunk counts as a sign of
   * life; `heard` is for signs that the SDK does not pass on.
   */
  send(signal: AbortSignal, heard: () => void): Promise<Stream>;
  explain(error: unknown): Problem;
  signal: AbortSignal | undefined;
}

export class Connection {
  readonly #model: Model;
  readonly #notify: Notify;
  readonly #silenceLimit: number;
  readonly #clock: Clock;
  readonly #throttle: Throttle;

  constructor(model: Model, options: ConnectionOptions) {
    this.#model = model;
    this.#notify = options.notify ?? (() => {});
    this.#silenceLimit = options.silenceLimit ?? SILENCE_LIMIT;
    this.#clock = options.clock ?? realClock;
    this.#throttle = new Throttle(model.provider.requestsPerMinute, this.#clock);
  }

  /** Opens a stream, retrying where that makes sense, and hands every chunk to `onChunk`. */
  async stream<Chunk>(
    exchange: Exchange<AsyncIterable<Chunk>>,
    onChunk: (chunk: Chunk) => void,
  ): Promise<void> {
    const { stream, watch } = await this.#open(exchange);
    try {
      for await (const chunk of stream) {
        watch.heard();
        onChunk(chunk);
      }
    } catch (error) {
      if (exchange.signal?.aborted) throw new Interrupted();
      if (watch.silent) {
        const seconds = this.#silenceLimit / 1000;
        throw new IncompleteReply(
          `The model stopped sending in the middle of its reply (${seconds}s of silence).`,
        );
      }
      if (error instanceof ApiError) throw error;
      const problem = exchange.explain(error);
      if (problem.kind === "unknown" || problem.kind === "unreachable") {
        throw new IncompleteReply(`The connection broke while the model was replying (${messageOf(error)}).`);
      }
      const message = "message" in problem ? problem.message : messageOf(error);
      throw new ApiError(`The provider reported an error while replying: ${message}`);
    } finally {
      watch.stop();
    }
    // Aborting can also end a stream quietly.
    if (exchange.signal?.aborted) throw new Interrupted();
  }

  async #open<Stream>(exchange: Exchange<Stream>): Promise<{ stream: Stream; watch: Watch }> {
    const { signal } = exchange;
    const { provider, id } = this.#model;
    const rateWaits = [...RATE_LIMIT_WAITS];
    const errorWaits = [...SERVER_ERROR_WAITS];
    while (true) {
      await this.#throttle.wait(this.#notify, signal);
      const watch = new Watch(this.#silenceLimit, signal);
      try {
        return { stream: await exchange.send(watch.signal, () => watch.heard()), watch };
      } catch (error) {
        watch.stop();
        if (signal?.aborted) throw new Interrupted();
        if (watch.silent) {
          // Not retried: a server that was silent this long is likely to be silent again.
          throw new ApiError(
            `${provider.name} accepted the request but sent nothing back for ${this.#silenceLimit / 1000}s. ` +
              `${id} is probably overloaded or down. Try later, or use another model.`,
          );
        }
        const pause = this.#nextStep(exchange.explain(error), error, rateWaits, errorWaits);
        if (pause > 0) await this.#clock.sleep(pause, signal);
      }
    }
  }

  /** How long to wait before trying again. Throws if there is no point. */
  #nextStep(problem: Problem, error: unknown, rateWaits: number[], errorWaits: number[]): number {
    const { provider, id } = this.#model;
    switch (problem.kind) {
      case "changed-request":
        return 0;
      case "rate-limit": {
        const pause = rateWaits.shift();
        if (pause === undefined) throw new ApiError(`Rate limit or quota reached: ${problem.message}`);
        this.#notify(`The provider is rate limiting us. Trying again in ${pause / 1000}s.`);
        return pause;
      }
      case "quota":
        throw new ApiError(`Rate limit or quota reached: ${problem.message}`);
      case "overflow":
        throw new ContextOverflow(
          `The conversation is too long for this model: ${problem.message}\n` +
            "If this keeps happening, lower context_window for this model in the config.",
        );
      case "rejected":
        throw new ApiError(`The provider rejected the request: ${problem.message}`);
      case "access": {
        const claude = provider.apiFormat === "anthropic" ? "your Claude sign-in" : "the provider settings";
        const source = provider.apiKeyEnv ?? claude;
        throw new ApiError(`Access was refused. Check ${source}. (${problem.message})`);
      }
      case "sign-in":
        throw new ApiError(problem.message);
      case "not-found":
        throw new ApiError(`Model '${id}' was not found at this provider. (${problem.message})`);
      case "status": {
        const message = `The provider returned an error (${problem.status}): ${problem.message}`;
        return this.#afterServerError(message, problem.status >= 500, errorWaits);
      }
      case "unreachable": {
        const message = `Could not reach ${provider.baseUrl}: ${problem.message}`;
        return this.#afterServerError(message, !problem.connectTimeout, errorWaits);
      }
      case "unknown":
        throw new ApiError(`The request failed: ${messageOf(error)}`);
    }
  }

  #afterServerError(message: string, temporary: boolean, waits: number[]): number {
    const pause = temporary ? waits.shift() : undefined;
    if (pause === undefined) throw new ApiError(message);
    this.#notify(`${message} Trying again in ${pause / 1000}s.`);
    return pause;
  }
}

/** Finds the useful part of a failed fetch, which is often hidden a few causes deep. */
export function explainNetworkError(error: unknown): Problem {
  let deepest = error;
  while (deepest instanceof Error && deepest.cause instanceof Error) deepest = deepest.cause;
  if (deepest instanceof AggregateError && deepest.errors.length > 0) deepest = deepest.errors[0];
  const code = (deepest as { code?: unknown } | undefined)?.code;
  return {
    kind: "unreachable",
    message: messageOf(deepest),
    connectTimeout: code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT",
  };
}

export function looksLikeOverflow(message: string): boolean {
  const text = message.toLowerCase();
  return (
    (text.includes("context") && ["length", "window", "token"].some((w) => text.includes(w))) ||
    text.includes("prompt is too long")
  );
}
