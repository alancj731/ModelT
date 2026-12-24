/** A local stand-in for an OpenAI-compatible model server, with scripted replies. */

import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Json = Record<string, unknown>;
type Delta = Json;

interface StreamReply {
  deltas: Delta[];
  finish: string | null;
  usage?: [prompt: number, completion: number];
  errorAtEnd?: string;
}
interface ErrorReply {
  status: number;
  message: string;
}
// biome-ignore lint/suspicious/noExplicitAny: tests look into requests freely
export type Request = any;
export type FakeReply = StreamReply | ErrorReply | ((request: Request) => FakeReply);

interface TextOptions {
  finish?: string | null;
  usage?: [number, number];
  reasoning?: string;
}

export function text(pieces: string | string[], options: TextOptions = {}): StreamReply {
  const deltas: Delta[] = [pieces].flat().map((content) => ({ content }));
  if (options.reasoning) deltas.unshift({ reasoning_content: options.reasoning });
  return { deltas, finish: options.finish === undefined ? "stop" : options.finish, usage: options.usage };
}

/** One tool call, split into fragments the way real servers do. */
export function call(name: string, args: unknown, id: string | null = "c1", index = 0): Delta[] {
  const raw = typeof args === "string" ? args : JSON.stringify(args);
  const size = Math.floor(raw.length / 3) + 1;
  const pieces = Array.from({ length: Math.ceil(raw.length / size) }, (_, i) =>
    raw.slice(i * size, (i + 1) * size),
  );
  const first = { index, id, type: "function", function: { name, arguments: "" } };
  const rest = pieces.map((piece) => ({ index, function: { arguments: piece } }));
  return [first, ...rest].map((fragment) => ({ tool_calls: [fragment] }));
}

export function tools(calls: Delta[][], options: Omit<TextOptions, "reasoning"> = {}): StreamReply {
  const finish = options.finish === undefined ? "tool_calls" : options.finish;
  return { deltas: calls.flat(), finish, usage: options.usage };
}

export function error(status: number, message: string): ErrorReply {
  return { status, message };
}

export class FakeOpenAI {
  replies: FakeReply[] = [];
  readonly requests: Request[] = [];
  /** The ids that it lists, an error, or how it hangs: before it answers, or in the middle of the list. */
  models: unknown[] | ErrorReply | "silent" | "half" = ["fake-model"];
  /** The headers of each request for the list. */
  readonly listings: IncomingHttpHeaders[] = [];
  onListing: () => void = () => {};
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(): Promise<FakeOpenAI> {
    const server = createServer();
    const fake = new FakeOpenAI(server);
    server.on("request", async (request, response) => {
      if (request.method === "GET") {
        fake.listings.push(request.headers);
        const { models } = fake;
        if (models === "half")
          response.writeHead(200, { "Content-Type": "application/json" }).write('{"data":[');
        else if (Array.isArray(models)) {
          sendJson(response, 200, { object: "list", data: models.map((id) => ({ id, object: "model" })) });
        } else if (models !== "silent") {
          sendJson(response, models.status, { error: { message: models.message } });
        }
        fake.onListing();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      fake.requests.push(body);
      let reply = fake.replies.shift() ?? error(400, "the test script has no more replies");
      while (typeof reply === "function") reply = reply(body);
      if ("status" in reply) sendJson(response, reply.status, { error: { message: reply.message } });
      else sendStream(response, reply);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1`;
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function sendStream(response: ServerResponse, reply: StreamReply): void {
  const chunk = (choices: unknown[], extra: Json = {}) => {
    const body = { id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices, ...extra };
    response.write(`data: ${JSON.stringify(body)}\n\n`);
  };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const delta of reply.deltas) chunk([{ index: 0, delta, finish_reason: null }]);
  if (reply.errorAtEnd)
    response.write(`data: ${JSON.stringify({ error: { message: reply.errorAtEnd } })}\n\n`);
  if (reply.finish !== null) {
    chunk([{ index: 0, delta: {}, finish_reason: reply.finish }]);
    if (reply.usage) {
      const [prompt_tokens, completion_tokens] = reply.usage;
      const total_tokens = prompt_tokens + completion_tokens;
      chunk([], { usage: { prompt_tokens, completion_tokens, total_tokens } });
    }
    response.write("data: [DONE]\n\n");
  }
  response.end(); // without a finish reason and [DONE], the reply was cut off
}
