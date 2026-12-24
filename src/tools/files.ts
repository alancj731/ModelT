/** The tools for files: read_file, write_file, edit_file and grep. */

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
import { isInside, realLocation, SECRET_FOLDERS, SECRET_NAMES } from "../permissions.ts";
import { clip } from "../text.ts";
import { defineTool, ToolError } from "./definitions.ts";
import { runCommand, type ShellContext } from "./shell.ts";

export const MAX_READ_LINES = 2_000;
const SKIP_FOLDERS = [".git", "node_modules", ".venv", "__pycache__"];

/** What these tools need to know. Toolbox has it. */
export interface FileContext extends ShellContext {
  /** Fingerprint of each file as the model last saw it. */
  readonly seen: Map<string, string>;
  readonly ripgrep: boolean;
}

export const READ_FILE = defineTool(
  "read_file",
  "Read a text file with line numbers, or list a folder.",
  { path: ["string", "File or folder, relative to the project folder"] },
  {
    offset: ["integer", "First line to read, counting from 1"],
    limit: ["integer", `How many lines to read (at most ${MAX_READ_LINES})`],
  },
);

export async function readFile(
  context: FileContext,
  path: string,
  offset: number,
  limit: number,
): Promise<string> {
  const p = realLocation(path, context.root);
  await context.permissions.read(p);
  if (stats(p)?.isDirectory()) {
    const entries = readdirSync(p).map((name) => (stats(`${p}/${name}`)?.isDirectory() ? `${name}/` : name));
    return entries.sort().join("\n") || "(empty folder)";
  }
  const text = load(p);
  context.seen.set(p, fingerprint(text));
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
    if (out.length >= most || (out.length > 0 && size > context.maxOutput - 100)) {
      out.push(`[${lines.length} lines in total; continue with offset=${first + i}]`);
      break;
    }
    out.push(shown);
  }
  return out.join("\n");
}

export const WRITE_FILE = defineTool(
  "write_file",
  "Create a file or replace all of it. For a small change to an existing file use edit_file. " +
    "Write long files in parts of at most 150 lines, using append for every part after the first.",
  { path: ["string", "File to write"], content: ["string", "The text to write"] },
  { append: ["boolean", "Add to the end of the file instead of replacing it"] },
);

export async function writeFile(
  context: FileContext,
  path: string,
  content: string,
  append: boolean,
): Promise<string> {
  const p = realLocation(path, context.root);
  if (stats(p)?.isDirectory()) throw new ToolError(`${p} is a folder`);
  const old = existsSync(p) ? loadSeen(context, p) : undefined;
  const text = append ? (old ?? "") + content : content;
  await save(context, p, old, text);
  const lines = text.split("\n").length - 1;
  return `${append && old !== undefined ? "Added to" : "Wrote"} ${path} (${lines} lines in total).`;
}

export const EDIT_FILE = defineTool(
  "edit_file",
  "Replace one piece of text in a file you have already read.",
  {
    path: ["string", "File to change"],
    old_text: [
      "string",
      "Exact text to replace, without line numbers. It must occur exactly once, so include " +
        "enough surrounding lines.",
    ],
    new_text: ["string", "The text to put in its place"],
  },
);

export async function editFile(
  context: FileContext,
  path: string,
  oldText: string,
  newText: string,
): Promise<string> {
  const p = realLocation(path, context.root);
  const text = loadSeen(context, p);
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
  await save(context, p, text, parts.join(to));
  return `Changed ${path}.`;
}

export const GREP = defineTool(
  "grep",
  "Search file contents with a regular expression. Returns file:line:text.",
  { pattern: ["string", "Regular expression"] },
  {
    path: ["string", "File or folder to search (default: the whole project)"],
    glob: ["string", "Only search files with matching names, such as *.py"],
  },
);

export async function grep(
  context: FileContext,
  pattern: string,
  path: string,
  glob: string,
  signal?: AbortSignal,
): Promise<string> {
  const p = realLocation(path, context.root);
  await context.permissions.read(p);
  const target = stats(p);
  if (!target) throw new ToolError(`${p} does not exist`);
  // Likely secrets are skipped, unless the user just approved reading that very file.
  const hidden = target.isFile() ? [] : SECRET_NAMES;
  const command: [string, ...string[]] = context.ripgrep
    ? ["rg", "-n", "--no-heading", "--color=never", "--no-config", "--max-columns=500", "--sort=path"]
    : ["grep", "-rnIE", "--color=never"];
  if (context.ripgrep) {
    if (glob) command.push("-g", glob);
    command.push(...hidden.map((name) => `--iglob=!${name}`));
  } else {
    command.push(...[...SKIP_FOLDERS, ...SECRET_FOLDERS].map((f) => `--exclude-dir=${f}`));
    if (glob) command.push(`--include=${glob}`);
    command.push(...hidden.map((name) => `--exclude=${name}`));
  }
  const where = p === context.root ? "." : isInside(context.root, p) ? relative(context.root, p) : p;
  const { code, status, output } = await runCommand(
    context,
    [...command, "-e", pattern, "--", where],
    30,
    signal,
  );
  if (code === 1 && !output) return "No matches.";
  if (code !== 0 && code !== 1) throw new ToolError(output || `the search failed (${status})`);
  return output;
}

function loadSeen(context: FileContext, p: string): string {
  const before = context.seen.get(p);
  // Say this before touching the file, so nothing leaks from places that need approval.
  if (before === undefined) throw new ToolError("read the file with read_file before changing it");
  const text = load(p);
  if (before !== fingerprint(text)) {
    throw new ToolError("the file changed since you read it. Read it again first");
  }
  return text;
}

async function save(context: FileContext, p: string, old: string | undefined, text: string): Promise<void> {
  const name = isInside(context.root, p) ? relative(context.root, p) : p;
  await context.permissions.write(p, describeChange(name, old, text));
  // The user may have edited the file while the question was on screen.
  if ((existsSync(p) ? load(p) : undefined) !== old) {
    throw new ToolError("the file changed while waiting for approval. Read it again first");
  }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  context.seen.set(p, fingerprint(text));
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
