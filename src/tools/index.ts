/** The tools the model can use. To add one, add a definition here and a case in Toolbox.#dispatch. */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative } from "node:path";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import { describeMemory, type MemoryStore } from "../memory.ts";
import { isInside, type Permissions, realLocation, SECRET_FOLDERS, SECRET_NAMES } from "../permissions.ts";
import { execute, type Finished, isInstalled } from "../process.ts";
import { clip } from "../text.ts";
import { gmailRead, gmailSearch, type MailDetails } from "./gmail/index.ts";
import type { GoogleSignIn } from "./gmail/sign-in.ts";
import { webSearch } from "./web-search.ts";

const MAX_READ_LINES = 2_000;
const SKIP_FOLDERS = [".git", "node_modules", ".venv", "__pycache__"];

/** Something the model can fix. The message is sent back to it. */
export class ToolError extends Error {}

type Kind = "string" | "integer" | "boolean";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: Kind; description: string }>;
    required: string[];
    additionalProperties: false;
  };
}

type Params = Record<string, [Kind, string]>;

export function defineTool(
  name: string,
  description: string,
  required: Params,
  optional: Params = {},
): ToolDefinition {
  const properties = Object.fromEntries(
    Object.entries({ ...required, ...optional }).map(([key, [type, text]]) => [
      key,
      { type, description: text },
    ]),
  );
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required: Object.keys(required),
      additionalProperties: false,
    },
  };
}

const WEB_SEARCH = defineTool("web_search", "Search the web.", {
  query: ["string", "What to search for"],
});

const GMAIL = [
  defineTool(
    "gmail_search",
    "Search the user's Gmail, read-only. Uses Gmail query syntax such as `from:alice is:unread newer_than:7d`.",
    { query: ["string", "Gmail search query"] },
    { limit: ["integer", "How many messages to list (default 10, at most 25)"] },
  ),
  defineTool("gmail_read", "Read one Gmail message by the id that gmail_search gave.", {
    id: ["string", "Message id"],
  }),
];

const ALWAYS_OFFERED = [
  defineTool(
    "read_file",
    "Read a text file with line numbers, or list a folder.",
    { path: ["string", "File or folder, relative to the project folder"] },
    {
      offset: ["integer", "First line to read, counting from 1"],
      limit: ["integer", `How many lines to read (at most ${MAX_READ_LINES})`],
    },
  ),
  defineTool(
    "write_file",
    "Create a file or replace all of it. For a small change to an existing file use edit_file. " +
      "Write long files in parts of at most 150 lines, using append for every part after the first.",
    { path: ["string", "File to write"], content: ["string", "The text to write"] },
    { append: ["boolean", "Add to the end of the file instead of replacing it"] },
  ),
  defineTool("edit_file", "Replace one piece of text in a file you have already read.", {
    path: ["string", "File to change"],
    old_text: [
      "string",
      "Exact text to replace, without line numbers. It must occur exactly once, so include " +
        "enough surrounding lines.",
    ],
    new_text: ["string", "The text to put in its place"],
  }),
  defineTool(
    "grep",
    "Search file contents with a regular expression. Returns file:line:text.",
    { pattern: ["string", "Regular expression"] },
    {
      path: ["string", "File or folder to search (default: the whole project)"],
      glob: ["string", "Only search files with matching names, such as *.py"],
    },
  ),
  defineTool(
    "bash",
    "Run a shell command in the project folder. Each command starts fresh, so `cd` and variables do " +
      "not carry over. No keyboard input is available. Background processes end with the command.",
    { command: ["string", "The command to run"] },
    { timeout: ["integer", "Seconds before it is stopped (default 120, at most 600)"] },
  ),
  defineTool(
    "save_memory",
    "Remember a short fact for later sessions. Never save passwords or keys.",
    { text: ["string", "The fact, understandable on its own"] },
    { everywhere: ["boolean", "True if it applies to all projects, not only this one"] },
  ),
  defineTool(
    "search_memory",
    "Search saved memories by keyword. It matches words, not meaning, so include likely synonyms.",
    { query: ["string", "Words to look for"] },
  ),
];

const ALL = new Map([...ALWAYS_OFFERED, WEB_SEARCH, ...GMAIL].map((d) => [d.name, d]));

/** The tools for a new session. */
export function offeredTools(canSearchWeb: boolean, canUseGmail = false): ToolDefinition[] {
  return [...ALWAYS_OFFERED, ...(canSearchWeb ? [WEB_SEARCH] : []), ...(canUseGmail ? GMAIL : [])];
}

type Args = Record<string, string | number | boolean>;

/** Validate arguments, allowing for models that send numbers and booleans as strings. */
export function checkArguments(name: string, given: Record<string, unknown>): Args {
  const tool = ALL.get(name);
  if (!tool) throw new ToolError(`there is no tool called ${name}. Available: ${[...ALL.keys()].join(", ")}`);
  const { properties, required } = tool.parameters;
  const unknown = Object.keys(given).filter((key) => !Object.hasOwn(properties, key));
  if (unknown.length > 0) {
    const takes = Object.keys(properties).join(", ");
    throw new ToolError(`unknown argument ${unknown.sort().join(", ")}. ${name} takes: ${takes}`);
  }
  const args: Args = {};
  for (const [key, { type }] of Object.entries(properties)) {
    const value = given[key];
    if (value === undefined || value === null) continue;
    const converted = convert(value, type);
    if (converted === undefined) {
      throw new ToolError(`${key} must be ${type === "integer" ? "an" : "a"} ${type}`);
    }
    args[key] = converted;
  }
  const missing = required.filter((key) => !Object.hasOwn(args, key));
  if (missing.length > 0) throw new ToolError(`missing argument ${missing.join(", ")}`);
  return args;
}

function convert(value: unknown, kind: Kind): string | number | boolean | undefined {
  if (kind === "string") return typeof value === "string" ? value : undefined;
  if (kind === "boolean") {
    if (typeof value === "boolean") return value;
    const word = typeof value === "string" ? value.toLowerCase() : "";
    return word === "true" ? true : word === "false" ? false : undefined;
  }
  const number = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? (number as number) : undefined;
}

export interface ToolboxOptions {
  secretEnv?: Set<string>;
  ripgrep?: boolean;
  signIn?: GoogleSignIn;
}

export class Toolbox {
  readonly root: string;
  readonly permissions: Permissions;
  readonly #memory: MemoryStore;
  readonly #secretEnv: Set<string>;
  readonly #ripgrep: boolean;
  readonly #signIn: GoogleSignIn | undefined;
  /** Fingerprint of each file as the model last saw it. */
  readonly seen = new Map<string, string>();
  /** The messages that searches have listed, to show which one the model wants to read. */
  readonly #listedMail = new Map<string, MailDetails>();
  maxOutput = 30_000;

  /** `root` must be a real path, without links. */
  constructor(root: string, permissions: Permissions, memory: MemoryStore, options: ToolboxOptions = {}) {
    this.root = root;
    this.permissions = permissions;
    this.#memory = memory;
    this.#secretEnv = options.secretEnv ?? new Set();
    this.#signIn = options.signIn;
    this.#ripgrep = options.ripgrep ?? isInstalled("rg");
  }

  async run(name: string, given: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    return clip(await this.#dispatch(name, checkArguments(name, given), signal), this.maxOutput);
  }

  #dispatch(name: string, args: Args, signal?: AbortSignal): Promise<string> | string {
    // checkArguments has already made sure of these types.
    const text = (key: string, otherwise = "") => (args[key] as string | undefined) ?? otherwise;
    const number = (key: string, otherwise: number) => (args[key] as number | undefined) ?? otherwise;
    const flag = (key: string) => args[key] === true;
    switch (name) {
      case "read_file":
        return this.#readFile(text("path"), number("offset", 1), number("limit", MAX_READ_LINES));
      case "write_file":
        return this.#writeFile(text("path"), text("content"), flag("append"));
      case "edit_file":
        return this.#editFile(text("path"), text("old_text"), text("new_text"));
      case "grep":
        return this.#grep(text("pattern"), text("path", "."), text("glob"), signal);
      case "bash":
        return this.#bash(text("command"), number("timeout", 120), signal);
      case "web_search":
        return webSearch(text("query"), { signal });
      case "gmail_search":
        return this.#searchMail(text("query"), number("limit", 10), signal);
      case "gmail_read":
        return this.#readMail(text("id"), signal);
      case "save_memory":
        return `Saved ${describeMemory(this.#memory.save(text("text"), flag("everywhere")))}`;
      case "search_memory":
        return this.#memory.search(text("query")).map(describeMemory).join("\n") || "No matching memories.";
      default:
        throw new ToolError(`${name} is not available`);
    }
  }

  // Files

  async #readFile(path: string, offset: number, limit: number): Promise<string> {
    const p = this.#resolve(path);
    await this.permissions.read(p);
    if (stats(p)?.isDirectory()) {
      const entries = readdirSync(p).map((name) =>
        stats(`${p}/${name}`)?.isDirectory() ? `${name}/` : name,
      );
      return entries.sort().join("\n") || "(empty folder)";
    }
    const text = load(p);
    this.seen.set(p, fingerprint(text));
    if (!text) return "(empty file)";
    const lines = text.replace(/\n$/, "").split("\n");
    const first = Math.max(offset, 1);
    if (first > lines.length) throw new ToolError(`the file has only ${lines.length} lines`);
    const most = Math.min(Math.max(limit, 1), MAX_READ_LINES);
    const out: string[] = [];
    let size = 0;
    for (const [i, line] of lines.slice(first - 1).entries()) {
      const shown = `${first + i}\t${clip(line.replace(/\r+$/, ""), 2_000)}`;
      size += shown.length + 1;
      if (out.length >= most || (out.length > 0 && size > this.maxOutput - 100)) {
        out.push(`[${lines.length} lines in total; continue with offset=${first + i}]`);
        break;
      }
      out.push(shown);
    }
    return out.join("\n");
  }

  async #writeFile(path: string, content: string, append: boolean): Promise<string> {
    const p = this.#resolve(path);
    if (stats(p)?.isDirectory()) throw new ToolError(`${p} is a folder`);
    const old = existsSync(p) ? this.#loadSeen(p) : undefined;
    const text = append ? (old ?? "") + content : content;
    await this.#save(p, old, text);
    const lines = text.split("\n").length - 1;
    return `${append && old !== undefined ? "Added to" : "Wrote"} ${path} (${lines} lines in total).`;
  }

  async #editFile(path: string, oldText: string, newText: string): Promise<string> {
    const p = this.#resolve(path);
    const text = this.#loadSeen(p);
    let [from, to] = [oldText, newText];
    if (text.includes("\r\n") && !from.includes("\r\n")) {
      // Keep Windows line endings.
      [from, to] = [from, to].map((t) => t.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n")) as [
        string,
        string,
      ];
    }
    if (!from) throw new ToolError("old_text is empty");
    if (from === to) throw new ToolError("old_text and new_text are the same");
    const parts = text.split(from);
    if (parts.length === 1) {
      throw new ToolError("old_text was not found. It must match the file exactly, including spaces");
    }
    if (parts.length > 2) {
      throw new ToolError(`old_text occurs ${parts.length - 1} times. Include more surrounding lines`);
    }
    await this.#save(p, text, parts.join(to));
    return `Changed ${path}.`;
  }

  #resolve(path: string): string {
    return realLocation(path, this.root);
  }

  #loadSeen(p: string): string {
    const before = this.seen.get(p);
    // Say this before touching the file, so nothing leaks from places that need approval.
    if (before === undefined) throw new ToolError("read the file with read_file before changing it");
    const text = load(p);
    if (before !== fingerprint(text)) {
      throw new ToolError("the file changed since you read it. Read it again first");
    }
    return text;
  }

  async #save(p: string, old: string | undefined, text: string): Promise<void> {
    const name = isInside(this.root, p) ? relative(this.root, p) : p;
    await this.permissions.write(p, describeChange(name, old, text));
    // The user may have edited the file while the question was on screen.
    if ((existsSync(p) ? load(p) : undefined) !== old) {
      throw new ToolError("the file changed while waiting for approval. Read it again first");
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
    this.seen.set(p, fingerprint(text));
  }

  async #grep(pattern: string, path: string, glob: string, signal?: AbortSignal): Promise<string> {
    const p = this.#resolve(path);
    await this.permissions.read(p);
    const target = stats(p);
    if (!target) throw new ToolError(`${p} does not exist`);
    // Likely secrets are skipped, unless the user just approved reading that very file.
    const hidden = target.isFile() ? [] : SECRET_NAMES;
    const command: [string, ...string[]] = this.#ripgrep
      ? ["rg", "-n", "--no-heading", "--color=never", "--no-config", "--max-columns=500", "--sort=path"]
      : ["grep", "-rnIE", "--color=never"];
    if (this.#ripgrep) {
      if (glob) command.push("-g", glob);
      command.push(...hidden.map((name) => `--iglob=!${name}`));
    } else {
      command.push(...[...SKIP_FOLDERS, ...SECRET_FOLDERS].map((f) => `--exclude-dir=${f}`));
      if (glob) command.push(`--include=${glob}`);
      command.push(...hidden.map((name) => `--exclude=${name}`));
    }
    const where = p === this.root ? "." : isInside(this.root, p) ? relative(this.root, p) : p;
    const { code, status, output } = await this.#execute(
      [...command, "-e", pattern, "--", where],
      30,
      signal,
    );
    if (code === 1 && !output) return "No matches.";
    if (code !== 0 && code !== 1) throw new ToolError(output || `the search failed (${status})`);
    return output;
  }

  // Mail

  async #searchMail(query: string, limit: number, signal?: AbortSignal): Promise<string> {
    await this.permissions.searchMail(query);
    const most = Math.min(Math.max(limit, 1), 25);
    return gmailSearch(query, { signIn: this.#signIn, signal, limit: most, listed: this.#listedMail });
  }

  async #readMail(id: string, signal?: AbortSignal): Promise<string> {
    await this.permissions.readMail(id, this.#listedMail.get(id));
    return gmailRead(id, { signIn: this.#signIn, signal });
  }

  // Shell

  async #bash(command: string, timeout: number, signal?: AbortSignal): Promise<string> {
    await this.permissions.shell(command);
    return this.runShell(command, Math.min(Math.max(timeout, 1), 600), signal);
  }

  /** Runs without asking, for commands the user typed or approved. */
  async runShell(command: string, timeout: number, signal?: AbortSignal): Promise<string> {
    const { status, output } = await this.#execute(["bash", "-c", command], timeout, signal);
    return `${output.trimEnd()}\n[${status}]`.replace(/^\n+/, "");
  }

  #execute(command: [string, ...string[]], timeout: number, signal?: AbortSignal): Promise<Finished> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !this.#secretEnv.has(key)));
    // More than run() lets through, so that it can trim to the exact limit.
    return execute(command, { cwd: this.root, env, timeout, keepBytes: this.maxOutput * 4, signal });
  }
}

function stats(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function load(p: string): string {
  const found = stats(p);
  if (!found) throw new ToolError(`${p} does not exist`);
  if (!found.isFile()) throw new ToolError(`${p} is not a regular file`);
  const data = readFileSync(p);
  try {
    if (!data.includes(0)) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    // Not valid UTF-8.
  }
  throw new ToolError(`${p} is not a UTF-8 text file`);
}

function describeChange(name: string, old: string | undefined, text: string): string {
  const patch = createTwoFilesPatch(
    old === undefined ? "(new file)" : name,
    name,
    old ?? "",
    text,
    undefined,
    undefined,
    {
      headerOptions: FILE_HEADERS_ONLY,
    },
  );
  return patch.replace(/\n$/, "");
}

function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
