/** `modelt gmail`: signing in to Google through the browser, showing the state, and signing out. */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { release } from "node:os";
import { isInstalled } from "../../process.ts";
import type { Terminal } from "../../terminal.ts";
import { Interrupted, messageOf } from "../../text.ts";
import { GMAIL_KEY, gmailKey } from "./index.ts";
import {
  GMAIL_SCOPE,
  type GoogleHosts,
  type GoogleSignIn,
  type OAuthClient,
  readClientFile,
  redeem,
  SEND_SCOPE,
  SignInError,
} from "./sign-in.ts";

const TIME_LIMIT = 5 * 60_000;
const PERMISSIONS_PAGE = "https://myaccount.google.com/permissions";

type Screen = Pick<Terminal, "say" | "notice">;

export interface LoginOptions {
  signal?: AbortSignal;
  open?: (address: string) => void;
  timeLimit?: number;
  /** Also ask for the permission to write drafts and send. */
  send?: boolean;
}

/** Signs in and saves the result. The client file is only needed if none was saved before. */
export async function login(
  ui: Screen,
  signIn: GoogleSignIn,
  clientFile?: string,
  options: LoginOptions = {},
): Promise<void> {
  const { signal, open = openBrowser, timeLimit = TIME_LIMIT, send = false } = options;
  const scopes = send ? [GMAIL_SCOPE, SEND_SCOPE] : [GMAIL_SCOPE];
  const couldSend = signIn.canSend();
  const client = clientFile === undefined ? signIn.load()?.client : readClientFile(clientFile);
  if (!client) {
    throw new SignInError(
      "The first time, ModelT needs the JSON file of your Google OAuth client:\n" +
        "  modelt gmail login client.json\nStep 6 of the README explains how to get it.",
    );
  }
  const show = (address: string) => {
    ui.say("Opening your browser to sign in to Google. If it does not open, go to this address:");
    ui.say(address);
    ui.say(`Waiting for at most ${Math.ceil(timeLimit / 60_000)} minutes. Ctrl-C stops.`, "dim");
    open(address);
  };
  try {
    // Only what was asked for is saved, so that sending stays off without --send, whatever Google granted.
    await throughBrowser(client, signIn.hosts, { signal, timeLimit, show, scopes }, (refreshToken) =>
      signIn.save({ client, refreshToken, scopes }),
    );
  } catch (error) {
    if (error instanceof Interrupted)
      ui.notice("Stopped. The sign-in was not finished, and nothing was saved.");
    throw error;
  }
  ui.say(`Signed in. ${allowed(scopes)} The sign-in is saved in ${signIn.path}`, "green");
  if (send) ui.say("It shows you every email and asks, before it saves a draft or sends anything.");
  else if (couldSend) {
    ui.notice(
      "Sending is now off in ModelT, but Google still has your earlier permission for it. To withdraw that as " +
        "well, run `modelt gmail logout`, and then sign in again with the JSON file of your client.",
    );
  }
  if (clientFile !== undefined) {
    ui.say(`ModelT does not need ${clientFile} any more. If you keep it, keep it out of git.`);
  }
  if (gmailKey()) ui.notice(`${GMAIL_KEY} is set, and is used instead of this sign-in until you unset it.`);
  if (gmailKey() && send) ui.notice("ModelT cannot send email or save drafts while that variable is set.");
  ui.say("The Gmail tools are there in sessions that you start from now on.");
}

function allowed(scopes: string[]): string {
  return scopes.includes(SEND_SCOPE)
    ? "ModelT can now read your Gmail, write drafts and send email."
    : "ModelT can now read your Gmail.";
}

/** Says what is set up, without contacting Google. */
export function status(ui: Screen, signIn: GoogleSignIn): void {
  let saved = false;
  let problem = "";
  try {
    saved = signIn.load() !== undefined;
  } catch (error) {
    problem = messageOf(error);
  }
  if (gmailKey()) {
    ui.say(`Gmail is set up with ${GMAIL_KEY}.`);
    if (saved) ui.say("There is also a Google sign-in, which is not used while that variable is set.");
    ui.say("Sending is off: ModelT cannot send email or save drafts with that variable.");
  } else if (saved) {
    ui.say(`Gmail is set up with a Google sign-in, saved in ${signIn.path}`);
    if (signIn.canSend()) {
      ui.say("Sending is on: ModelT can save drafts and send email, and asks you about every single one.");
    } else {
      ui.say("Sending is off: ModelT can only read. `modelt gmail login --send` turns it on.");
    }
  } else if (!problem) {
    ui.say("Gmail is not set up. Run `modelt gmail login` to sign in with Google.");
  }
  if (problem) ui.notice(problem);
}

/** Withdraws the access at Google and deletes the saved file, also when Google cannot be reached. */
export async function logout(ui: Screen, signIn: GoogleSignIn): Promise<void> {
  if (!existsSync(signIn.path)) {
    ui.say("There is no saved Google sign-in.");
  } else {
    let revoked = false;
    try {
      const saved = signIn.load();
      revoked = saved !== undefined && (await signIn.revoke(saved));
    } catch (error) {
      if (!(error instanceof SignInError)) throw error; // a damaged file is deleted like any other
    }
    signIn.forget();
    if (revoked) {
      ui.say("Signed out. Google has withdrawn the access, and the saved sign-in is deleted.", "green");
    } else {
      ui.notice(
        "The saved sign-in is deleted, but Google did not confirm that the access is withdrawn. " +
          `You can remove it at ${PERMISSIONS_PAGE}`,
      );
    }
  }
  if (gmailKey()) ui.notice(`${GMAIL_KEY} is still set, so ModelT can use Gmail until you unset it.`);
}

interface BrowserOptions {
  signal?: AbortSignal;
  timeLimit: number;
  show: (address: string) => void;
  scopes: string[];
}

/** The authorization code flow for desktop apps, with PKCE. The server runs only as long as this does. */
async function throughBrowser(
  client: OAuthClient,
  hosts: GoogleHosts,
  { signal, timeLimit, show, scopes }: BrowserOptions,
  save: (refreshToken: string) => void,
): Promise<void> {
  const stopped = new AbortController();
  const interrupt = () => stopped.abort(new Interrupted());
  const timer = setTimeout(() => {
    const minutes = Math.ceil(timeLimit / 60_000);
    const text = `The sign-in was not finished within ${minutes} minutes. Run \`modelt gmail login\` to try again.`;
    stopped.abort(new SignInError(text));
  }, timeLimit);
  signal?.addEventListener("abort", interrupt);
  if (signal?.aborted) interrupt();
  const server = createServer();
  try {
    const redirectUri = `http://127.0.0.1:${await listen(server)}/`;
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(32).toString("base64url");
    const address = new URL(hosts.authorize);
    address.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
    }).toString();
    const waiting = browserReturns(server, stopped.signal);
    show(address.href);
    const { query, response } = await waiting;
    server.close(); // one answer is enough
    try {
      const code = codeFrom(query, state);
      save(await redeem(client, { code, verifier, redirectUri, scopes }, hosts, stopped.signal));
    } catch (error) {
      await showPage(response, 400, "Sign-in failed", "Go back to the terminal to see what went wrong.");
      throw error;
    }
    await showPage(response, 200, "Signed in", `${allowed(scopes)} You can close this page.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupt);
    server.close();
    server.closeAllConnections();
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", (error) =>
      reject(new SignInError(`Cannot wait for the browser on 127.0.0.1: ${messageOf(error)}`)),
    );
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

interface Returned {
  query: URLSearchParams;
  response: ServerResponse;
}

/** Waits until Google sends the browser back. Requests for anything else, such as an icon, are ignored. */
function browserReturns(server: Server, signal: AbortSignal): Promise<Returned> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    let returned = false;
    server.on("request", (request, response) => {
      const [path, search] = (request.url ?? "").split("?", 2);
      const query = new URLSearchParams(search);
      const answers = query.has("code") || query.has("error");
      if (returned || request.method !== "GET" || path !== "/" || !answers) {
        response.writeHead(404, { Connection: "close" }).end();
        return;
      }
      returned = true;
      resolve({ query, response });
    });
  });
}

function codeFrom(query: URLSearchParams, state: string): string {
  if (query.get("state") !== state) {
    throw new SignInError(
      "The browser's answer did not belong to this sign-in (wrong state), so it was not used. " +
        "Run `modelt gmail login` to try again.",
    );
  }
  const error = query.get("error");
  if (error === "access_denied")
    throw new SignInError("Access was refused in the browser. Nothing was saved.");
  const code = query.get("code");
  if (error !== null || !code) throw new SignInError("Google reported an error instead of signing in.");
  return code;
}

/** The text is always our own. Nothing from the request belongs on this page. */
function showPage(response: ServerResponse, code: number, title: string, text: string): Promise<void> {
  const html =
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>ModelT: ${title}</title>` +
    `<h1>${title}</h1><p>${text}</p></html>`;
  return new Promise((resolve) => {
    if (response.destroyed) return resolve(); // the browser did not wait
    response.once("close", resolve);
    response.writeHead(code, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      Connection: "close",
    });
    response.end(html, () => resolve());
  });
}

/** The program that opens an address on this system, and what goes before the address. */
export function browserCommand(
  platform: string = process.platform,
  kernel = release(),
  installed = isInstalled,
): [string, ...string[]] {
  if (platform === "darwin") return ["open"];
  if (/microsoft/i.test(kernel)) {
    if (installed("wslview")) return ["wslview"];
    if (installed("rundll32.exe")) return ["rundll32.exe", "url.dll,FileProtocolHandler"];
  }
  return ["xdg-open"];
}

/** Without a shell, which would read the & in the address as the end of a command. */
function openBrowser(address: string): void {
  const [program, ...before] = browserCommand();
  const child = spawn(program, [...before, address], { stdio: "ignore", detached: true });
  child.on("error", () => {}); // the address is on the screen as well
  child.unref();
}
