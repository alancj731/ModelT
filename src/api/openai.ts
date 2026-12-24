/** The OpenAI-compatible API format. Messages are stored as chat completion messages. */

import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { apiKey, type Model, type Provider } from "../config.ts";
import { clip } from "../text.ts";
import type { ToolDefinition } from "../tools/definitions.ts";
import {
  Connection,
  type ConnectionOptions,
  explainNetworkError,
  looksLikeOverflow,
  type Problem,
} from "./connection.ts";
import {
  estimateTokens,
  IncompleteReply,
  type Message,
  type MessageFormat,
  type ModelClient,
  parseArguments,
  type Reply,
  type ReplyOptions,
  type ReplyRequest,
} from "./types.ts";

type Chunk = OpenAI.Chat.Completions.ChatCompletionChunk;
type Delta = OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta;
type Fragment = OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta.ToolCall;

interface StoredCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** Keys starting with "_" are our own notes and are removed before sending. */
interface StoredMessage extends Message {
  role: "user" | "assistant" | "tool";
  content: string;
  tool_calls?: StoredCall[];
  tool_call_id?: string;
  _model?: string; // which model wrote it
}

const REASONING_FIELDS = ["reasoning_content", "reasoning"] as const;

const stored = (message: Message) => message as StoredMessage;

export const openaiFormat: MessageFormat = {
  user: (text) => ({ role: "user", content: text }),
  assistant: (text) => ({ role: "assistant", content: text }),
  toolResult: (callId, content) => ({ role: "tool", tool_call_id: callId, content }),
  callIds: (message) => (stored(message).tool_calls ?? []).map((call) => call.id),
  answers: (message) => (message.role === "tool" ? stored(message).tool_call_id : undefined),
  textOf: (message) => stored(message).content ?? "",
  render(message) {
    const lines = [`${message.role.toUpperCase()}: ${clip(stored(message).content ?? "", 4_000)}`];
    for (const call of stored(message).tool_calls ?? []) {
      lines.push(`TOOL CALL ${call.function.name}: ${clip(call.function.arguments, 2_000)}`);
    }
    return lines.join("\n");
  },
  keepAfterCompaction: (messages) => messages,
};

/** Turn our stored messages into something strict servers accept. */
export function toWire(messages: Message[], modelId: string, sendReasoning = true): StoredMessage[] {
  const wire: StoredMessage[] = [];
  for (const message of messages.map(stored)) {
    const out = Object.fromEntries(
      Object.entries(message).filter(([key]) => !key.startsWith("_")),
    ) as StoredMessage;
    // Reasoning only means something to the model that produced it.
    if (!sendReasoning || message._model !== modelId) {
      for (const key of REASONING_FIELDS) delete out[key];
    }
    if (out.tool_calls?.length) out.tool_calls = out.tool_calls.map(validCall);
    else if (out.role === "assistant" && !out.content) out.content = "(no reply)";
    // Some chat templates insist that user and assistant take turns.
    const last = wire.at(-1);
    if (out.role === "user" && last?.role === "user") last.content += `\n\n${out.content}`;
    else wire.push(out);
  }
  return wire;
}

/** Servers parse old tool arguments again, so broken JSON must not be sent back. */
function validCall(call: StoredCall): StoredCall {
  let args = "{}";
  try {
    parseArguments(call.function.arguments);
    args = call.function.arguments.trim() || "{}";
  } catch {
    // Keep the empty object.
  }
  return { ...call, function: { ...call.function, arguments: args } };
}

/** Joins the fragments that tool calls arrive in. */
class ToolCallBuilder {
  readonly calls: StoredCall[] = [];
  readonly #byIndex = new Map<number, StoredCall>();

  /** Returns the name of the call that the fragment belongs to. */
  add(fragment: Fragment): string {
    const name = fragment.function?.name ?? "";
    // The types promise an index, but not every server sends one.
    const index = (fragment.index as number | null | undefined) ?? Math.max(this.calls.length - 1, 0);
    let call = this.#byIndex.get(index);
    // Some servers send every call as index 0 and only change the id.
    const isNew = fragment.id && call?.id && fragment.id !== call.id && name;
    if (!call || isNew) {
      call = { id: "", type: "function", function: { name: "", arguments: "" } };
      this.calls.push(call);
      this.#byIndex.set(index, call);
    }
    if (fragment.id) call.id = fragment.id;
    if (name) call.function.name = name;
    call.function.arguments += fragment.function?.arguments ?? "";
    return call.function.name;
  }

  finish(): StoredCall[] {
    for (const call of this.calls) call.id ||= `call_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    return this.calls;
  }
}

export function connectOpenAI(provider: Provider): OpenAI {
  return new OpenAI({
    baseURL: provider.baseUrl,
    apiKey: apiKey(provider) ?? "not-needed", // local servers ignore it, but the SDK wants a value
    maxRetries: 0, // the SDK retries without telling anyone; Connection does it visibly
    logLevel: "off",
  });
}

export class OpenAIClient implements ModelClient {
  readonly model: Model;
  readonly format = openaiFormat;
  readonly #sdk: OpenAI;
  readonly #connection: Connection;
  #askForUsage = true;

  constructor(model: Model, options: ConnectionOptions = {}) {
    this.model = model;
    this.#sdk = connectOpenAI(model.provider);
    this.#connection = new Connection(model, options);
  }

  async reply(request: ReplyRequest, { signal, onEvent = () => {} }: ReplyOptions = {}): Promise<Reply> {
    const wire = toWire(request.messages, this.model.id, this.model.sendReasoning);
    const messages = [...(request.system ? [{ role: "system", content: request.system }] : []), ...wire];
    const tools = request.tools?.map(toolToWire);

    let text = "";
    const reasoning: Partial<Record<(typeof REASONING_FIELDS)[number], string>> = {};
    const calls = new ToolCallBuilder();
    let finishReason: string | undefined;
    let usage: Chunk["usage"];

    const onChunk = (chunk: Chunk) => {
      usage = chunk.usage ?? usage;
      const choice = chunk.choices?.[0];
      if (!choice) return;
      finishReason = choice.finish_reason ?? finishReason;
      const delta = choice.delta as (Delta & Record<string, unknown>) | null | undefined;
      if (!delta) return;
      for (const key of REASONING_FIELDS) {
        const piece = delta[key];
        if (typeof piece === "string" && piece) {
          reasoning[key] = (reasoning[key] ?? "") + piece;
          onEvent("reasoning", piece);
        }
      }
      if (delta.content) {
        text += delta.content;
        onEvent("text", delta.content);
      }
      for (const fragment of delta.tool_calls ?? []) onEvent("tool", calls.add(fragment));
    };
    const send = (stop: AbortSignal) => this.#send(messages, tools, stop);
    await this.#connection.stream({ send, explain: (e) => this.#explain(e), signal }, onChunk);

    if (finishReason === undefined) {
      throw new IncompleteReply("The reply was cut off before the model finished.");
    }
    const finished = calls.finish();
    const message: StoredMessage = { role: "assistant", content: text, _model: this.model.id, ...reasoning };
    if (finished.length > 0) message.tool_calls = finished;
    const usageReported = Boolean(usage?.prompt_tokens);
    return {
      message,
      text,
      calls: finished.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })),
      // Some servers say "stop" even when there are tool calls.
      complete: ["stop", "tool_calls", "function_call"].includes(finishReason),
      finishReason,
      tokens: usageReported
        ? (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0)
        : estimateTokens([messages, tools, message]),
      usageReported,
    };
  }

  #send(messages: unknown[], tools: unknown[] | undefined, signal: AbortSignal) {
    const body = {
      model: this.model.id,
      messages,
      stream: true,
      ...(tools?.length ? { tools } : {}),
      ...(this.model.maxTokens ? { max_tokens: this.model.maxTokens } : {}),
      ...(this.#askForUsage ? { stream_options: { include_usage: true } } : {}),
      ...this.model.extraBody,
    };
    return this.#sdk.chat.completions.create(
      body as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
      { signal },
    );
  }

  #explain(error: unknown): Problem {
    if (error instanceof OpenAI.APIConnectionError) return explainNetworkError(error);
    if (!(error instanceof OpenAI.APIError) || error instanceof OpenAI.APIUserAbortError) {
      return { kind: "unknown" };
    }
    const message = (error.error as { message?: string } | undefined)?.message ?? error.message;
    if (error instanceof OpenAI.RateLimitError) {
      return { kind: error.code === "insufficient_quota" ? "quota" : "rate-limit", message };
    }
    if (error instanceof OpenAI.BadRequestError || error instanceof OpenAI.UnprocessableEntityError) {
      if (this.#askForUsage && error.message.includes("stream_options")) {
        this.#askForUsage = false;
        return { kind: "changed-request" };
      }
      return { kind: looksLikeOverflow(error.message) ? "overflow" : "rejected", message };
    }
    if (error instanceof OpenAI.AuthenticationError || error instanceof OpenAI.PermissionDeniedError) {
      return { kind: "access", message };
    }
    if (error instanceof OpenAI.NotFoundError) return { kind: "not-found", message };
    return { kind: "status", status: error.status ?? 0, message };
  }
}

function toolToWire(tool: ToolDefinition) {
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}
