/**
 * The small part of the Model Context Protocol that ModelT needs: one tool call over streamable HTTP.
 *
 * This revision has no sessions, so there is no connection to start first. The server's list of tools is never
 * requested, because nothing it says about its tools may reach the model. What the server says about an error
 * can quote mail or secrets, so the errors here carry it separately, and it is only used to recognize a reason.
 */

import { asObject, type Json, parseJson } from "./sign-in.ts";

const PROTOCOL = "2026-07-28";
const MAX_ANSWER = 10_000_000; // bytes; the text of a message comes up to twice, next to its HTML

/** The server refused, or asked for something. Only the plain codes are safe to show. */
export class ToolRefused extends Error {
  readonly status: number | undefined;
  /** The most telling one first, such as SERVICE_DISABLED. */
  readonly codes: string[];
  /** In the server's words. Never show this. */
  readonly explanation: string;
  readonly service: string;
  readonly project: string;

  constructor(status: number | undefined, error: Json, explanation = "") {
    super("The MCP server refused the call");
    // Google's own errors, and JSON-RPC errors that may hold one of those as `data`.
    const parts = [error, asObject(error.data), asObject(asObject(error.data).error)];
    const infos = parts.flatMap((part) => list(part.details)).filter((info) => text(info.reason));
    const metadata = infos.map((info) => asObject(info.metadata));
    const reasons = [...infos, ...parts.flatMap((part) => list(part.errors))].map((each) =>
      text(each.reason),
    );
    const names = [...reasons, ...parts.map((part) => text(part.status))];
    const numbers = parts.map((part) => part.code).filter((code) => typeof code === "number");
    this.status = status ?? numbers.find((code) => code >= 100 && code < 600); // Google uses HTTP's numbers
    this.codes = [...names, ...numbers.filter((code) => code < 0).map(String)].filter(isPlainCode);
    this.explanation = [...parts.map((part) => text(part.message)), explanation].join("\n").slice(0, 5_000);
    this.service = metadata.map((each) => text(each.service)).find(Boolean) ?? "";
    const consumer = metadata.map((each) => text(each.consumer)).find(Boolean) ?? this.explanation;
    this.project = consumer.match(/\bprojects?[/ ](\d{1,20})\b/)?.[1] ?? "";
  }
}

/** The server wants an answer from the user before it does anything. */
export class FormRequired extends ToolRefused {
  /** In the server's words, and not checked yet. */
  readonly result: Json;

  constructor(result: Json) {
    super(undefined, { status: "input_required" });
    this.result = result;
  }
}

/** The answer does not follow the protocol, or is too large. The message is safe to show. */
export class BadAnswer extends Error {}

export interface ToolCall {
  url: string;
  token: string;
  tool: string;
  args: Json;
  signal: AbortSignal;
  /** Tells the server that the user can answer its forms. Without it, the server has to refuse such calls. */
  forms?: boolean;
  /** The user's answer to a form. The tool and its arguments have to be the same as before. */
  answer?: { requestState: string; inputResponses: Json };
}

let lastId = 0;

/** Calls one tool and returns its structured result. */
export async function callTool(call: ToolCall): Promise<Json> {
  const { url, token, tool, args, signal, forms = false, answer: given = {} } = call;
  const id = ++lastId;
  const method = "tools/call";
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL,
    "io.modelcontextprotocol/clientInfo": { name: "ModelT", version: "0.1.0" },
    "io.modelcontextprotocol/clientCapabilities": forms ? { elicitation: { form: {} } } : {},
  };
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL,
      "Mcp-Method": method,
      "Mcp-Name": tool,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { name: tool, arguments: args, ...given, _meta },
    }),
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    const body = await answerTo(id, response).catch((error): Json => {
      if (error instanceof BadAnswer) return {}; // the status says enough
      throw error;
    });
    throw new ToolRefused(response.status, asObject(body.error));
  }
  const answer = await answerTo(id, response);
  if (answer.error != null) throw new ToolRefused(undefined, asObject(answer.error));
  return resultOf(asObject(answer.result));
}

function resultOf(result: Json): Json {
  const { resultType = "complete", structuredContent, isError } = result;
  if (resultType === "input_required") throw new FormRequired(result);
  if (resultType !== "complete") throw new BadAnswer("it has a type that ModelT does not know");
  const texts = list(result.content).map((part) => (part.type === "text" ? text(part.text) : ""));
  if (isError) {
    throw new ToolRefused(undefined, asObject(asObject(result._meta)["google.com/error"]), texts.join("\n"));
  }
  // Older servers only send the same JSON as text.
  const data = isObject(structuredContent) ? structuredContent : parseJson(texts.find(Boolean) ?? "");
  if (!data) throw new BadAnswer("it has no result");
  return data;
}

/** The JSON-RPC answer to one request, from a JSON body or an event stream. */
async function answerTo(id: number, response: Response): Promise<Json> {
  const type = response.headers.get("content-type") ?? "";
  if (!/^\s*text\/event-stream\b/i.test(type)) {
    let body = "";
    for await (const piece of textOf(response)) body += piece;
    const answer = parseJson(body);
    // An error may come without an id, for example if the server could not read the request.
    if (answer && (answer.id === id || (answer.error != null && answer.id == null))) return answer;
    throw new BadAnswer("it is not an answer to the request");
  }
  for await (const event of eventsOf(response)) {
    const message = parseJson(event) ?? {};
    if (typeof message.method === "string") {
      if (message.id !== undefined) throw new FormRequired({}); // a request to us, as in older revisions
    } else if (message.id === id || (message.error != null && message.id == null)) {
      return message;
    }
  }
  throw new BadAnswer("it ended too early");
}

/** The data of each server-sent event. */
async function* eventsOf(response: Response): AsyncGenerator<string> {
  let data: string[] = [];
  let unfinished = "";
  let afterReturn = false;
  for await (const piece of textOf(response)) {
    // A line can end with \r\n, and that pair can be split over two pieces.
    const [first = "", ...others] = (afterReturn ? piece.replace(/^\n/, "") : piece).split(/\r\n|\n|\r/);
    afterReturn = piece.endsWith("\r");
    unfinished += first;
    for (const next of others) {
      if (unfinished.startsWith("data:")) data.push(unfinished.slice(5).replace(/^ /, ""));
      if (unfinished === "" && data.length > 0) {
        yield data.join("\n");
        data = [];
      }
      unfinished = next;
    }
  }
  if (unfinished.startsWith("data:")) data.push(unfinished.slice(5).replace(/^ /, ""));
  if (data.length > 0) yield data.join("\n");
}

/** Leaving the loop early, also through an error, closes the connection. */
async function* textOf(response: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let size = 0;
  for await (const bytes of response.body ?? []) {
    size += bytes.length;
    if (size > MAX_ANSWER) throw new BadAnswer(`it is larger than ${MAX_ANSWER / 1_000_000} MB`);
    const piece = decoder.decode(bytes, { stream: true });
    if (piece) yield piece;
  }
}

/** Letters and underscores only: a token, an address or a sentence never looks like this. */
function isPlainCode(code: string): boolean {
  return code.length <= 50 && /^(-\d{5}|[A-Za-z]+(_[A-Za-z]+)*)$/.test(code);
}

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The objects in a list, or nothing if it is not a list. */
export function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}
