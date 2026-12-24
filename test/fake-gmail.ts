/** Stands in for Google's Gmail MCP server. It is strict about the protocol, and never contacts the real one. */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

/** The only address that ModelT may use for mail. */
export const REAL_SERVER = "https://gmailmcp.googleapis.com/mcp/v1self";

type Json = Record<string, unknown>;

export interface FakeMessage extends Json {
  id: string;
}

export interface FakeThread {
  id: string;
  messages: FakeMessage[]; // sent in this order; a search returns only the last 5
}

export interface Call {
  tool: string;
  args: Json;
  token: string;
  id: number;
  body: string;
}

/** The HTTP answer. A string is sent as it is. */
export interface Raw {
  status?: number;
  type?: string;
  body: unknown;
}

export const PLAIN = { sender: "a@example.com", subject: "Hi", date: "2026-12-24T10:00:00Z" };

/** One message in a conversation of its own. */
export function alone(id: string, fields: Json = {}): FakeThread {
  const message = { id, ...PLAIN, snippet: "it&#39;s a snip", plaintextBody: "hello", ...fields };
  return { id: `t-${id}`, messages: [message] };
}

/** A result as Google sends it: structured, and the same as text. */
export function result(data: unknown, extra: Json = {}): Json {
  const content = [{ type: "text", text: JSON.stringify(data) }];
  return { resultType: "complete", content, structuredContent: data, ...extra };
}

export function answer(id: number, content: unknown): Raw {
  return { body: { jsonrpc: "2.0", id, result: content } };
}

/** A refusal in the format of Google's own APIs. */
export function googleError(status: number, reason?: string, metadata: Json = {}, message = "sekrit"): Raw {
  const details = reason
    ? [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com", metadata }]
    : [];
  const names: Record<number, string> = { 401: "UNAUTHENTICATED", 429: "RESOURCE_EXHAUSTED" };
  const name = names[status] ?? "PERMISSION_DENIED";
  return { status, body: { error: { code: status, message, status: name, details } } };
}

export class FakeGmail {
  threads: FakeThread[] = [alone("m1")];
  /** Every request with an accepted form, in order. */
  calls: Call[] = [];
  /** Requests that break the rules of the protocol. */
  wrong: string[] = [];
  /** Answers instead of the mailbox, unless it returns undefined. */
  reply: (call: Call) => Raw | undefined = () => undefined;
  mostBusy = 0;
  #busy = 0;

  static async start(t: TestContext): Promise<FakeGmail & { url: string }> {
    const gmail = new FakeGmail();
    const server = createServer((request, response) => gmail.handle(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    return Object.assign(gmail, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  }

  tools(): string[] {
    return this.calls.map(({ tool }) => tool);
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of request) body += chunk;
    const problem = check(request, body);
    if (problem) {
      this.wrong.push(problem);
      response.writeHead(400).end(JSON.stringify({ error: { code: -32020, message: problem } }));
      return;
    }
    const { id, params } = JSON.parse(body);
    const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
    const call: Call = { tool: params.name, args: params.arguments, token, id, body };
    this.calls.push(call);
    this.mostBusy = Math.max(this.mostBusy, ++this.#busy);
    await delay(5);
    this.#busy--;
    const raw = this.reply(call) ?? answer(id, this.#read(call));
    response.writeHead(raw.status ?? 200, { "Content-Type": raw.type ?? "application/json" });
    response.end(typeof raw.body === "string" ? raw.body : JSON.stringify(raw.body));
  }

  #read({ tool, args }: Call): Json {
    if (tool === "search_threads") {
      const threads = this.threads.slice(0, args.pageSize as number).map(({ id, messages }) => ({
        id,
        messages: messages.slice(-5),
        messageCount: messages.length,
      }));
      return result(threads.length > 0 ? { threads } : {});
    }
    if (tool === "get_thread") return result(this.threads.find(({ id }) => id === args.threadId) ?? {});
    const all = this.threads.flatMap(({ messages }) => messages);
    const found = all.find(({ id }) => id === args.messageId);
    return found ? result(found) : result({}, { isError: true });
  }
}

/** What the 2026-07-28 revision and Google's guide require of every request. */
function check({ method, headers }: IncomingMessage, body: string): string | undefined {
  const { jsonrpc, id, method: called, params } = JSON.parse(body || "{}");
  const meta = params?._meta ?? {};
  if (method !== "POST" || jsonrpc !== "2.0" || typeof id !== "number") return "not a JSON-RPC request";
  if (called !== "tools/call") return `${called} is not expected`;
  if (headers["content-type"] !== "application/json") return "content-type";
  if (headers.accept !== "application/json, text/event-stream") return "accept";
  if (headers["mcp-protocol-version"] !== "2026-07-28") return "mcp-protocol-version";
  if (headers["mcp-method"] !== called || headers["mcp-name"] !== params.name) return "mirrored headers";
  if (meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") return "protocolVersion";
  if (JSON.stringify(meta["io.modelcontextprotocol/clientCapabilities"]) !== "{}")
    return "clientCapabilities";
  if ("inputResponses" in params || "requestState" in params) return "answered for the user";
  return undefined;
}

/** Sends requests for the real server to the fake one, and refuses all others. */
export function redirectMail(t: TestContext, url: string): void {
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (to: string, init?: RequestInit) => {
    if (to !== REAL_SERVER && !to.startsWith("http://127.0.0.1:")) throw new Error(`not in a test: ${to}`);
    return real(to === REAL_SERVER ? url : to, init);
  });
}
