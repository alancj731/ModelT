/** Stands in for Google's sign-in, with a Gmail behind it, and for the browser. Nothing here contacts the real ones. */

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GMAIL_SCOPE, type GoogleHosts } from "../src/tools/gmail/sign-in.ts";
import { FakeGmail, googleError, SEND_PATH } from "./fake-gmail.ts";

/** Everything that must never be shown. */
export const SECRETS = {
  client: "GOCSPX-client-sekrit",
  code: "4/code-sekrit",
  refresh: "1//refresh-sekrit",
  access: "ya29.access-sekrit",
};

export const CLIENT = { id: "123.apps.googleusercontent.com", secret: SECRETS.client };

type Reply = { status: number; body: unknown };

export class FakeGoogle {
  /** What was sent to each address, in order. */
  tokenRequests: Record<string, string>[] = [];
  revoked: string[] = [];
  readonly gmail = new FakeGmail();
  /** The code_challenge of the last sign-in, which the token request has to match. */
  challenge = "";
  scope = GMAIL_SCOPE;
  lifetime = 3_600;
  tokenReply: (() => Reply | string) | undefined;
  revokeReply: Reply = { status: 200, body: {} };
  #count = 0;
  #server = createServer(async (request, response) => {
    if (request.url === "/mcp" || request.url === `/mcp${SEND_PATH}`)
      return this.gmail.handle(request, response);
    let text = "";
    for await (const chunk of request) text += chunk;
    const path = request.url ?? "";
    const send = (status: number, body: unknown) =>
      response.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
    if (path === "/token") {
      const fields = Object.fromEntries(new URLSearchParams(text));
      this.tokenRequests.push(fields);
      await delay(10); // so that requests made together overlap
      const reply = this.tokenReply?.() ?? this.#token(fields);
      if (typeof reply === "string") send(200, reply);
      else send(reply.status, reply.body);
    } else if (path === "/revoke") {
      this.revoked.push(new URLSearchParams(text).get("token") ?? "");
      send(this.revokeReply.status, this.revokeReply.body);
    }
  });
  url = "";

  static async start(t: TestContext): Promise<FakeGoogle> {
    const google = new FakeGoogle();
    await new Promise<void>((resolve) => google.#server.listen(0, "127.0.0.1", resolve));
    google.url = `http://127.0.0.1:${(google.#server.address() as AddressInfo).port}`;
    t.after(() => google.stop());
    return google;
  }

  stop(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }

  get mail(): string {
    return `${this.url}/mcp`;
  }

  /** The tokens with which Gmail was asked. */
  get mailTokens(): string[] {
    return this.gmail.calls.map(({ token }) => token);
  }

  /** Lets Gmail refuse all other tokens, the way Google does. */
  acceptMail(accepts: (token: string) => boolean): void {
    this.gmail.calls = [];
    this.gmail.reply = ({ token }) =>
      accepts(token) ? undefined : googleError(401, "ACCESS_TOKEN_EXPIRED", {}, `sekrit ${token}`);
  }

  get hosts(): GoogleHosts {
    return {
      authorize: `${this.url}/authorize`,
      token: `${this.url}/token`,
      revoke: `${this.url}/revoke`,
    };
  }

  #token(fields: Record<string, string>): Reply {
    const refuse = (error: string): Reply => ({
      status: 400,
      body: { error, error_description: JSON.stringify(fields) }, // a careless server that repeats it all
    });
    if (fields.client_id !== CLIENT.id || fields.client_secret !== CLIENT.secret) {
      return refuse("invalid_client");
    }
    const access = { access_token: `${SECRETS.access}-${++this.#count}`, expires_in: this.lifetime };
    if (fields.grant_type === "refresh_token") {
      return fields.refresh_token === SECRETS.refresh
        ? { status: 200, body: access }
        : refuse("invalid_grant");
    }
    const challenge = createHash("sha256")
      .update(fields.code_verifier ?? "")
      .digest("base64url");
    if (fields.code !== SECRETS.code || challenge !== this.challenge) return refuse("invalid_grant");
    return { status: 200, body: { ...access, scope: this.scope, refresh_token: SECRETS.refresh } };
  }

  /** What Google does after the user said yes: the address to which it sends the browser back. */
  approve(address: string, changes: Record<string, string> = {}): string {
    const asked = new URL(address).searchParams;
    this.challenge = asked.get("code_challenge") ?? "";
    const back = new URL(asked.get("redirect_uri") ?? "");
    const answer = { code: SECRETS.code, state: asked.get("state") ?? "", ...changes };
    for (const [name, value] of Object.entries(answer)) if (value) back.searchParams.set(name, value);
    return back.href;
  }
}

export function writeClientFile(folder: string, content?: unknown): string {
  const path = join(folder, "client_secret_123.json");
  const installed = {
    client_id: CLIENT.id,
    client_secret: CLIENT.secret,
    // Not used, because whoever wrote the file could name a server of their own.
    auth_uri: "https://wrong.invalid/auth",
    token_uri: "https://wrong.invalid/token",
  };
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content ?? { installed }));
  return path;
}
