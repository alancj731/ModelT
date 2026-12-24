/**
 * The Anthropic API format. Messages are stored as Claude's content blocks.
 *
 * Newer Claude models check that nothing before their thinking has changed, so what was sent once
 * must be sent the same way ever after (see docs/adr/0002-session-start-never-changes.md).
 */

import Anthropic from "@anthropic-ai/sdk";
import { ANTHROPIC_URL, apiKey, type Model, type Provider } from "../config.ts";
import { clip, messageOf } from "../text.ts";
import {
  Connection,
  type ConnectionOptions,
  explainNetworkError,
  looksLikeOverflow,
  type Notify,
  type Problem,
} from "./connection.ts";
import {
  Declined,
  estimateTokens,
  IncompleteReply,
  type Message,
  type MessageFormat,
  type ModelClient,
  type OnEvent,
  parseArguments,
  type Reply,
  type ReplyOptions,
  type ReplyRequest,
  type ToolCall,
} from "./types.ts";

type StreamEvent = Anthropic.Beta.BetaRawMessageStreamEvent;
type Block = Anthropic.Beta.BetaContentBlock;
type Usage = Partial<Anthropic.Beta.BetaUsage>;
type StopDetails = Anthropic.Beta.BetaRefusalStopDetails;

/** What we store and send. Replies hold more kinds of blocks than we ever write ourselves. */
type StoredBlock =
  Block | { type: "text"; text: string } | { type: "tool_result"; tool_use_id: string; content: string };

interface StoredMessage extends Message {
  role: "user" | "assistant";
  content: StoredBlock[];
}

const MAX_TOKENS = 64_000; // for one reply, thinking included
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const UPDATES_BETA = "thinking-display-updates-2026-08-18";
const BINDING_BETA = "thinking-binding-controls-2026-08-01";

const stored = (message: Message) => message as StoredMessage;
const isThinking = (block: StoredBlock) => block.type === "thinking" || block.type === "redacted_thinking";
const textMessage = (role: "user" | "assistant", text: string): StoredMessage => ({
  role,
  content: [{ type: "text", text }],
});

export const anthropicFormat: MessageFormat = {
  user: (text) => textMessage("user", text),
  assistant: (text) => textMessage("assistant", text),
  toolResult: (callId, content) => ({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: callId, content }],
  }),
  callIds: (message) => stored(message).content.flatMap((b) => (b.type === "tool_use" ? b.id : [])),
  answers(message) {
    const [first] = stored(message).content;
    return first?.type === "tool_result" ? first.tool_use_id : undefined;
  },
  textOf: (message) =>
    stored(message)
      .content.flatMap((b) => (b.type === "text" ? b.text : []))
      .join(""),
  render(message) {
    const lines = stored(message).content.flatMap((block) => {
      if (block.type === "text") return `${message.role.toUpperCase()}: ${clip(block.text, 4_000)}`;
      if (block.type === "tool_result") return `TOOL: ${clip(String(block.content), 4_000)}`;
      if (block.type === "tool_use") {
        return `TOOL CALL ${block.name}: ${clip(JSON.stringify(block.input), 2_000)}`;
      }
      return [];
    });
    return lines.join("\n");
  },
  // The thinking followed messages that are gone now, so Claude would reject it. All of it has to
  // go, since a gap between thinking blocks is rejected too.
  keepAfterCompaction: (messages) =>
    messages.map((message) => {
      const { content } = stored(message);
      return content.some(isThinking)
        ? { ...message, content: content.filter((b) => !isThinking(b)) }
        : message;
    }),
};

/** Joins messages of the same role, since all results of one step belong in one message. */
export function toWire(messages: Message[]): StoredMessage[] {
  const wire: StoredMessage[] = [];
  for (const { role, content } of messages.map(stored)) {
    const last = wire.at(-1);
    if (role === "user" && last?.role === "user") last.content.push(...content);
    else if (content.length > 0) wire.push({ role, content: [...content] });
    else wire.push(textMessage(role, "(no reply)")); // empty messages are not accepted
  }
  return wire;
}

/** Puts a reply together from the events of a stream. */
class ReplyBuilder {
  readonly #blocks: Block[] = [];
  readonly #json = new Map<Block, string>(); // tool input as the model wrote it
  readonly #onEvent: OnEvent;
  readonly #onHandover: (block: Anthropic.Beta.BetaFallbackBlock) => void;
  readonly #thinkingIsNotes: () => boolean;
  #needsBreak = false;
  #shown = "";
  usage: Usage = {};
  stopReason: string | undefined;
  stopDetails: StopDetails | null = null;

  constructor(
    onEvent: OnEvent,
    thinkingIsNotes: () => boolean, // asked late, since a retry can change the answer
    onHandover: (block: Anthropic.Beta.BetaFallbackBlock) => void,
  ) {
    this.#onEvent = onEvent;
    this.#thinkingIsNotes = thinkingIsNotes;
    this.#onHandover = onHandover;
  }

  add(event: StreamEvent): void {
    switch (event.type) {
      case "message_start":
        this.#count(event.message.usage);
        break;
      case "content_block_start":
        this.#start({ ...event.content_block });
        break;
      case "content_block_delta": {
        const block = this.#blocks[event.index];
        if (block) this.#extend(block, event.delta);
        break;
      }
      case "message_delta":
        this.stopReason = event.delta.stop_reason ?? this.stopReason;
        this.stopDetails = (event.delta.stop_details as StopDetails | null | undefined) ?? null;
        this.#count(event.usage);
        break;
    }
  }

  /** The numbers are totals, and those that did not change are left out or null. */
  #count(usage: object): void {
    const known = Object.entries(usage).filter(([, value]) => value !== null && value !== undefined);
    this.usage = { ...this.usage, ...Object.fromEntries(known) };
  }

  #start(block: Block): void {
    this.#blocks.push(block);
    this.#needsBreak = true;
    // After a handover the new model carries on in the middle of the old one's text.
    if (block.type === "fallback") this.#shown = "";
    if (block.type === "text") this.#show(block.text);
    else if (isThinking(block)) this.#onEvent("reasoning", "");
    else if (block.type === "tool_use") this.#onEvent("tool", block.name);
    else if (block.type === "fallback") this.#onHandover(block);
  }

  #extend(block: Block, delta: Anthropic.Beta.BetaRawContentBlockDelta): void {
    if (delta.type === "text_delta" && block.type === "text") {
      block.text += delta.text;
      this.#show(delta.text);
    } else if (delta.type === "thinking_delta" && block.type === "thinking") {
      block.thinking += delta.thinking;
      if (this.#thinkingIsNotes()) this.#show(delta.thinking);
      else this.#onEvent("reasoning", delta.thinking);
    } else if (delta.type === "signature_delta" && block.type === "thinking") {
      block.signature = delta.signature;
    } else if (delta.type === "input_json_delta" && block.type === "tool_use") {
      this.#json.set(block, (this.#json.get(block) ?? "") + delta.partial_json);
      this.#onEvent("tool", block.name);
    }
  }

  /** Shows text, with each block on a line of its own. */
  #show(text: string): void {
    if (!text) return;
    const lineBreak = this.#needsBreak && this.#shown !== "" && !this.#shown.endsWith("\n") ? "\n" : "";
    this.#needsBreak = false;
    this.#shown = text; // the latest piece is enough, since only its end matters
    this.#onEvent("text", lineBreak + text);
  }

  finish(): { message: StoredMessage; calls: ToolCall[] } {
    const content: Block[] = [];
    const calls: ToolCall[] = [];
    const handover = this.#blocks.findLastIndex((b) => b.type === "fallback");
    let broken = false;
    for (const [i, block] of this.#blocks.entries()) {
      // Of what a model wrote before it declined, only the text may be sent back.
      if (i < handover && block.type !== "text" && block.type !== "fallback") continue;
      if (block.type === "text" && !block.text.trim()) continue; // not accepted either
      if (block.type === "tool_use") {
        const raw = this.#json.get(block) ?? JSON.stringify(block.input ?? {});
        try {
          block.input = parseArguments(raw);
        } catch {
          // The loop reports this to the model. We cannot send back what Claude really wrote, so
          // thinking that came after it no longer matches and has to be left out.
          block.input = {};
          broken = true;
        }
        calls.push({ id: block.id, name: block.name, arguments: raw });
      } else if (broken && isThinking(block)) {
        continue;
      }
      content.push(block);
    }
    return { message: { role: "assistant", content }, calls };
  }
}

/** Parts of a request that some models or servers do not know, in the order in which to look for them. */
const OPTIONS = ["eager_input_streaming", "fallbacks", "display", "effort", "thinking"] as const;
type Option = (typeof OPTIONS)[number];

const SIGN_IN =
  "ModelT found no way to sign in to Claude. Either run `ant auth login`, which opens your browser " +
  "(installing ant: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart), " +
  "or set ANTHROPIC_API_KEY.";

export const isSignInError = (error: unknown) => error instanceof Anthropic.CredentialsError;

function explainSignIn(error: unknown): string | undefined {
  if (!(error instanceof Anthropic.CredentialsError)) return undefined;
  const missing = error.message.startsWith("Could not resolve authentication");
  return missing ? SIGN_IN : `Signing in to Claude failed: ${messageOf(error)}`;
}

function connectAnthropic(provider: Provider, onData: () => void = () => {}): Anthropic {
  // Without a key the SDK looks for the user's own sign-in, which only Anthropic itself may see.
  const official = new URL(provider.baseUrl).origin === ANTHROPIC_URL;
  const key = apiKey(provider) ?? (official ? undefined : "not-needed");
  return new Anthropic({
    baseURL: provider.baseUrl,
    ...(key === undefined ? {} : { apiKey: key }),
    maxRetries: 0, // the SDK retries without telling anyone; Connection does it visibly
    logLevel: "off",
    // While Claude thinks, the server only sends pings, and the SDK keeps those to itself.
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (!response.body) return response;
      const watched = response.body.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            onData();
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(watched, response);
    },
  });
}

/** The ids of the Claude models that this account can use. */
export async function listClaudeModels(provider: Provider, signal?: AbortSignal): Promise<string[]> {
  const ids: string[] = [];
  try {
    const sdk = connectAnthropic(provider);
    for await (const { id } of sdk.models.list({}, { timeout: 20_000, signal })) ids.push(id);
  } catch (error) {
    throw new Error(explainSignIn(error) ?? messageOf(error), { cause: error });
  }
  return ids;
}

export class AnthropicClient implements ModelClient {
  readonly model: Model;
  readonly format = anthropicFormat;
  readonly #sdk: Anthropic;
  readonly #connection: Connection;
  readonly #notify: Notify;
  readonly #accepted = new Set<Option>(OPTIONS);
  #dropInvalidThinking = false;
  #heard: () => void = () => {};
  #standIn: string | undefined; // the model that answers after a refusal, once the user was told

  constructor(model: Model, options: ConnectionOptions = {}) {
    this.model = model;
    this.#notify = options.notify ?? (() => {});
    this.#sdk = connectAnthropic(model.provider, () => this.#heard());
    this.#connection = new Connection(model, options);
  }

  async reply(request: ReplyRequest, { signal, onEvent = () => {} }: ReplyOptions = {}): Promise<Reply> {
    const messages = toWire(request.messages);
    const builder = new ReplyBuilder(
      onEvent,
      () => this.#accepted.has("display"),
      (block) => {
        const category = block.trigger?.category ? ` (${block.trigger.category})` : "";
        this.#standIn = block.to.model;
        this.#notify(`${block.from.model} declined this request${category}. ${block.to.model} takes over.`);
      },
    );
    const send = (stop: AbortSignal, heard: () => void) => {
      this.#heard = heard;
      return this.#send(request, messages, stop);
    };
    await this.#connection.stream({ send, explain: (e) => this.#explain(e), signal }, (event) =>
      builder.add(event),
    );

    const { usage, stopReason, stopDetails } = builder;
    if (stopReason === undefined) {
      throw new IncompleteReply("The reply was cut off before the model finished.");
    }
    if (stopReason === "refusal") throw new Declined(this.#describeRefusal(stopDetails));
    this.#mentionStandIn(usage);
    const { message, calls } = builder.finish();
    const read =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    return {
      message,
      text: anthropicFormat.textOf(message),
      calls,
      complete:
        calls.length > 0 ? stopReason === "tool_use" : ["end_turn", "stop_sequence"].includes(stopReason),
      finishReason: stopReason,
      tokens:
        read > 0
          ? read + (usage.output_tokens ?? 0)
          : estimateTokens([request.system, messages, request.tools, message]),
      usageReported: read > 0,
    };
  }

  /** After a refusal, later requests may go straight to the other model, without a handover. */
  #mentionStandIn(usage: Usage): void {
    const answered = usage.iterations?.findLast((entry) => entry.type === "fallback_message");
    const name = answered && "model" in answered ? String(answered.model) : undefined;
    if (name && name !== this.#standIn) {
      this.#notify(`${name} is answering, because ${this.model.id} declined an earlier request.`);
    }
    this.#standIn = name;
  }

  #describeRefusal(details: StopDetails | null): string {
    const category = details?.category ? ` (${details.category})` : "";
    const why = details?.explanation ? ` ${details.explanation}` : "";
    return `${this.model.id} declined this request${category}.${why} Rephrase it, or use another model.`;
  }

  #send({ system, tools }: ReplyRequest, messages: StoredMessage[], signal: AbortSignal) {
    const accepts = (option: Option) => this.#accepted.has(option);
    const betas = [FALLBACK_BETA]; // also needed to send back a reply that has a handover in it
    if (accepts("thinking") && accepts("display")) betas.push(UPDATES_BETA);
    if (this.#dropInvalidThinking) betas.push(BINDING_BETA);
    const thinking = {
      type: "adaptive",
      // Returns the notes that Claude writes between tool calls, without its reasoning.
      ...(accepts("display") ? { display: "updates" } : {}),
      ...(this.#dropInvalidThinking ? { block_binding: { prefix_mismatch_behavior: "drop_block" } } : {}),
    };
    const body = {
      model: this.model.id,
      max_tokens: this.model.maxTokens ?? MAX_TOKENS,
      messages,
      stream: true,
      betas,
      // Requests without a system prompt are sent once, so storing them in the cache would only cost more.
      ...(system ? { system, cache_control: { type: "ephemeral" } } : {}),
      ...(tools?.length
        ? {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.parameters,
              ...(accepts("eager_input_streaming") ? { eager_input_streaming: true } : {}),
            })),
          }
        : {}),
      ...(accepts("thinking") ? { thinking } : {}),
      ...(accepts("effort") ? { output_config: { effort: this.model.effort ?? "medium" } } : {}),
      ...(accepts("fallbacks") ? { fallbacks: "default" } : {}),
      ...this.model.extraBody,
    };
    return this.#sdk.beta.messages.create(body as unknown as Anthropic.Beta.MessageCreateParamsStreaming, {
      signal,
    });
  }

  #explain(error: unknown): Problem {
    const signIn = explainSignIn(error);
    if (signIn) return { kind: "sign-in", message: signIn };
    if (error instanceof Anthropic.APIConnectionError) return explainNetworkError(error);
    if (!(error instanceof Anthropic.APIError) || error instanceof Anthropic.APIUserAbortError) {
      return { kind: "unknown" };
    }
    const body = error.error as { error?: { message?: string } } | undefined;
    const message = body?.error?.message ?? error.message;
    if (error instanceof Anthropic.RateLimitError) return { kind: "rate-limit", message };
    if (error instanceof Anthropic.BadRequestError) return this.#explainRejection(message);
    if (error instanceof Anthropic.ContentTooLargeError) return { kind: "overflow", message };
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      return { kind: "access", message };
    }
    if (error instanceof Anthropic.NotFoundError) return { kind: "not-found", message };
    return { kind: "status", status: error.status ?? 0, message };
  }

  #explainRejection(message: string): Problem {
    if (message.includes("The block is bound to a different conversation") && !this.#dropInvalidThinking) {
      // Should not happen, but without this the session could never be used again.
      this.#dropInvalidThinking = true;
      this.#notify(
        "Claude could not match some of its earlier thinking to this session, so it goes on without it.",
      );
      return { kind: "changed-request" };
    }
    // Complaints about messages are not about options, even if they mention thinking.
    const option = message.startsWith("messages.")
      ? undefined
      : OPTIONS.find((o) => this.#accepted.has(o) && message.includes(o));
    if (option) {
      this.#accepted.delete(option);
      if (option === "effort" && this.model.effort) {
        this.#notify(`${this.model.id} does not accept effort = "${this.model.effort}", so it was left out.`);
      }
      return { kind: "changed-request" };
    }
    return { kind: looksLikeOverflow(message) ? "overflow" : "rejected", message };
  }
}
