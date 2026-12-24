/**
 * The Google sign-in for Gmail: the saved file, access tokens, and signing out. The browser part is in login.ts.
 *
 * Whatever is sent to or received from Google here can hold secrets, so errors never quote it.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { Interrupted, messageOf } from "../../text.ts";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
/** For drafts and sending. Google has no smaller permission that covers both, and replies. */
export const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
/** permissions.ts treats every name that starts with this as a secret, which includes the unfinished file. */
export const SIGN_IN_FILE = "gmail-login.json";
const TIMEOUT = 30_000;
const RENEW_EARLY = 60_000;
const USUAL_LIFETIME = 3_600; // seconds

export interface GoogleHosts {
  authorize: string;
  token: string;
  revoke: string;
}

/** The client's JSON file names addresses too. They are not used, so that a file cannot redirect secrets. */
const GOOGLE: GoogleHosts = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
};

export interface OAuthClient {
  id: string;
  secret?: string;
}

export interface SavedSignIn {
  client: OAuthClient;
  refreshToken: string;
  /** What Google allowed. Earlier versions did not save this, and could only read. */
  scopes?: string[];
}

/** Something is wrong with the sign-in. The message is safe to show to the user and the model. */
export class SignInError extends Error {}

export type Json = Record<string, unknown>;

export function asObject(value: unknown): Json {
  return typeof value === "object" && value !== null ? (value as Json) : {};
}

/** The parser's own errors quote the text, so they are left out. */
export function parseJson(text: string): Json | undefined {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function filled(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Reads the file that Google offers for download after creating a client. */
export function readClientFile(path: string): OAuthClient {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new SignInError(`Cannot read the client file: ${messageOf(error)}`);
  }
  const wrong = (why: string) =>
    new SignInError(
      `${path} ${why}. Create an OAuth client of type "Desktop app" and download its JSON file (README, step 6).`,
    );
  const json = parseJson(text);
  if (!json) throw wrong("is not a JSON file");
  if (json.web !== undefined) throw wrong('belongs to a "Web application" client');
  if (json.type === "service_account") throw wrong("is the key of a service account");
  if (json.installed === undefined) {
    throw wrong('is not the file of a "Desktop app" client: it has no "installed" part');
  }
  const { client_id: id, client_secret: secret } = asObject(json.installed);
  if (!filled(id)) throw wrong("has no client_id");
  if (secret !== undefined && !filled(secret)) throw wrong("has a client_secret that is not text");
  return { id, secret };
}

interface Answer {
  ok: boolean;
  status: number;
  body: Json;
}

async function post(url: string, fields: Record<string, string>, signal: AbortSignal): Promise<Answer> {
  try {
    const body = new URLSearchParams(fields);
    const response = await fetch(url, { method: "POST", body, redirect: "error", signal });
    const { ok, status } = response;
    return { ok, status, body: parseJson(await response.text()) ?? {} };
  } catch (error) {
    if (signal.reason instanceof SignInError || signal.reason instanceof Interrupted) throw signal.reason;
    const code = asObject(asObject(error).cause).code;
    const why = typeof code === "string" && /^[A-Z_]+$/.test(code) ? ` (${code})` : "";
    throw new SignInError(`Google could not be reached${why}. Check your connection and try again.`);
  }
}

function clientFields({ id, secret }: OAuthClient): Record<string, string> {
  return { client_id: id, ...(secret ? { client_secret: secret } : {}) };
}

/** Explains a refusal by Google's token address. */
function refused({ status, body }: Answer, invalidGrant: string): SignInError {
  if (body.error === "invalid_grant") return new SignInError(invalidGrant);
  if (body.error === "invalid_client" || body.error === "deleted_client") {
    return new SignInError(
      "Google does not accept the OAuth client. It may have been deleted, or its secret replaced. " +
        "Run `modelt gmail login client.json` with a newly downloaded file.",
    );
  }
  return new SignInError(`Google returned an error (${status}) for the sign-in`);
}

function accessTokenOf(body: Json): string {
  if (!isToken(body.access_token)) throw new SignInError("Google's reply had no usable access token");
  return body.access_token;
}

/** Anything else cannot go in a header, and fetch would quote it in its error. */
export function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value);
}

export interface Redeemable {
  code: string;
  verifier: string;
  redirectUri: string;
  /** What was asked for. All of it has to be granted. */
  scopes: string[];
}

/** Exchanges the code from the browser for a refresh token. */
export async function redeem(
  client: OAuthClient,
  { code, verifier, redirectUri, scopes }: Redeemable,
  hosts: GoogleHosts,
  signal: AbortSignal,
): Promise<string> {
  const fields = {
    ...clientFields(client),
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  };
  const answer = await post(hosts.token, fields, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]));
  if (!answer.ok) throw refused(answer, "Google no longer accepts this sign-in. Please try again.");
  accessTokenOf(answer.body); // only checked; the first request gets a new one
  const { scope, refresh_token: refreshToken } = answer.body;
  const granted = typeof scope === "string" ? scope.split(" ") : [];
  if (!granted.includes(GMAIL_SCOPE)) {
    throw new SignInError(
      "Google did not grant permission to read Gmail. Try again, and tick the box for Gmail if there is one.",
    );
  }
  if (scopes.some((each) => !granted.includes(each))) {
    throw new SignInError(
      "Google did not grant permission to write drafts and send email, so this sign-in was not saved. " +
        "Try again and tick all boxes, or leave out --send to only read.",
    );
  }
  if (!filled(refreshToken)) throw new SignInError("Google's reply had no refresh token");
  return refreshToken;
}

export interface SignInOptions {
  hosts?: GoogleHosts;
  now?: () => number;
}

export class GoogleSignIn {
  readonly path: string;
  readonly hosts: GoogleHosts;
  readonly #now: () => number;
  #current: { token: string; expires: number; refreshToken: string } | undefined; // never saved
  #renewing: { refreshToken: string; token: Promise<string> } | undefined;

  /** The hosts are for tests, and on purpose not a setting: whoever chooses them receives the secrets. */
  constructor(dataFolder: string, { hosts = GOOGLE, now = Date.now }: SignInOptions = {}) {
    this.path = join(dataFolder, SIGN_IN_FILE);
    this.hosts = hosts;
    this.#now = now; // not performance.now, which can stand still while a laptop sleeps
  }

  /** What was saved, or undefined if nothing was. */
  load(): SavedSignIn | undefined {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if (asObject(error).code === "ENOENT") return undefined;
      throw new SignInError(`Cannot read the saved Google sign-in: ${messageOf(error)}`);
    }
    const { client, refreshToken, scopes } = parseJson(text) ?? {};
    const { id, secret } = asObject(client);
    if (!filled(id) || !(secret === undefined || filled(secret)) || !filled(refreshToken)) {
      throw new SignInError(
        `The saved Google sign-in in ${this.path} is damaged. ` +
          "Run `modelt gmail login client.json` to replace it.",
      );
    }
    const known = Array.isArray(scopes) ? scopes.filter(filled) : [GMAIL_SCOPE];
    return { client: { id, secret }, refreshToken, scopes: known };
  }

  /** Whether there is a usable file. Does not contact Google. */
  isSaved(): boolean {
    try {
      return this.load() !== undefined;
    } catch {
      return false;
    }
  }

  /** Whether the saved sign-in also allows drafts and sending. Does not contact Google. */
  canSend(): boolean {
    try {
      return this.load()?.scopes?.includes(SEND_SCOPE) ?? false;
    } catch {
      return false;
    }
  }

  save(signIn: SavedSignIn): void {
    const folder = dirname(this.path);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const unfinished = join(folder, `${basename(this.path)}.${randomBytes(6).toString("hex")}`);
    try {
      const file = openSync(unfinished, "wx", 0o600);
      try {
        writeFileSync(file, `${JSON.stringify(signIn, null, 2)}\n`);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(unfinished, this.path);
    } catch (error) {
      rmSync(unfinished, { force: true });
      throw new SignInError(`Could not save the Google sign-in: ${messageOf(error)}`);
    }
  }

  /** Deletes the saved file. */
  forget(): void {
    this.#current = undefined;
    try {
      rmSync(this.path, { force: true });
    } catch (error) {
      throw new SignInError(`Could not delete the saved Google sign-in: ${messageOf(error)}`);
    }
  }

  /** Withdraws the access at Google. Returns whether Google confirmed that it is gone. */
  async revoke({ refreshToken }: SavedSignIn): Promise<boolean> {
    try {
      const answer = await post(this.hosts.revoke, { token: refreshToken }, AbortSignal.timeout(TIMEOUT));
      return answer.ok || answer.body.error === "invalid_token"; // it was already gone
    } catch {
      return false;
    }
  }

  /**
   * An access token, renewed if needed. Contacts Google, so only call this after the user has approved.
   * `rejected` is a token that Gmail did not accept, although it should still be valid.
   */
  async accessToken(signal?: AbortSignal, rejected?: string): Promise<string> {
    if (signal?.aborted) throw new Interrupted();
    // Read every time, so that a login or logout in another terminal counts here too.
    const saved = this.load();
    if (!saved)
      throw new SignInError("Gmail is not set up. The user can run `modelt gmail login` to sign in.");
    const { refreshToken } = saved;
    const current = this.#current;
    if (
      current?.refreshToken === refreshToken &&
      current.token !== rejected &&
      this.#now() < current.expires - RENEW_EARLY
    ) {
      return current.token;
    }
    if (this.#renewing?.refreshToken !== refreshToken) {
      const renewing = { refreshToken, token: this.#renew(saved) };
      this.#renewing = renewing;
      const done = () => {
        if (this.#renewing === renewing) this.#renewing = undefined;
      };
      renewing.token.then(done, done);
    }
    return unlessStopped(this.#renewing.token, signal);
  }

  /** Several requests can wait for this, so an interrupt of one of them does not stop it. */
  async #renew({ client, refreshToken }: SavedSignIn): Promise<string> {
    const fields = { ...clientFields(client), grant_type: "refresh_token", refresh_token: refreshToken };
    const asked = this.#now();
    const answer = await post(this.hosts.token, fields, AbortSignal.timeout(TIMEOUT));
    if (!answer.ok) {
      throw refused(
        answer,
        "The Google sign-in has expired or was withdrawn. The user has to run `modelt gmail login` again.",
      );
    }
    const token = accessTokenOf(answer.body);
    const { expires_in: seconds } = answer.body;
    const lifetime = typeof seconds === "number" && seconds > 0 ? seconds : USUAL_LIFETIME;
    this.#current = { token, expires: asked + lifetime * 1000, refreshToken };
    return token;
  }
}

function unlessStopped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Interrupted());
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
