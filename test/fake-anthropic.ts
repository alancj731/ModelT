/**
 * A local stand-in for the Anthropic API, with scripted replies.
 *
 * Like the real API it signs every thinking block with what came before it, and rejects a request
 * when that has changed. So any test that uses it also tests that ModelT never edits the past.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// biome-ignore lint/suspicious/noExplicitAny: tests look into requests freely
type Any = any;
type Block = Record<string, Any>;

interface StreamReply {
  blocks: Block[];
  stop: string | null; // null: the reply is cut off
  details?: Block;
  usage?: Block;
  iterations?: Block[];
  pings?: number; // sent 20 ms apart before the first block
}
interface ErrorReply {
  status: number;
  message: string;
}
export type FakeReply = StreamReply | ErrorReply | ((request: Any) => FakeReply);

export const thinking = (note = ""): Block => ({ type: "thinking", thinking: note });
export const say = (text: string): Block => ({ type: "text", text });
export const handover = (from: string, to: string): Block => ({
  type: "fallback",
  from: { model: from },
  to: { model: to },
  trigger: { type: "refusal", category: "cyber" },
});
/** `input` may be text, to send broken JSON. */
export const use = (name: string, input: unknown, id = "t1"): Block => ({
  type: "tool_use",
  id,
  name,
  input,
});

export function reply(blocks: Block[], more: Partial<StreamReply> = {}): StreamReply {
  const stop = blocks.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn";
  return { blocks, stop, ...more };
}

export function refuse(blocks: Block[] = []): StreamReply {
  const details = { type: "refusal", category: "cyber", explanation: "Not allowed." };
  return { blocks, stop: "refusal", details };
}

export function error(status: number, message: string): ErrorReply {
  return { status, message };
}

const isThinking = (block: Block) => block.type === "thinking" || block.type === "redacted_thinking";

function sign(request: Any, before: Any[], previous: string): string {
  const visible = before.map((m) => ({ ...m, content: m.content.filter((b: Block) => !isThinking(b)) }));
  const bound = JSON.stringify([request.system, request.tools, visible]);
  return `${createHash("sha256").update(bound).digest("hex").slice(0, 12)}<${previous.slice(0, 12)}`;
}

/** The complaint of the real API, if there is one. */
function findProblem(request: Any): string | undefined {
  const { messages } = request;
  let previous: string | undefined;
  for (const [i, message] of messages.entries()) {
    if (message.content.length === 0) return `messages.${i}: content must not be empty`;
    if (i > 0 && messages[i - 1].role === message.role) return `messages.${i}: the roles must take turns`;
    const calls = i > 0 ? messages[i - 1].content.filter((b: Block) => b.type === "tool_use") : [];
    const results = message.content.filter((b: Block) => b.type === "tool_result");
    const ids = (blocks: Block[], key: string) => JSON.stringify(blocks.map((b) => b[key]));
    if (ids(calls, "id") !== ids(results, "tool_use_id")) return `messages.${i}: calls and results differ`;
    for (const [j, block] of message.content.entries()) {
      if (block.type === "text" && !block.text.trim()) return `messages.${i}.content.${j}: empty text`;
      if (!isThinking(block)) continue;
      const before = [...messages.slice(0, i), { role: message.role, content: message.content.slice(0, j) }];
      const [actual] = sign(request, before, "").split("<");
      const [expected, follows] = block.signature.split("<");
      const gap = previous !== undefined && follows !== previous;
      if (actual !== expected || gap) {
        return (
          `messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block. ` +
          "The block is bound to a different conversation. Remove the block."
        );
      }
      previous = expected;
    }
  }
  return messages.at(-1).role === "assistant" ? "the last message must be from the user" : undefined;
}

export class FakeAnthropic {
  replies: FakeReply[] = [];
  readonly requests: Any[] = [];
  readonly headers: IncomingHttpHeaders[] = [];
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(): Promise<FakeAnthropic> {
    const server = createServer();
    const fake = new FakeAnthropic(server);
    server.on("request", async (request, response) => {
      fake.headers.push(request.headers);
      if (request.method === "GET") {
        sendJson(response, 200, { data: [{ type: "model", id: "claude-fake" }], has_more: false });
        return;
      }
      let text = "";
      for await (const chunk of request) text += chunk;
      const body = JSON.parse(text);
      fake.requests.push(body);
      const drops = body.thinking?.block_binding?.prefix_mismatch_behavior === "drop_block";
      const problem = drops ? undefined : findProblem(body);
      let next = problem ? error(400, problem) : fake.replies.shift();
      while (typeof next === "function") next = next(body);
      next ??= error(400, "the test script has no more replies");
      if ("status" in next) {
        const type = "invalid_request_error";
        sendJson(response, next.status, { type: "error", error: { type, message: next.message } });
      } else {
        await sendStream(response, body, next);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function sendStream(response: ServerResponse, request: Any, reply: StreamReply): Promise<void> {
  const send = (type: string, data: Block = {}) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const message = { id: "m", type: "message", role: "assistant", model: request.model, content: [] };
  send("message_start", { message: { ...message, usage: { ...usage, output_tokens: 1, ...reply.usage } } });
  for (let i = 0; i < (reply.pings ?? 0); i++) {
    send("ping");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const content: Block[] = [];
  const all = request.messages.flatMap((m: Any) => m.content).filter(isThinking);
  let previous: string = all.at(-1)?.signature ?? "";
  for (const [index, block] of reply.blocks.entries()) {
    const delta = (value: Block) => send("content_block_delta", { index, delta: value });
    if (block.type === "thinking") {
      const signature = sign(request, [...request.messages, { role: "assistant", content }], previous);
      send("content_block_start", { index, content_block: { ...block, thinking: "", signature: "" } });
      if (block.thinking) delta({ type: "thinking_delta", thinking: block.thinking });
      delta({ type: "signature_delta", signature });
      content.push({ ...block, signature });
      previous = signature;
    } else if (block.type === "text") {
      send("content_block_start", { index, content_block: { type: "text", text: "" } });
      const half = Math.ceil(block.text.length / 2);
      delta({ type: "text_delta", text: block.text.slice(0, half) });
      delta({ type: "text_delta", text: block.text.slice(half) });
      content.push(block);
    } else if (block.type === "tool_use") {
      const raw = typeof block.input === "string" ? block.input : JSON.stringify(block.input);
      send("content_block_start", { index, content_block: { ...block, input: {} } });
      delta({ type: "input_json_delta", partial_json: raw.slice(0, 5) });
      delta({ type: "input_json_delta", partial_json: raw.slice(5) });
      content.push(block);
    } else {
      send("content_block_start", { index, content_block: block });
      // After a handover only the text of the first model counts, and its thinking is ignored.
      content.splice(
        0,
        content.length,
        ...content.filter((b) => ["text", "fallback"].includes(b.type)),
        block,
      );
      previous = all.at(-1)?.signature ?? "";
    }
    send("content_block_stop", { index });
  }
  if (reply.stop !== null) {
    const { iterations } = reply;
    const final = { input_tokens: null, output_tokens: 5, ...(iterations ? { iterations } : {}) };
    const delta = { stop_reason: reply.stop, stop_sequence: null, stop_details: reply.details ?? null };
    send("message_delta", { delta, usage: final });
    send("message_stop");
  }
  response.end();
}
