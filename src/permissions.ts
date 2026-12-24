/** Decides what runs straight away and what needs the user's approval. */

import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { oneLine } from "./text.ts";
import { SIGN_IN_FILE } from "./tools/gmail/sign-in.ts";

export const SECRET_NAMES = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  "id_ecdsa*",
  "credentials*",
  "secrets.*",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "client_secret*.json", // what Google calls the file of an OAuth client
  `${SIGN_IN_FILE}*`,
];
const NOT_SECRET = [".env.example", ".env.sample", ".env.template"];
export const SECRET_FOLDERS = [".aws", ".gnupg", ".kube", ".ssh"];
export const MAIL_COLUMNS = 64; // with the label, this fits in a terminal of 80 columns
/** The terminal shows at most this many lines of a request. */
export const MAX_DETAIL_LINES = 400;

/** The user said no. The message is passed on to the model. */
export class Denied extends Error {}

export interface ApprovalRequest {
  title: string; // what is about to happen
  detail: string; // the command or diff
  /**
   * What answering "always" would cover. Without it, "always" is not offered and counts as a no. Such a request is
   * for this one time only, so the user has to see all of it: it is never cut, and only answered after it is shown.
   */
  always?: string;
}

/** What a message says about itself. Its sender wrote all of this, so none of it can be trusted. */
export interface MailDetails {
  from: string;
  /** In local time, or as Google gave it if that is not a timestamp. */
  date: string;
  subject: string;
}

/** Returns "yes", "always", "no", or any other text, which is a no with an instruction. */
export type Ask = (request: ApprovalRequest) => Promise<string>;

const secretPatterns = SECRET_NAMES.map(
  (name) => new RegExp(`^${name.replace(/[.\\+^$()[\]{}|]/g, "\\$&").replaceAll("*", ".*")}$`, "s"),
);

export function isSecret(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (NOT_SECRET.includes(name)) return false;
  return path.split(sep).some((p) => SECRET_FOLDERS.includes(p)) || secretPatterns.some((p) => p.test(name));
}

export function isInside(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/**
 * The real location of a path, following every link, even when the end of it does not exist yet.
 * fs.realpath fails for missing files, and a dangling link must not look like it is inside the project.
 */
export function realLocation(path: string, from: string): string {
  let start = path;
  if (path === "~" || path.startsWith("~/")) start = homedir() + path.slice(1);
  const todo = (isAbsolute(start) ? start : `${from}/${start}`).split("/").reverse();
  let current = "/";
  let links = 0;
  while (todo.length > 0) {
    const part = todo.pop();
    if (!part || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++links > 40) throw new Error(`too many links in ${path}`);
    const target = readlinkSync(next);
    if (isAbsolute(target)) current = "/";
    todo.push(...target.split("/").reverse());
  }
  return current;
}

export class Permissions {
  readonly root: string;
  ask: Ask;
  readonly #allowed = new Set<string>();

  constructor(root: string, ask: Ask) {
    this.root = root;
    this.ask = ask;
  }

  async read(path: string): Promise<void> {
    if (isInside(this.root, path) && !isSecret(path)) return;
    const why = isSecret(path) ? "may contain secrets" : "is outside the project";
    await this.#check(`read ${path}`, {
      title: `Read ${path} (${why})`,
      detail: "",
      always: "reading this path",
    });
  }

  async write(path: string, diff: string): Promise<void> {
    // Files in .git can run code (hooks), so they never fall under "all project files".
    const ordinary = isInside(this.root, path) && !isSecret(path) && !path.split(sep).includes(".git");
    await this.#check(ordinary ? "write" : `write ${path}`, {
      title: `Change ${path}`,
      detail: diff,
      always: ordinary ? "all file changes in this project" : "changes to this file",
    });
  }

  async shell(command: string): Promise<void> {
    await this.#check(`shell ${command}`, {
      title: "Run a command",
      detail: command,
      always: "this exact command",
    });
  }

  async searchMail(query: string): Promise<void> {
    await this.#check("search mail", {
      title: "Search your Gmail (shows the sender, date, subject and first words of each match)",
      detail: query || "(no search text: the newest messages)",
      always: "all Gmail searches, but not reading whole messages",
    });
  }

  /** `details` are from an earlier search. Looking them up now would contact Gmail before the user agrees. */
  async readMail(id: string, details?: MailDetails): Promise<void> {
    const row = (label: string, text: string) => `${label}: ${oneLine(text, MAIL_COLUMNS) || "(none)"}`;
    const about = details
      ? [row("From", details.from), row("Subject", details.subject), row("Date", details.date)]
      : ["The sender and subject are not known, as no search has listed this message."];
    await this.#check("read mail", {
      title: "Read a whole Gmail message",
      detail: [...about, row("Message id", id)].join("\n"),
      always: "reading any message in your Gmail",
    });
  }

  /** Asks every time. `detail` holds the complete email, made safe to show. */
  async writeMail(sendNow: boolean, detail: string): Promise<void> {
    await this.#once({
      title: sendNow
        ? "SEND this email now, from your Gmail"
        : "Save this email as a draft in your Gmail (it is not sent)",
      detail,
    });
  }

  /** An approval that Google wants on top of ours. `detail` holds Google's words, made safe to show. */
  async allowGoogle(detail: string): Promise<void> {
    await this.#once({
      title: "Google asks as well before it sends this email. Yes allows only this one. Google's question:",
      detail,
    });
  }

  /** There is no "always" here, and nothing is remembered. */
  async #once(request: Omit<ApprovalRequest, "always">): Promise<void> {
    const answer = await this.ask(request);
    if (answer !== "yes") throw declined(answer === "always" ? "no" : answer);
  }

  async #check(key: string, request: ApprovalRequest): Promise<void> {
    if (this.#allowed.has(key)) return;
    const answer = await this.ask(request);
    if (answer === "always") this.#allowed.add(key);
    else if (answer !== "yes") throw declined(answer);
  }
}

function declined(answer: string): Denied {
  return new Denied(`The user declined this.${answer === "no" ? "" : ` They said: ${answer}`}`);
}
