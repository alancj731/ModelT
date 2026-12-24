/**
 * The tools the model can use. Each one's definition, approval and code are together in a file in this folder. To
 * add one, write such a file, and add the definition to a list below and a case to Toolbox.#dispatch.
 */

import type { MemoryStore } from "../memory.ts";
import type { MailDetails, Permissions } from "../permissions.ts";
import { isInstalled } from "../process.ts";
import { clip } from "../text.ts";
import { type Args, checkArguments, type ToolDefinition, ToolError } from "./definitions.ts";
import {
  EDIT_FILE,
  editFile,
  type FileContext,
  GREP,
  grep,
  MAX_READ_LINES,
  READ_FILE,
  readFile,
  WRITE_FILE,
  writeFile,
} from "./files.ts";
import { GMAIL_READ, GMAIL_SEARCH, readMail, searchMail } from "./gmail/index.ts";
import { GMAIL_DRAFT, GMAIL_SEND, maySend, writeMail } from "./gmail/send.ts";
import type { GoogleSignIn } from "./gmail/sign-in.ts";
import { SAVE_MEMORY, SEARCH_MEMORY, saveMemory, searchMemory } from "./memory.ts";
import { BASH, bash, runShell } from "./shell.ts";
import { WEB_SEARCH, webSearch } from "./web-search.ts";

// The order matters: it is sent to the model and saved in sessions.
const ALWAYS_OFFERED = [READ_FILE, WRITE_FILE, EDIT_FILE, GREP, BASH, SAVE_MEMORY, SEARCH_MEMORY];
const GMAIL = [GMAIL_SEARCH, GMAIL_READ];
const GMAIL_WRITING = [GMAIL_SEND, GMAIL_DRAFT];

const ALL = new Map([...ALWAYS_OFFERED, WEB_SEARCH, ...GMAIL, ...GMAIL_WRITING].map((d) => [d.name, d]));

/** The tools for a new session. */
export function offeredTools(
  canSearchWeb: boolean,
  canReadMail = false,
  canSendMail = false,
): ToolDefinition[] {
  return [
    ...ALWAYS_OFFERED,
    ...(canSearchWeb ? [WEB_SEARCH] : []),
    ...(canReadMail ? GMAIL : []),
    ...(canSendMail ? GMAIL_WRITING : []),
  ];
}

export interface ToolboxOptions {
  secretEnv?: Set<string>;
  ripgrep?: boolean;
  signIn?: GoogleSignIn;
}

export class Toolbox implements FileContext {
  readonly root: string;
  readonly permissions: Permissions;
  readonly #memory: MemoryStore;
  readonly secretEnv: Set<string>;
  readonly ripgrep: boolean;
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
    this.secretEnv = options.secretEnv ?? new Set();
    this.#signIn = options.signIn;
    this.ripgrep = options.ripgrep ?? isInstalled("rg");
  }

  async run(name: string, given: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const tool = ALL.get(name);
    if (!tool) {
      const known = offeredTools(true, true, maySend(this.#signIn)).map((each) => each.name);
      throw new ToolError(`there is no tool called ${name}. Available: ${known.join(", ")}`);
    }
    return clip(await this.#dispatch(name, checkArguments(tool, given), signal), this.maxOutput);
  }

  /** Runs without asking, for commands the user typed or approved. */
  runShell(command: string, timeout: number, signal?: AbortSignal): Promise<string> {
    return runShell(this, command, timeout, signal);
  }

  #dispatch(name: string, args: Args, signal?: AbortSignal): Promise<string> | string {
    // checkArguments has already made sure of these types.
    const text = (key: string, otherwise = "") => (args[key] as string | undefined) ?? otherwise;
    const number = (key: string, otherwise: number) => (args[key] as number | undefined) ?? otherwise;
    const flag = (key: string) => args[key] === true;
    const mail = { signIn: this.#signIn, signal, listed: this.#listedMail };
    switch (name) {
      case "read_file":
        return readFile(this, text("path"), number("offset", 1), number("limit", MAX_READ_LINES));
      case "write_file":
        return writeFile(this, text("path"), text("content"), flag("append"));
      case "edit_file":
        return editFile(this, text("path"), text("old_text"), text("new_text"));
      case "grep":
        return grep(this, text("pattern"), text("path", "."), text("glob"), signal);
      case "bash":
        return bash(this, text("command"), number("timeout", 120), signal);
      case "web_search":
        return webSearch(text("query"), { signal });
      case "gmail_search":
        return searchMail(this.permissions, text("query"), number("limit", 10), mail);
      case "gmail_read":
        return readMail(this.permissions, text("id"), mail);
      case "gmail_send":
      case "gmail_draft": {
        const {
          to = "",
          cc,
          bcc,
          subject = "",
          body = "",
          reply_to: replyTo,
        } = args as Record<string, string>;
        const fields = { to, cc, bcc, subject, body, html: flag("html"), replyTo };
        return writeMail(this.permissions, name === "gmail_send", fields, mail);
      }
      case "save_memory":
        return saveMemory(this.#memory, text("text"), flag("everywhere"));
      case "search_memory":
        return searchMemory(this.#memory, text("query"));
      default:
        throw new ToolError(`${name} is not available`);
    }
  }
}
