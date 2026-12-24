/**
 * Saving and resuming conversations.
 *
 * Each session is a file with one JSON event per line. Events are only ever added, so the full
 * conversation stays on disk even after compaction. The first line holds the system prompt and
 * the tools, which never change (see docs/adr/0002-session-start-never-changes.md).
 */

import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { formatFor } from "./api/index.ts";
import type { Message, MessageFormat } from "./api/types.ts";
import type { ApiFormat } from "./config.ts";
import type { ToolDefinition } from "./tools/definitions.ts";

export const SUMMARY_HEADER =
  "Summary of the conversation so far (older messages were removed to save space):\n\n";

export interface SessionStart {
  cwd: string;
  apiFormat: ApiFormat;
  model: string; // as it is called in the config, or provider:model-id
  date: string; // the date in the system prompt
  system: string;
  tools: ToolDefinition[];
}

type Event =
  | ({ type: "start" } & SessionStart)
  | { type: "message"; message: Message }
  | { type: "model"; model: string }
  | { type: "compact"; summary: string; keep: number }
  | { type: "drop"; count: number };

export class Session {
  readonly path: string;
  readonly start: SessionStart;
  readonly format: MessageFormat;
  messages: Message[] = [];
  #model: string;
  #onDisk = false;

  constructor(folder: string, start: SessionStart, path?: string) {
    this.path = path ?? join(folder, newName());
    this.start = start;
    this.format = formatFor(start.apiFormat);
    this.#model = start.model;
  }

  /** The model used last. */
  get model(): string {
    return this.#model;
  }

  set model(name: string) {
    if (name === this.#model) return;
    this.#model = name;
    if (this.#onDisk) this.#write({ type: "model", model: name });
  }

  add(message: Message): void {
    this.messages.push(message);
    this.#write({ type: "message", message });
  }

  compact(summary: string, keep: number): void {
    this.#write({ type: "compact", summary, keep });
    this.#applyCompact(summary, keep);
  }

  /** Take the latest messages out of what the model sees. */
  drop(count: number): void {
    this.#write({ type: "drop", count });
    this.#applyDrop(count);
  }

  #applyDrop(count: number): void {
    this.messages = this.messages.slice(0, Math.max(this.messages.length - count, 0));
  }

  #applyCompact(summary: string, keep: number): void {
    const kept = this.format.keepAfterCompaction(this.messages.slice(this.messages.length - keep));
    this.messages = [this.format.user(SUMMARY_HEADER + summary), ...kept];
  }

  #write(event: Event): void {
    const events: Event[] = [event];
    if (!this.#onDisk) {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      events.unshift({ type: "start", ...this.start, model: this.#model });
    }
    // Conversations contain your code, so only you can read them.
    appendFileSync(this.path, events.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
    this.#onDisk = true;
  }

  static load(path: string): Session {
    const text = readFileSync(path, "utf8");
    const [start, ...events] = parseEvents(text);
    if (start?.type !== "start") throw new Error(`${path} is not a ModelT session`);
    const { type: _, ...details } = start;
    const session = new Session(dirname(path), details, path);
    session.#onDisk = true;
    for (const event of events) {
      if (event.type === "message") session.messages.push(event.message);
      else if (event.type === "model") session.#model = event.model;
      else if (event.type === "compact") session.#applyCompact(event.summary, event.keep);
      else if (event.type === "drop") session.#applyDrop(event.count);
    }
    if (!text.endsWith("\n")) appendFileSync(path, "\n"); // a crash cut the last line short
    session.messages = repair(session.format, session.messages);
    return session;
  }
}

function newName(): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
  const stamp = local.slice(0, 19).replaceAll(/[-:]/g, "").replace("T", "-");
  return `${stamp}-${randomBytes(3).toString("hex")}.jsonl`;
}

function parseEvents(text: string): Event[] {
  return text.split("\n").flatMap((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return typeof event === "object" && event !== null ? [event as Event] : [];
    } catch {
      return [];
    }
  });
}

/** The newest session for this folder, or the newest one whose name starts with `wanted`. */
export function findSession(folder: string, cwd: string, wanted = ""): string | undefined {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.endsWith(".jsonl") && name.startsWith(wanted));
  } catch {
    return undefined;
  }
  return names
    .map((name) => join(folder, name))
    .map((path) => ({ path, changed: statSync(path).mtimeMs }))
    .sort((a, b) => b.changed - a.changed || basename(b.path).localeCompare(basename(a.path)))
    .map(({ path }) => path)
    .find((path) => {
      const [start] = parseEvents(firstLine(path));
      return start?.type === "start" && start.cwd === cwd;
    });
}

function firstLine(path: string): string {
  const file = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    while (true) {
      const chunk = Buffer.alloc(65_536);
      const count = readSync(file, chunk);
      const end = chunk.subarray(0, count).indexOf("\n");
      chunks.push(chunk.subarray(0, end === -1 ? count : end));
      if (count === 0 || end !== -1) return Buffer.concat(chunks).toString("utf8");
    }
  } finally {
    closeSync(file);
  }
}

/** Make sure every tool call has exactly one result, which providers require. */
export function repair(
  format: MessageFormat,
  messages: Message[],
  note = "Not run: the session was interrupted.",
): Message[] {
  const fixed: Message[] = [];
  const waiting = new Set<string>(); // call ids without a result, in order
  const settle = () => {
    for (const id of waiting) fixed.push(format.toolResult(id, note));
    waiting.clear();
  };
  for (const message of messages) {
    const answers = format.answers(message);
    if (answers !== undefined) {
      if (waiting.delete(answers)) fixed.push(message);
      continue;
    }
    settle();
    fixed.push(message);
    for (const id of format.callIds(message)) waiting.add(id);
  }
  settle();
  return fixed;
}
