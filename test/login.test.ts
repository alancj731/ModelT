import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Denied, isSecret } from "../src/permissions.ts";
import { Interrupted } from "../src/text.ts";
import { gmailRead, gmailSearch } from "../src/tools/gmail/index.ts";
import { browserCommand, type LoginOptions, login, logout, status } from "../src/tools/gmail/login.ts";
import { GMAIL_SCOPE, GoogleSignIn, SEND_SCOPE, SignInError } from "../src/tools/gmail/sign-in.ts";
import { REAL_SERVER, redirectMail, SEND_PATH, SEND_SERVER } from "./fake-gmail.ts";
import { CLIENT, FakeGoogle, SECRETS, writeClientFile } from "./fake-google.ts";
import { call, FakeOpenAI, text, tools } from "./fake-openai.ts";
import { makeWorkspace, setEnv, temporaryFolder } from "./helpers.ts";

const SAVED = { client: CLIENT, refreshToken: SECRETS.refresh };

function assertNoSecrets(shown: string): void {
  for (const [name, secret] of Object.entries(SECRETS)) {
    assert(!shown.includes(secret) && !shown.includes(encodeURIComponent(secret)), `shows the ${name}`);
  }
}

async function start(t: TestContext) {
  setEnv(t, { GMAIL_ACCESS_TOKEN: undefined });
  const google = await FakeGoogle.start(t);
  const folder = temporaryFolder(t);
  const clock = { now: 1_000_000 };
  const signIn = new GoogleSignIn(join(folder, "data"), { hosts: google.hosts, now: () => clock.now });
  const shown: string[] = [];
  const add = (line: string) => void shown.push(line);
  const ui = { say: add, notice: add };
  return { google, folder, clock, signIn, ui, shown };
}

type Started = Awaited<ReturnType<typeof start>>;

/** Signs in, with `browse` in place of the browser. */
async function tryLogin(
  { folder, signIn, ui }: Started,
  browse: (address: string) => Promise<unknown>,
  options: LoginOptions = {},
) {
  let browsing: Promise<unknown> = Promise.resolve();
  const open = (address: string) => {
    browsing = browse(address);
  };
  try {
    await login(ui, signIn, writeClientFile(folder), { open, ...options });
  } finally {
    await browsing;
  }
}

/** The error of a sign-in that has to fail, without leaving or showing anything. */
async function failedLogin(
  started: Started,
  browse: (address: string) => Promise<unknown>,
  options?: LoginOptions,
): Promise<Error> {
  let failure: unknown;
  await tryLogin(started, browse, options).catch((error) => {
    failure = error;
  });
  assert(failure instanceof Error, "the sign-in did not fail");
  assert(!existsSync(started.signIn.path), "something was saved");
  assertNoSecrets(started.shown.join("\n") + failure.stack);
  return failure;
}

test("signs in with PKCE and saves the client and refresh token", async (t) => {
  const started = await start(t);
  const { google, signIn, shown } = started;
  let page = "";
  let asked = new URLSearchParams();
  let port = "";
  await tryLogin(started, async (address) => {
    asked = new URL(address).searchParams;
    const back = google.approve(address);
    port = new URL(back).port;
    // Other requests are ignored, and do not end the sign-in.
    assert.equal((await fetch(new URL("/favicon.ico?code=x&state=y", back))).status, 404);
    assert.equal((await fetch(new URL("/", back))).status, 404);
    assert.equal((await fetch(back, { method: "POST" })).status, 404);
    const response = await fetch(back);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'");
    page = await response.text();
  });
  assert.match(page, /Signed in/);
  assert.equal(asked.get("scope"), GMAIL_SCOPE);
  assert.equal(asked.get("response_type"), "code");
  assert.equal(asked.get("code_challenge_method"), "S256");
  assert.match(asked.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(google.tokenRequests.length, 1); // the fake checks the verifier against the challenge
  assert.match(google.tokenRequests[0]?.code_verifier ?? "", /^[\w-]{43,128}$/);
  assert.equal(google.tokenRequests[0]?.redirect_uri, asked.get("redirect_uri"));

  assert.deepEqual(signIn.load(), { ...SAVED, scopes: [GMAIL_SCOPE] });
  assert.equal(signIn.canSend(), false);
  assert.equal(statSync(signIn.path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(started.folder, "data")), ["gmail-login.json"]);
  assert(shown.some((line) => line.startsWith(`${google.url}/authorize?`)));
  assertNoSecrets(shown.join("\n") + page);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "still listening");
});

test("signs in again with the saved client, and never with the same state or verifier", async (t) => {
  const started = await start(t);
  const { google, signIn, ui } = started;
  await assert.rejects(
    login(ui, signIn, undefined, { open: () => assert.fail() }),
    /first time.*client\.json/s,
  );
  const states = new Set<string | null>();
  const browse = (address: string) => {
    states.add(new URL(address).searchParams.get("state"));
    return fetch(google.approve(address));
  };
  await tryLogin(started, browse);
  chmodSync(signIn.path, 0o644); // the new file does not take over the old one's mode
  let browsing: Promise<unknown> = Promise.resolve();
  await login(ui, signIn, undefined, {
    open: (address) => {
      browsing = browse(address);
    },
  });
  await browsing;
  assert.equal(states.size, 2);
  assert.notEqual(google.tokenRequests[0]?.code_verifier, google.tokenRequests[1]?.code_verifier);
  assert.equal(statSync(signIn.path).mode & 0o777, 0o600);
});

test("does not use an answer with the wrong state, or repeat it on the page", async (t) => {
  const started = await start(t);
  for (const state of ["<script>alert(1)</script>", ""]) {
    let page = "";
    const error = await failedLogin(started, async (address) => {
      const response = await fetch(started.google.approve(address, { state }));
      assert.equal(response.status, 400);
      page = await response.text();
    });
    assert.match(error.message, /wrong state/);
    assert.match(page, /Sign-in failed/);
    assert.doesNotMatch(page, /script|alert|sekrit/);
  }
  assert.equal(started.google.tokenRequests.length, 0);
});

test("explains a refusal, and a missing permission", async (t) => {
  const started = await start(t);
  const { google } = started;
  const back = (changes: Record<string, string>) => (address: string) =>
    fetch(google.approve(address, changes));
  const refused = await failedLogin(started, back({ code: "", error: "access_denied" }));
  assert.match(refused.message, /Access was refused/);
  const other = await failedLogin(started, back({ error: "<b>odd</b>" }));
  assert.match(other.message, /Google reported an error/);
  assert.equal(google.tokenRequests.length, 0);
  google.scope = "openid";
  assert.match((await failedLogin(started, back({}))).message, /did not grant permission to read Gmail/);
});

test("asks for sending only with --send, and saves what was allowed", async (t) => {
  const started = await start(t);
  const { google, signIn, shown } = started;
  let asked: string | null = "";
  let page = "";
  const browse = async (address: string) => {
    asked = new URL(address).searchParams.get("scope");
    page = await (await fetch(google.approve(address))).text();
  };
  google.scope = `openid ${SEND_SCOPE} ${GMAIL_SCOPE}`;
  await tryLogin(started, browse, { send: true });
  assert.equal(asked, `${GMAIL_SCOPE} ${SEND_SCOPE}`);
  assert.deepEqual(signIn.load()?.scopes, [GMAIL_SCOPE, SEND_SCOPE]);
  assert.equal(signIn.canSend(), true);
  assert.match(page, /write drafts and send email/);

  // Signing in without it turns sending off, even if Google still allows it.
  await tryLogin(started, browse);
  assert.equal(asked, GMAIL_SCOPE);
  assert.equal(signIn.canSend(), false);
  assert.match(shown.join("\n"), /Sending is now off in ModelT, but Google still has.*modelt gmail logout/);
  assert.doesNotMatch(page, /send/);
  assertNoSecrets(shown.join("\n") + page);
});

test("a refused permission leaves the existing sign-in as it was", async (t) => {
  const started = await start(t);
  const { google, signIn, shown } = started;
  const back = (changes: Record<string, string>) => (address: string) =>
    fetch(google.approve(address, changes));
  for (const scopes of [undefined, [GMAIL_SCOPE], [GMAIL_SCOPE, SEND_SCOPE]]) {
    signIn.save({ ...SAVED, refreshToken: "1//earlier", scopes });
    const before = readFileSync(signIn.path, "utf8");
    google.scope = GMAIL_SCOPE; // the box for sending was not ticked
    await assert.rejects(
      tryLogin(started, back({}), { send: true }),
      /did not grant permission to write drafts/,
    );
    google.scope = SEND_SCOPE;
    await assert.rejects(tryLogin(started, back({}), { send: true }), /did not grant permission to read/);
    const denied = back({ code: "", error: "access_denied" });
    await assert.rejects(tryLogin(started, denied, { send: true }), /Access was refused/);
    assert.equal(readFileSync(signIn.path, "utf8"), before);
  }
  assertNoSecrets(shown.join("\n"));
});

test("a damaged list of permissions does not allow sending", async (t) => {
  const { signIn } = await start(t);
  signIn.save(SAVED);
  const saved = JSON.parse(readFileSync(signIn.path, "utf8"));
  for (const scopes of [undefined, null, SEND_SCOPE, [], [1, `${SEND_SCOPE}x`], { 0: SEND_SCOPE }]) {
    writeFileSync(signIn.path, JSON.stringify({ ...saved, scopes }));
    assert(signIn.isSaved());
    assert.equal(signIn.canSend(), false);
  }
});

test("stops when time is up, or on Ctrl-C", async (t) => {
  const started = await start(t);
  let address = "";
  const nothing = async (opened: string) => {
    address = opened;
  };
  const late = await failedLogin(started, nothing, { timeLimit: 30 });
  assert.match(late.message, /not finished within .* minutes/);
  await assert.rejects(fetch(started.google.approve(address)), "still listening");

  const controller = new AbortController();
  const stopped = await failedLogin(started, async () => controller.abort(), { signal: controller.signal });
  assert(stopped instanceof Interrupted);
  assert.match(started.shown.at(-1) ?? "", /^Stopped/);
});

test("problems with Google's answer show no secrets", async (t) => {
  const started = await start(t);
  const { google } = started;
  const browse = (address: string) => fetch(google.approve(address));
  const { access, refresh } = SECRETS;
  const replies: [() => { status: number; body: unknown } | string, RegExp][] = [
    [() => `${access} ${refresh}`, /no usable access token/], // not JSON; the parser would quote it
    [() => ({ status: 500, body: { error: refresh } }), /returned an error \(500\)/],
    [() => ({ status: 400, body: { error: "invalid_grant", error_description: SECRETS.code } }), /try again/],
    [() => ({ status: 401, body: { error: "invalid_client" } }), /does not accept the OAuth client/],
    [
      () => ({
        status: 200,
        body: { scope: GMAIL_SCOPE, access_token: `${access}\n`, refresh_token: refresh },
      }),
      /no usable access token/,
    ],
    [() => ({ status: 200, body: { scope: GMAIL_SCOPE, access_token: access } }), /no refresh token/],
  ];
  for (const [reply, message] of replies) {
    google.tokenReply = reply;
    assert.match((await failedLogin(started, browse)).message, message);
  }
  const unreachable = await failedLogin(started, async (address) => {
    const back = google.approve(address);
    google.stop();
    return fetch(back);
  });
  assert.match(unreachable.message, /could not be reached \(ECONNREFUSED\)/);
});

test("explains what is wrong with a client file", async (t) => {
  const { folder, signIn, ui } = await start(t);
  const secret = { client_id: "x", client_secret: SECRETS.client };
  const cases: [unknown, RegExp][] = [
    [{ web: secret }, /"Web application" client.*Desktop app/],
    [{ type: "service_account", private_key: SECRETS.client }, /service account/],
    [secret, /no "installed" part/],
    [`{"installed": ${SECRETS.client}`, /not a JSON file/],
    ["null", /no "installed" part/],
    [{ installed: { client_secret: SECRETS.client } }, /no client_id/],
  ];
  const open = () => assert.fail("opened the browser");
  for (const [content, message] of cases) {
    await assert.rejects(login(ui, signIn, writeClientFile(folder, content), { open }), (error: Error) => {
      assert(error instanceof SignInError);
      assert.match(error.message, message);
      assertNoSecrets(error.message);
      return true;
    });
  }
  await assert.rejects(login(ui, signIn, join(folder, "none.json"), { open }), /Cannot read the client file/);
});

test("renews an access token a little before it expires", async (t) => {
  const { google, clock, signIn } = await start(t);
  signIn.save(SAVED);
  const first = await signIn.accessToken();
  clock.now += 3_500_000;
  assert.equal(await signIn.accessToken(), first);
  assert.equal(google.tokenRequests.length, 1);
  clock.now += 50_000; // 50 seconds are left
  assert.notEqual(await signIn.accessToken(), first);
  assert.equal(google.tokenRequests.length, 2);
  assert.deepEqual(google.tokenRequests[1], {
    client_id: CLIENT.id,
    client_secret: CLIENT.secret,
    grant_type: "refresh_token",
    refresh_token: SECRETS.refresh,
  });
  assertNoSecrets(readFileSync(signIn.path, "utf8").replace(CLIENT.secret, "").replace(SECRETS.refresh, ""));
});

test("several requests renew once, also when Gmail refuses the token", async (t) => {
  const { google, signIn } = await start(t);
  signIn.save(SAVED);
  await Promise.all([1, 2, 3].map(() => gmailRead("m1", { url: google.mail, signIn })));
  assert.equal(google.tokenRequests.length, 1);

  const [old] = google.mailTokens;
  google.acceptMail((token) => token !== old);
  const out = await Promise.all([1, 2, 3].map(() => gmailRead("m1", { url: google.mail, signIn })));
  assert.match(out[0] ?? "", /hello$/);
  assert.equal(google.tokenRequests.length, 2);
  assert.equal(google.mailTokens.length, 6);

  // If the new one is refused as well, that is the end of it.
  google.acceptMail(() => false);
  await assert.rejects(gmailSearch("q", { url: google.mail, signIn }), /401.*modelt gmail login/);
  assert.equal(google.mailTokens.length, 2);
  assert.equal(google.tokenRequests.length, 3);
});

test("one interrupted request does not spoil the renewal for the others", async (t) => {
  const { google, signIn } = await start(t);
  signIn.save(SAVED);
  const controller = new AbortController();
  const stopped = signIn.accessToken(controller.signal);
  const other = signIn.accessToken();
  controller.abort();
  await assert.rejects(stopped, Interrupted);
  assert.match(await other, /^ya29/);
  assert.equal(google.tokenRequests.length, 1);
  await assert.rejects(signIn.accessToken(controller.signal), Interrupted);
});

test("says to sign in again when Google answers invalid_grant", async (t) => {
  const { google, signIn } = await start(t);
  signIn.save({ ...SAVED, refreshToken: "withdrawn-sekrit" });
  await assert.rejects(gmailSearch("q", { url: google.mail, signIn }), (error: Error) => {
    assert.match(error.message, /run `modelt gmail login` again/);
    assert.doesNotMatch(error.message, /sekrit/);
    return true;
  });
  assert.equal(google.mailTokens.length, 0);
  signIn.save(SAVED); // a login in another terminal is enough
  assert.match(await gmailRead("m1", { url: google.mail, signIn }), /hello$/);
  signIn.forget();
  await assert.rejects(gmailRead("m1", { url: google.mail, signIn }), /not set up/);
});

test("GMAIL_ACCESS_TOKEN wins, and its value is never shown", async (t) => {
  const { google, signIn, ui, shown } = await start(t);
  signIn.save(SAVED);
  setEnv(t, { GMAIL_ACCESS_TOKEN: "from-the-variable" });
  await gmailRead("m1", { url: google.mail, signIn });
  assert.deepEqual(google.mailTokens, ["from-the-variable"]);
  google.acceptMail(() => false);
  await assert.rejects(gmailRead("m1", { url: google.mail, signIn }), /401.*expired/);
  assert.deepEqual(google.mailTokens, ["from-the-variable"]);
  assert.equal(google.tokenRequests.length, 0);
  status(ui, signIn);
  assert.match(shown.join("\n"), /set up with GMAIL_ACCESS_TOKEN.*not used/s);
  assert.doesNotMatch(shown.join("\n"), /from-the-variable/);

  setEnv(t, { GMAIL_ACCESS_TOKEN: "two\nlines" });
  await assert.rejects(gmailRead("m1", { url: google.mail }), (error: Error) => {
    assert.doesNotMatch(error.message, /two|lines/);
    return true;
  });
});

test("contacts nobody before the user has approved", async (t) => {
  const { google, signIn } = await start(t);
  signIn.save(SAVED);
  const { tools: toolbox, ui } = makeWorkspace(t, { signIn });
  redirectMail(t, google.mail);
  ui.answers = ["no", "no"];
  await assert.rejects(toolbox.run("gmail_search", { query: "q" }), Denied);
  await assert.rejects(toolbox.run("gmail_read", { id: "m1" }), Denied);
  assert.equal(google.tokenRequests.length + google.mailTokens.length, 0);
  assert.match(await toolbox.run("gmail_search", { query: "q" }), /id: m1/);
  assert.equal(google.tokenRequests.length, 1);
});

test("says how Gmail is set up", async (t) => {
  const { signIn, ui, shown, google } = await start(t);
  status(ui, signIn);
  assert.match(shown.at(-1) ?? "", /not set up/);
  signIn.save(SAVED);
  status(ui, signIn);
  assert.match(shown.at(-2) ?? "", /set up with a Google sign-in/);
  assert.match(shown.at(-1) ?? "", /Sending is off.*modelt gmail login --send/); // saved by an earlier version
  signIn.save({ ...SAVED, scopes: [GMAIL_SCOPE, SEND_SCOPE] });
  status(ui, signIn);
  assert.match(shown.at(-1) ?? "", /Sending is on/);
  writeFileSync(signIn.path, `{"refreshToken": "${SECRETS.refresh}`);
  status(ui, signIn);
  assert.match(shown.at(-1) ?? "", /damaged/);
  assert.equal(signIn.isSaved(), false);
  assertNoSecrets(shown.join("\n"));
  assert.equal(google.tokenRequests.length, 0);
});

test("logging out withdraws the access and deletes the file", async (t) => {
  const { google, signIn, ui, shown } = await start(t);
  await logout(ui, signIn);
  assert.match(shown.at(-1) ?? "", /no saved Google sign-in/);
  signIn.save(SAVED);
  await logout(ui, signIn);
  assert.deepEqual(google.revoked, [SECRETS.refresh]);
  assert(!existsSync(signIn.path));
  assert.match(shown.at(-1) ?? "", /Google has withdrawn the access/);

  google.revokeReply = { status: 400, body: { error: "invalid_token" } }; // it had expired already
  signIn.save(SAVED);
  await logout(ui, signIn);
  assert.match(shown.at(-1) ?? "", /Google has withdrawn the access/);
  assertNoSecrets(shown.join("\n"));
});

test("logging out deletes the file even when Google does not help", async (t) => {
  const { google, signIn, ui, shown } = await start(t);
  const failed = () => {
    assert(!existsSync(signIn.path));
    assert.match(shown.at(-1) ?? "", /deleted, but.*https:\/\/myaccount\.google\.com\/permissions/);
    assertNoSecrets(shown.join("\n"));
  };
  google.revokeReply = { status: 503, body: "" };
  signIn.save(SAVED);
  await logout(ui, signIn);
  failed();
  google.stop();
  signIn.save(SAVED);
  await logout(ui, signIn);
  failed();
  writeFileSync(signIn.path, "damaged");
  await logout(ui, signIn);
  failed();
});

test("the saved sign-in and the client file are secrets", async (t) => {
  for (const name of ["gmail-login.json", "gmail-login.json.0a1b2c", "client_secret_1-a.json"]) {
    assert(isSecret(`/data/${name}`), name);
  }
  for (const ripgrep of [true, false]) {
    const { project, tools: toolbox, ui } = makeWorkspace(t, { ripgrep });
    // Even if the data folder is in the project, which happens when that is the home folder.
    new GoogleSignIn(project).save(SAVED);
    writeClientFile(project);
    writeFileSync(join(project, "notes.txt"), "sekrit number one");
    assert.match(await toolbox.run("grep", { pattern: "sekrit" }), /^(\.\/)?notes\.txt:1:.*\n?$/);
    assert.equal(ui.asked.length, 0);
    ui.answers = ["no"];
    await assert.rejects(toolbox.run("read_file", { path: "gmail-login.json" }), Denied);
    assert.match(ui.asked[0]?.title ?? "", /may contain secrets/);
  }
});

test("chooses a program to open the browser", () => {
  const none = () => false;
  assert.deepEqual(browserCommand("darwin", "24.0.0", none), ["open"]);
  assert.deepEqual(
    browserCommand("linux", "6.8.0-generic", () => true),
    ["xdg-open"],
  );
  const wsl = "5.15.167.4-microsoft-standard-WSL2";
  assert.deepEqual(
    browserCommand("linux", wsl, () => true),
    ["wslview"],
  );
  assert.deepEqual(
    browserCommand("linux", wsl, (name) => name === "rundll32.exe"),
    ["rundll32.exe", "url.dll,FileProtocolHandler"],
  );
  assert.deepEqual(browserCommand("linux", wsl, none), ["xdg-open"]);
});

/** Runs the real command. A preloaded module sends its requests for Google to the fake. */
async function commandLine(t: TestContext) {
  const google = await FakeGoogle.start(t);
  const model = await FakeOpenAI.start();
  t.after(() => model.close());
  const folder = temporaryFolder(t);
  const project = join(folder, "project");
  const bin = join(folder, "bin");
  mkdirSync(project);
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  // The "browser" only writes down the address it is given.
  const opened = join(folder, "opened");
  for (const name of ["xdg-open", "open"]) {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nprintf %s "$1" > "${opened}.new"\nmv "${opened}.new" "${opened}"\n`,
    );
    chmodSync(join(bin, name), 0o755);
  }
  const preload = join(folder, "fake.mjs");
  writeFileSync(
    preload,
    `const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const to = String(url)
    .replace("https://oauth2.googleapis.com", "${google.url}")
    .replace("${REAL_SERVER}", "${google.mail}")
    .replace("${SEND_SERVER}", "${google.mail}${SEND_PATH}");
  if (!to.startsWith("http://127.0.0.1:")) throw new TypeError("not in a test: " + to);
  return real(to, init);
};
`,
  );
  const config = join(folder, "config.toml");
  writeFileSync(
    config,
    `[providers.fake]\nbase_url = "${model.url}"\n[models.one]\nprovider = "fake"\nid = "model-one"\n`,
  );
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: folder,
    MODELT_CONFIG: config,
    XDG_DATA_HOME: join(folder, "data"),
    NODE_OPTIONS: `--import=${preload}`,
  };
  const run = (args: string[], ...lines: string[]) => {
    const child = spawn(join(import.meta.dirname, "../src/cli.ts"), args, { cwd: project, env });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (data) => {
        out += data;
      });
    }
    child.stdin.end(lines.map((line) => `${line}\n`).join(""));
    const done = new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
    return { child, done };
  };
  const address = async () => {
    while (!existsSync(opened)) await new Promise((resolve) => setTimeout(resolve, 20));
    return readFileSync(opened, "utf8");
  };
  return { google, model, folder, env, run, address };
}

test("the command line: signing in, using Gmail and signing out", { timeout: 60_000 }, async (t) => {
  const { google, model, folder, env, run, address } = await commandLine(t);
  const file = writeClientFile(folder);
  const signingIn = run(["gmail", "login", file]);
  const opened = await address();
  assert(opened.startsWith("https://accounts.google.com/o/oauth2/v2/auth?client_id="));
  await fetch(google.approve(opened));
  const signedIn = await signingIn.done;
  assert.equal(signedIn.code, 0, signedIn.out);
  assert(signedIn.out.includes(opened));
  assert.match((await run(["gmail", "status"]).done).out, /set up with a Google sign-in/);

  model.replies = [
    tools([call("gmail_search", { query: "lunch" })]),
    text("Found it."),
    text("Still there."),
  ];
  const chat = await run([], "find lunch", "y").done;
  assert.match(chat.out, /Search your Gmail.*Found it\./s);
  const names = (request: { tools: { function: { name: string } }[] }) =>
    request.tools.map((tool) => tool.function.name);
  assert(names(model.requests[0]).includes("gmail_search"));
  assert.match(JSON.stringify(model.requests[1].messages), /id: m1/);

  const signedOut = await run(["gmail", "logout"]).done;
  assert.equal(signedOut.code, 0, signedOut.out);
  assert.deepEqual(google.revoked, [SECRETS.refresh]);
  const resumed = await run(["--resume"], "hi").done;
  assert(names(model.requests[2]).includes("gmail_search"), "the session lost its tools");
  model.replies = [text("No mail."), text("Mail.")];
  await run([], "hi").done;
  assert(!names(model.requests[3]).includes("gmail_search"));
  env.GMAIL_ACCESS_TOKEN = "t";
  await run([], "hi").done;
  assert(names(model.requests[4]).includes("gmail_search"));

  const sessions = join(folder, "data/modelt/sessions");
  const saved = readdirSync(sessions).map((name) => readFileSync(join(sessions, name), "utf8"));
  const outputs = [signedIn, chat, signedOut, resumed].map(({ out }) => out);
  assertNoSecrets([...outputs, ...saved, JSON.stringify(model.requests)].join("\n"));
});

test("the command line: turning sending on, using it and turning it off", { timeout: 60_000 }, async (t) => {
  const { google, model, folder, run, address } = await commandLine(t);
  const signIn = async (...args: string[]) => {
    const signingIn = run(["gmail", "login", ...args]);
    await fetch(google.approve(await address()));
    rmSync(join(folder, "opened"));
    const { code, out } = await signingIn.done;
    assert.equal(code, 0, out);
    return out;
  };
  google.scope = `${GMAIL_SCOPE} ${SEND_SCOPE}`;
  const on = await signIn("--send", writeClientFile(folder));
  assert.match(on, /write drafts and send email/);
  assert.match((await run(["gmail", "status"]).done).out, /Sending is on/);

  const mail = { to: "ann@example.com", subject: "Lunch", body: "At noon?" };
  model.replies = [tools([call("gmail_send", mail)]), text("Done.")];
  const chat = await run([], "write to Ann", "y").done;
  assert.match(
    chat.out,
    /SEND this email now.*To: ann@example\.com.*\| At noon\?.*Sent\. Message id.*Done\./s,
  );
  assert.deepEqual(google.gmail.calls[0]?.args, { ...mail, to: [mail.to] });
  const names = (request: { tools: { function: { name: string } }[] }) =>
    request.tools.map((tool) => tool.function.name);
  assert.deepEqual(names(model.requests[0]).slice(-2), ["gmail_send", "gmail_draft"]);

  const off = await signIn();
  assert.match(off, /Sending is now off/);
  assert.match((await run(["gmail", "status"]).done).out, /Sending is off/);
  model.replies = [tools([call("gmail_send", mail)]), text("It is off."), text("New.")];
  const resumed = await run(["--resume"], "again", "y").done;
  assert.match(resumed.out, /Sending is not turned on/);
  assert.equal(google.gmail.calls.length, 1);
  await run([], "hi").done;
  assert(!names(model.requests.at(-1)).includes("gmail_send"));
  assertNoSecrets([on, chat.out, off, resumed.out, JSON.stringify(model.requests)].join("\n"));
});

test("the command line: Ctrl-C and wrong arguments", { timeout: 60_000 }, async (t) => {
  const { folder, run, address } = await commandLine(t);
  const signingIn = run(["gmail", "login", writeClientFile(folder)]);
  await address();
  signingIn.child.kill("SIGINT");
  const stopped = await signingIn.done;
  assert.equal(stopped.code, 130, stopped.out);
  assert.match(stopped.out, /Stopped\. The sign-in was not finished/);
  const cases: [string[], number, RegExp][] = [
    [["gmail"], 2, /gmail needs one of: login, status, logout/],
    [["gmail", "fly"], 2, /Unknown command: gmail fly.*modelt gmail login/s],
    [["gmail", "login", "a", "b"], 2, /at most one file/],
    [["gmail", "status", "now"], 2, /takes no arguments/],
    [["gmail", "logout", "now"], 2, /takes no arguments/],
    [["gmail", "status", "--send"], 2, /--send only belongs to gmail login/],
    [["--send"], 2, /--send only belongs to gmail login/],
    [["gmail", "login"], 1, /The first time/],
    [["gmail", "login", "none.json"], 1, /Cannot read the client file/],
  ];
  for (const [args, code, message] of cases) {
    const result = await run(args).done;
    assert.equal(result.code, code, result.out);
    assert.match(result.out, message);
  }
});
