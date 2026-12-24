/** What the rest of ModelT knows about talking to a model, whatever the API format. */

import type { Model } from "../config.ts";
import type { ToolDefinition } from "../tools/definitions.ts";

/** A stored message, in the session's own API format. Only the files in this folder look inside. */
export type Message = { role: string; [key: string]: unknown };

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // JSON, as the model wrote it
}

/** One finished model reply. */
export interface Reply {
  message: Message; // to be stored exactly like this
  text: string;
  calls: ToolCall[];
  /** False if the model was stopped early, so that a tool call may be only half written. */
  complete: boolean;
  finishReason: string;
  tokens: number; // size of the conversation including this reply
  usageReported: boolean;
}

export type EventKind = "text" | "reasoning" | "tool";
export type OnEvent = (kind: EventKind, text: string) => void;

export interface ReplyRequest {
  system?: string;
  messages: Message[];
  tools?: ToolDefinition[];
}

export interface ReplyOptions {
  signal?: AbortSignal;
  onEvent?: OnEvent;
}

/** Creates and reads messages in one API format. */
export interface MessageFormat {
  user(text: string): Message;
  assistant(text: string): Message;
  toolResult(callId: string, content: string): Message;
  /** The ids of the tool calls in a message, each of which needs a result. */
  callIds(message: Message): string[];
  /** The id of the call that a message answers, if it is a tool result. */
  answers(message: Message): string | undefined;
  /** The text of a message, without tool calls or reasoning. */
  textOf(message: Message): string;
  /** A readable version, for summarizing. */
  render(message: Message): string;
  /** Prepares the recent messages that stay after older ones were replaced by a summary. */
  keepAfterCompaction(messages: Message[]): Message[];
}

export interface ModelClient {
  readonly model: Model;
  readonly format: MessageFormat;
  reply(request: ReplyRequest, options?: ReplyOptions): Promise<Reply>;
}

/** A request failed in a way the user should hear about. */
export class ApiError extends Error {}

/** The reply stopped before the server said it was finished. */
export class IncompleteReply extends ApiError {}

/** The provider's safety system declined the request, and usually would again if it were repeated. */
export class Declined extends ApiError {}

/** The conversation is too long for the model. */
export class ContextOverflow extends ApiError {}

/** Rough size, about four characters per token. Used when the server gives no count. */
export function estimateTokens(value: unknown): number {
  return Math.floor((JSON.stringify(value) ?? "").length / 4);
}

export function parseArguments(raw: string): Record<string, unknown> {
  const args: unknown = raw.trim() ? JSON.parse(raw) : {};
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("expected a JSON object");
  }
  return args as Record<string, unknown>;
}
