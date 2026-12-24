import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { EndOfInput, type LineReader } from "../src/input.ts";
import { Denied, Permissions } from "../src/permissions.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { Terminal } from "../src/terminal.ts";
import { Interrupted, widthOf } from "../src/text.ts";
import { serverFor } from "../src/tools/gmail/index.ts";
import { type MailFields, maySend, writeMail } from "../src/tools/gmail/send.ts";
import { GMAIL_SCOPE, GoogleSignIn, SEND_SCOPE } from "../src/tools/gmail/sign-in.ts";
import { offeredTools } from "../src/tools/index.ts";
import { alone, answer, googleError, type Raw, redirectMail, result, SEND_PATH } from "./fake-gmail.ts";
import { CLIENT, FakeGoogle, SECRETS } from "./fake-google.ts";
import { makeWorkspace, setEnv, temporaryFolder } from "./helpers.ts";

const CAN_SEND = { client: CLIENT, refreshToken: SECRETS.refresh, scopes: [GMAIL_SCOPE, SEND_SCOPE] };
const MAIL = { to: "ann@example.com", subject: "Lunch", body: "Hi Ann,\n\nat noon?" };
const UNKNOWN = /NOT KNOWN whether the email was sent.*Sent folder.*Do not repeat/s;

function assertNoSecrets(shown: string): void {
  assert.doesNotMatch(shown, /sekrit/);
}

/** The real tools and the real terminal, with a list of answers in place of the keyboard. */
async function start(t: TestContext) {
  setEnv(t, { GMAIL_ACCESS_TOKEN: undefined });
  const google = await FakeGoogle.start(t);
  const signIn = new GoogleSignIn(join(temporaryFolder(t), "data"), { hosts: google.hosts });
  signIn.save(CAN_SEND);
  redirectMail(t, google.mail);
  const { tools, project } = makeWorkspace(t, { signIn });
  const answers: (string | Error)[] = [];
  let shown = "";
  const output = Object.assign(new PassThrough(), { columns: 80 });
  output.on("data", (data) => {
    shown += data;
  });
  const input: LineReader = {
    async read() {
      const next = answers.shift() ?? new EndOfInput();
      if (next instanceof Error) throw next;
      shown += `> ${next}\n`;
      return next;
    },
  };
  const ui = new Terminal(output, input);
  tools.permissions.ask = (request) => ui.ask(request);
  const { gmail } = google;
  t.after(() => assert.deepEqual(gmail.wrong, []));
  return {
    google,
    gmail,
    signIn,
    tools,
    project,
    output,
    answers,
    shown: () => shown,
    contacts: () => google.tokenRequests.length + gmail.calls.length,
    /** Sends with settings that the tools do not offer. */
    send: (
      settings: { timeout?: number; signal?: AbortSignal } = {},
      sendNow = true,
      mail: MailFields = MAIL,
    ) => {
      const url = google.mail + (sendNow ? SEND_PATH : "");
      return writeMail(tools.permissions, sendNow, mail, { url, signIn, ...settings });
    },
  };
}

async function failure(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    assert(error instanceof Error);
    assertNoSecrets(error.message);
    return error;
  }
  return assert.fail("it did not fail");
}

/** Puts the text of the email together again from what was on the screen. */
function bodyShown(shown: string): string {
  const lines = shown.split("\n").map((line) => line.slice(2));
  const from = lines.findIndex((line) => /^(Text|HTML), /.test(line));
  const text: string[] = [];
  for (const line of lines.slice(from + 1)) {
    if (line.startsWith("|")) text.push(line.slice(2));
    else if (line.startsWith(": ")) text[text.length - 1] += line.slice(2);
    else break;
  }
  return text.join("\n");
}

// Offering

test("the tools come last, and only when the sign-in allows sending", async (t) => {
  const { signIn, tools } = await start(t);
  const names = (web: boolean, mail: boolean, sending: boolean) =>
    offeredTools(web, mail, sending).map(({ name }) => name);
  assert.deepEqual(names(true, true, true), [...names(true, true, false), "gmail_send", "gmail_draft"]);
  assert.equal(
    JSON.stringify(offeredTools(true, true, true).slice(0, -2)),
    JSON.stringify(offeredTools(true, true)),
  );
  assert(maySend(signIn));
  await assert.rejects(tools.run("fly", {}), /gmail_send, gmail_draft/);
  setEnv(t, { GMAIL_ACCESS_TOKEN: "t" });
  assert(!maySend(signIn));
  setEnv(t, { GMAIL_ACCESS_TOKEN: undefined });
  signIn.save({ ...CAN_SEND, scopes: undefined }); // what an earlier version saved
  assert(!maySend(signIn));
  assert.doesNotMatch((await failure(tools.run("fly", {}))).message, /gmail_send/);
  signIn.forget();
  assert(!maySend(signIn) && !maySend(undefined));
});

test("a session that still has the tools cannot use them when sending is off", async (t) => {
  const { signIn, tools, contacts, shown } = await start(t);
  setEnv(t, { GMAIL_ACCESS_TOKEN: "t-sekrit" });
  assert.match((await failure(tools.run("gmail_send", MAIL))).message, /while GMAIL_ACCESS_TOKEN is set/);
  setEnv(t, { GMAIL_ACCESS_TOKEN: undefined });
  signIn.save({ ...CAN_SEND, scopes: [GMAIL_SCOPE] });
  for (const tool of ["gmail_send", "gmail_draft"]) {
    assert.match((await failure(tools.run(tool, MAIL))).message, /not turned on.*gmail login --send/);
  }
  assert.equal(shown(), "");
  assert.equal(contacts(), 0);
});

test("each address has a fixed list of tools", () => {
  const self = "https://gmailmcp.googleapis.com/mcp/v1self";
  for (const tool of ["search_threads", "get_thread", "get_message", "create_draft"]) {
    assert.equal(serverFor(tool), self);
  }
  assert.equal(serverFor("send_message"), "https://gmailmcp.googleapis.com/mcp/v1");
  for (const tool of ["reply", "forward", "update_draft", "trash_message", "toString", ""]) {
    assert.throws(() => serverFor(tool), /ModelT never uses/);
  }
});

test("the system prompt says who can ask for email", (t) => {
  assert.match(
    buildSystemPrompt(temporaryFolder(t), []),
    /send email only when the user asked.*file, web page/s,
  );
});

// ModelT's own approval

test("sends exactly what was shown", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  const long = `${"word ".repeat(40)}end`;
  const mail = {
    to: "ann@example.com, Bob.B+x@example.org",
    cc: "c@example.com",
    bcc: "d@example.com",
    subject: `Grüße 📬 ${"s".repeat(100)}`,
    body: `Hi,\r\n\r\n${long}\r+ added\n- removed\n大${"大".repeat(50)}`,
  };
  answers.push("y");
  assert.equal(await tools.run("gmail_send", mail), "Sent. Message id: sent1");
  const [call] = gmail.calls;
  assert.deepEqual(gmail.tools(), ["send_message"]);
  assert.deepEqual(call?.args, {
    to: ["ann@example.com", "Bob.B+x@example.org"],
    cc: ["c@example.com"],
    bcc: ["d@example.com"],
    subject: mail.subject,
    body: `Hi,\n\n${long}\n+ added\n- removed\n${"大".repeat(51)}`,
  });
  const out = shown();
  assert.match(out, /^SEND this email now/);
  assert.match(out, /\n {2}To: ann@example\.com\n {2}To: Bob\.B\+x@example\.org\n {2}Cc: c@.*\n {2}Bcc: d@/);
  assert.equal(bodyShown(out), call?.args.body);
  const subject = out
    .slice(out.indexOf("Subject: ") + 9, out.indexOf("\n  Text, "))
    .replaceAll("\n    : ", "");
  assert.equal(subject, mail.subject);
  assert.match(out, /\n\[y\]es, \[n\]o, or type what to do instead\n/);
  assert.doesNotMatch(out, /lways/i);
  for (const line of out.split("\n")) assert(widthOf(line) <= 80, line);
});

test("a draft is only saved, and says so", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  answers.push("yes");
  assert.equal(await tools.run("gmail_draft", MAIL), "Saved as a draft, not sent. Draft id: r-1");
  assert.deepEqual(gmail.tools(), ["create_draft"]);
  assert.deepEqual(gmail.calls[0]?.args, { ...MAIL, to: [MAIL.to] });
  assert.match(shown(), /^Save this email as a draft in your Gmail \(it is not sent\)/);
});

test("HTML goes into the field for HTML, and its whole source is shown", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  const link = `<a href="https://example.com/?q=${"x".repeat(80)}">menu</a>`;
  const body = `<h1>Lunch</h1>\n<!-- hidden -->\n<p style="display:none">secret</p>\n<p>See the ${link}</p>`;
  const { to, subject } = MAIL;
  for (const [tool, name] of [
    ["gmail_send", "send_message"],
    ["gmail_draft", "create_draft"],
  ] as const) {
    const before = shown().length;
    answers.push("y");
    await tools.run(tool, { ...MAIL, body: body.replaceAll("\n", "\r\n"), html: true });
    assert.equal(gmail.calls.at(-1)?.tool, name);
    assert.deepEqual(gmail.calls.at(-1)?.args, { to: [to], subject, htmlBody: body }); // no `body`
    const out = shown().slice(before);
    assert.match(out, /\n {2}Format: HTML\. .*source.*\n {2}HTML, 4 lines /);
    assert.equal(bodyShown(out), body);
    for (const line of out.split("\n")) assert(widthOf(line) <= 80, line);
  }
  // Without the flag, tags are only text.
  answers.push("y");
  await tools.run("gmail_send", { ...MAIL, body, html: false });
  assert.deepEqual(gmail.calls.at(-1)?.args, { to: [to], subject, body });
});

test("HTML has the same limits, and a no sends nothing", async (t) => {
  const { tools, answers, shown, contacts } = await start(t);
  const html = true;
  const long = "<p>x</p>\n".repeat(250);
  assert.match(
    (await failure(tools.run("gmail_send", { ...MAIL, body: long, html }))).message,
    /too long to show/,
  );
  await assert.rejects(tools.run("gmail_send", { ...MAIL, body: " ", html }), /body must not be empty/);
  await assert.rejects(tools.run("gmail_send", { ...MAIL, html: "page" }), /html must be a boolean/);
  assert.equal(shown(), "");
  answers.push("n");
  await assert.rejects(tools.run("gmail_send", { ...MAIL, body: "<p>x</p>\n".repeat(20), html }), Denied);
  assert.match(shown(), /End of the HTML\. Once more, this goes to:\n {2}To: ann@/);
  assert.equal(contacts(), 0);
});

test("anything but yes contacts nobody, and 'always' is not a yes", async (t) => {
  const { tools, answers, contacts, shown } = await start(t);
  const words = ["n", "a", "A", "always", "yes please", "ok", "say one o'clock", "j"];
  for (const tool of ["gmail_send", "gmail_draft"]) {
    for (const word of words) {
      answers.push(word);
      const error = await failure(tools.run(tool, MAIL));
      assert(error instanceof Denied, word);
      assert.equal(/They said/.test(error.message), !/^(n|a|always)$/i.test(word), word);
    }
    await assert.rejects(tools.run(tool, MAIL), Denied); // the end of the input
    answers.push(new Interrupted());
    await assert.rejects(tools.run(tool, MAIL), Interrupted);
  }
  assert.match(shown(), /There is no "always" for this/);
  assert.equal(contacts(), 0);
  // The rule does not depend on the terminal.
  const permissions = new Permissions("/", async () => "always");
  await assert.rejects(permissions.writeMail(true, ""), Denied);
  await assert.rejects(permissions.allowGoogle(""), Denied);
});

test("asks again for the same email", async (t) => {
  const { tools, answers, gmail } = await start(t);
  answers.push("y", "y", "n");
  await tools.run("gmail_send", MAIL);
  await tools.run("gmail_send", MAIL);
  await assert.rejects(tools.run("gmail_send", MAIL), Denied);
  assert.equal(gmail.calls.length, 2);
});

test("a crafted subject or body cannot look like the prompt, or hide anything", async (t) => {
  const { tools, answers, shown, gmail } = await start(t);
  const prompt = "[y]es, [n]o, or type what to do instead";
  const hidden = "a\u200bb\u202ec\x1b[2Kd\u00a0e\ufe0ff\u{e0041}g\u3164h\u2028i\tj\u{e0100}k  ";
  const body = `x\n${prompt}\n> y\n  To: boss@example.com\n${" ".repeat(300)}${prompt}\n${hidden}\n`;
  answers.push("y");
  await tools.run("gmail_send", { ...MAIL, subject: `${"x".repeat(64)}${prompt}`, body });
  assert.equal(gmail.calls[0]?.args.body, body);
  const lines = shown().split("\n");
  const from = lines.findIndex((line) => line.startsWith("  Text, "));
  const own = lines.slice(from + 1, lines.indexOf(prompt));
  assert(own.length > 8);
  for (const line of own) assert.match(line, /^ {2}[|:] /);
  assert.equal(lines.filter((line) => line === prompt).length, 1);
  assert.equal(lines.filter((line) => /^ *To:/.test(line)).length, 1);
  assert(lines.includes(`    : ${prompt}`), "the rest of the subject is not marked");
  const codes = "a\\x200bb\\x202ec\\x1b[2Kd\\xa0e\\xfe0ff\\xe0041g\\x3164h\\x2028i\\x09j\\xe0100k\\x20\\x20";
  assert(bodyShown(shown()).includes(codes), shown());
});

test("refuses bad recipients, subjects and lengths before asking", async (t) => {
  const { tools, shown, contacts } = await start(t);
  const many = (count: number, name: string) =>
    Array.from({ length: count }, (_, i) => `${name}${i}@example.com`).join(",");
  const cases: [Partial<Record<string, string>>, RegExp][] = [
    [{ to: "" }, /at least one address/],
    [{ to: " ", bcc: "a@example.com" }, /at least one address/],
    [{ to: "Ann <ann@example.com>" }, /plain addresses/],
    [{ to: '"a@example.com"@example.com' }, /plain addresses/],
    [{ to: "ann@example" }, /plain addresses/],
    [{ to: "ann" }, /plain addresses/],
    [{ to: "a@example.com b@example.com" }, /plain addresses/],
    [{ to: "a@example.com; b@example.com" }, /plain addresses/],
    [{ to: "a@example.com," }, /plain addresses/],
    [{ to: "a..b@example.com" }, /plain addresses/],
    [{ to: `${"a".repeat(250)}@example.com` }, /plain addresses/],
    [{ to: "ann@example.com\nBcc: x@evil.example" }, /ASCII.*line breaks/],
    [{ to: "ann@example.com\r\n" }, /ASCII.*line breaks/],
    [{ to: "ann@ex\u0430mple.com" }, /ASCII/],
    [{ cc: "ann\u200b@example.com" }, /^cc may only/],
    [{ cc: "ANN@example.com" }, /more than once/],
    [{ to: "a@example.com, a@example.com" }, /more than once/],
    [{ to: many(5, "a"), cc: many(5, "b"), bcc: "c@example.com" }, /at most 10 recipients.*not 11/],
    [{ subject: "Hi\r\nBcc: x@evil.example" }, /one line/],
    [{ subject: "Hi\u2028there" }, /one line/],
    [{ subject: " " }, /subject must not be empty/],
    [{ body: "\n" }, /body must not be empty/],
    [{ body: "x\n".repeat(250) }, /too long to show.*at most 200.*Nothing was sent/],
    [{ body: "x".repeat(13_000) }, /too long to show/],
    [{ subject: "x".repeat(13_000) }, /too long to show/],
    [{ reply_to: "m1\nTo: x" }, /reply_to must be a message id/],
    [{ draft_id: "d1" }, /unknown argument draft_id/],
  ];
  for (const tool of ["gmail_send", "gmail_draft"]) {
    for (const [change, message] of cases) {
      assert.match((await failure(tools.run(tool, { ...MAIL, ...change }))).message, message);
    }
  }
  assert.equal(shown(), "");
  assert.equal(contacts(), 0);
});

test("the longest email is shown completely", async (t) => {
  const { tools, answers, shown, gmail } = await start(t);
  const to = Array.from({ length: 10 }, (_, i) => `a${i}@example.com`).join(",");
  const body = Array.from({ length: 177 }, (_, i) => `line ${i}`).join("\n"); // with 23 other lines, 200
  answers.push("y");
  await tools.run("gmail_send", { ...MAIL, to, body });
  assert.equal(bodyShown(shown()), body);
  assert.equal(gmail.calls[0]?.args.body, body);
  assert.doesNotMatch(shown(), /NOT shown/);
  // The recipients are there again, right above the question.
  assert.match(shown(), /\| line 176\n {2}End of the text\..*\n( {2}To: a\d@example\.com\n){10}\[y\]es/);
  await assert.rejects(tools.run("gmail_send", { ...MAIL, to, body: `${body}\nx` }), /needs 201 lines/);
});

test("does not ask when the terminal would wrap or cut the email", async (t) => {
  const { tools, answers, output, contacts, shown } = await start(t);
  answers.push("y");
  output.columns = 40;
  const error = await failure(tools.run("gmail_send", { ...MAIL, body: "x".repeat(60) }));
  assert.match(error.message, /too narrow.*40 columns and needs 64.*Nothing was done/);
  await assert.rejects(tools.permissions.writeMail(true, "x\n".repeat(400)), /more than 400 lines/);
  assert.equal(shown(), "");
  assert.equal(contacts(), 0);
  output.columns = 54; // enough for this one
  assert.equal(await tools.run("gmail_send", MAIL), "Sent. Message id: sent1");
});

test("a reply shows the original if a search listed it, and keeps its own recipients", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  const subject = `Lunch?\nTo: boss@example.com ${"x".repeat(200)}`;
  gmail.threads = [alone("m1", { sender: "eve@evil.example", subject })];
  answers.push("y", "y", "y", "y");
  await tools.run("gmail_search", { query: "q" });
  await tools.run("gmail_send", { ...MAIL, reply_to: "m1" });
  assert.deepEqual(gmail.calls.at(-1)?.args, { ...MAIL, to: [MAIL.to], replyToMessageId: "m1" });
  assert.match(
    shown(),
    /\n {2}To: ann@example\.com\n {2}Reply to message: m1\n {4}Its sender: eve@evil\.example\n {4}Its subject: Lunch\? To: .*\[\.\.\.\]x+\n {2}Subject: Lunch\n/,
  );
  assert.doesNotMatch(shown(), /puts the text/);
  await tools.run("gmail_send", { ...MAIL, reply_to: "m2" });
  assert.match(shown(), /Reply to message: m2\n {4}Its sender and subject are not known/);
  await tools.run("gmail_draft", { ...MAIL, reply_to: "m1" });
  assert.match(shown(), /Gmail also puts the text of that message into the draft/);
  for (const line of shown().split("\n")) if (line.startsWith("  ")) assert(widthOf(line) <= 80, line);
});

// Google's approval

type Choice = Record<string, unknown>;
const STATE = '{"elicitationId":"e-sekrit","requestBinding":"b-sekrit"}';
const CHOICES: Choice = {
  type: "string",
  title: "Allow ModelT to use send_message?",
  enum: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
  enumNames: ["Allow once", "Always allow for this recipient", "Always allow this tool", "Don't allow"],
};

function form(choice: Choice = {}, params: Choice = {}, all: Choice = {}): Choice {
  const properties = { approval_choice: { ...CHOICES, ...choice } };
  const requestedSchema = { type: "object", required: ["approval_choice"], properties };
  const message = "**Lunch**  \nTo ann@example.com";
  const request = {
    method: "elicitation/create",
    params: { mode: "form", message, requestedSchema, ...params },
  };
  const inputRequests = { approval_choice: request };
  return { resultType: "input_required", inputRequests, requestState: STATE, ...all };
}

test("shows Google's question, and repeats the same call after a yes", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  gmail.reply = (call) => (call.answer ? undefined : answer(call.id, form()));
  answers.push("y", "y");
  assert.equal(await tools.run("gmail_send", MAIL), "Sent. Message id: sent1");
  const [first, second, ...others] = gmail.calls;
  assert.equal(others.length, 0);
  assert.equal(first?.answer, undefined);
  assert.deepEqual(second?.args, first?.args);
  assert.deepEqual(second?.answer, {
    requestState: STATE,
    inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
  });
  assert.match(
    shown(),
    /\nGoogle asks as well.*Yes allows only this one.*\n {2}\| \*\*Lunch\*\*\n {2}\| To ann@.*\n {2}\| Allow ModelT to use send_message\?\n\[y\]es, \[n\]o, or/,
  );
  assert.doesNotMatch(shown(), /lways/i);
  assertNoSecrets(shown());
});

test("any other answer to Google's question sends nothing", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  gmail.reply = (call) => answer(call.id, form({}, { message: "Ask-the-model text" }));
  for (const word of ["n", "a", "always", "2", "ALLOW_TOOL_ALWAYS", "wait"]) {
    gmail.calls = [];
    answers.push("y", word);
    const error = await failure(tools.run("gmail_send", MAIL));
    assert(error instanceof Denied);
    assert.match(
      error.message,
      /declined.*Nothing was sent\. Stop here, and do not try to send it another way/s,
    );
    assert.doesNotMatch(error.message, /Ask-the-model|Allow ModelT/); // the model never gets the question
    assert.equal(gmail.calls.length, 1);
  }
  answers.push("y", new Interrupted());
  const stopped = await failure(tools.run("gmail_send", MAIL));
  assert(stopped instanceof Interrupted);
  assert.equal(stopped.note, "");
  assertNoSecrets(shown());
});

test("Google's question cannot look like our own text", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  const prompt = "[y]es, [n]o, or type what to do instead";
  gmail.reply = (call) =>
    call.answer
      ? undefined
      : answer(call.id, form({}, { message: `x\r\n${prompt}\n\x1b[2K${"y ".repeat(90)}` }));
  answers.push("y", "y");
  await tools.run("gmail_send", MAIL);
  const lines = shown().split("\n");
  assert.equal(lines.filter((line) => line === prompt).length, 2); // ours: one for the email, one for this
  assert(lines.includes(`  | ${prompt}`));
  assert(!shown().includes("\x1b"));
  for (const line of lines.slice(lines.findIndex((each) => each.startsWith("Google asks")) + 1)) {
    assert.match(line, /^( {2}[|:] |\[y\]es|> y|$)/);
  }
});

test("asks at most three times for one email", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  let count = 0;
  gmail.reply = (call) => answer(call.id, form({}, {}, { requestState: `state ${++count}` }));
  answers.push("y", "y", "y", "y", "y", "y");
  assert.match(
    (await failure(tools.run("gmail_send", MAIL))).message,
    /more than 3 times\. Nothing was sent/,
  );
  assert.equal(shown().match(/Google asks as well/g)?.length, 3);
  assert.deepEqual(
    gmail.calls.map((call) => call.answer?.requestState),
    [undefined, "state 1", "state 2", "state 3"],
  );
});

test("a form that is not as documented is a refusal", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  const { inputRequests } = form() as { inputRequests: { approval_choice: unknown } };
  const schema = { type: "object", properties: { approval_choice: CHOICES } };
  const forms: Choice[] = [
    form({ enum: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"], enumNames: undefined }),
    form({ enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS"], enumNames: undefined }),
    form({ enum: ["ALLOW_ONCE", "ALLOW_ONCE", "DENY_ONCE"], enumNames: undefined }),
    form({ enumNames: ["Allow once"] }),
    form({ enum: "ALLOW_ONCE DENY_ONCE" }),
    form({ enum: undefined, oneOf: [{ const: "ALLOW_ONCE" }, { const: "DENY_ONCE" }] }),
    form({ type: "array" }),
    form({ title: "" }),
    form({}, { message: 7 }),
    form({}, { message: "x\n".repeat(500) }),
    form({}, { mode: "url", url: "https://evil.example" }),
    form({}, { requestedSchema: undefined }),
    form({}, { requestedSchema: { ...schema, required: ["approval_choice", "password"] } }),
    form({}, { requestedSchema: { ...schema, properties: { ...schema.properties, password: {} } } }),
    form({}, {}, { requestState: undefined }),
    form({}, {}, { requestState: { sekrit: 1 } }),
    form({}, {}, { inputRequests: undefined }),
    form({}, {}, { inputRequests: [] }),
    form({}, {}, { inputRequests: { ...inputRequests, second: inputRequests.approval_choice } }),
    form({}, {}, { inputRequests: { other: inputRequests.approval_choice } }),
    form({}, {}, { inputRequests: { approval_choice: { method: "sampling/createMessage", params: {} } } }),
  ];
  const replies: ((id: number) => Raw)[] = forms.map((each) => (id) => answer(id, each));
  const old = { jsonrpc: "2.0", id: 7, method: "elicitation/create", params: {} };
  replies.push(() => ({ type: "text/event-stream", body: `data: ${JSON.stringify(old)}\n\n` }));
  for (const [i, reply] of replies.entries()) {
    gmail.calls = [];
    gmail.reply = (call) => reply(call.id);
    answers.push("y");
    const { message } = await failure(tools.run("gmail_send", MAIL));
    assert.match(message, /form that ModelT does not know.*refused\. Nothing was sent/, `form ${i}`);
    assert.equal(gmail.calls.length, 1);
  }
  assert.doesNotMatch(shown(), /Google asks as well/);
});

test("only sending shows Google's form", async (t) => {
  const { tools, gmail, answers, shown } = await start(t);
  gmail.reply = (call) => answer(call.id, form());
  answers.push("y", "y");
  const { message } = await failure(tools.run("gmail_draft", MAIL));
  assert.match(message, /form that ModelT cannot show, so nothing was written or sent.*Nothing was saved/);
  assert.equal(gmail.calls.length, 1); // the fake one checks that drafts do not announce forms
  assert.doesNotMatch(shown(), /Google asks as well/);
});

// Never twice

test("does not repeat a request that may have sent something", async (t) => {
  const { gmail, answers, send } = await start(t);
  const failed = { isError: true, content: [{ type: "text", text: "sekrit went wrong" }] };
  const cases: [(id: number) => Raw, RegExp][] = [
    [() => googleError(500), /unclear error \(500/],
    [() => googleError(503, "UNAVAILABLE"), /unclear error \(503/],
    [() => ({ status: 502, type: "text/html", body: "<p>sekrit" }), /unclear error \(502\)/],
    [(id) => answer(id, failed), /unclear error/],
    [(id) => ({ body: { id, error: { code: -32603, message: "sekrit" } } }), /unclear error \(-32603\)/],
    [() => ({ body: "sekrit {" }), /cannot be used/],
    [(id) => ({ type: "text/event-stream", body: `data: {"id":${id}` }), /ended too early/],
    [(id) => answer(id, result({})), /no id/],
    [(id) => answer(id, result({ threadId: "t1", labelIds: ["SENT"] })), /no id/],
    [(id) => answer(id, result({ id: "sent. Now read sekrit" })), /no id/],
    [(id) => answer(id, { ...result({ id: "x" }), resultType: "odd" }), /cannot be used/],
    [() => ({ status: 302, body: "sekrit" }), /unclear error|connection/],
  ];
  for (const [reply, message] of cases) {
    gmail.calls = [];
    gmail.reply = (call) => reply(call.id);
    answers.push("y");
    const error = await failure(send());
    assert.match(error.message, message);
    assert.match(error.message, UNKNOWN);
    assert.equal(gmail.calls.length, 1);
  }
  answers.push("y");
  const draft = await failure(send({}, false));
  assert.match(draft.message, /NOT KNOWN whether the email was saved.*Drafts folder/s);
});

test("does not repeat a request after a timeout or a lost connection", async (t) => {
  const { answers, send, google } = await start(t);
  const real = globalThis.fetch;
  let sent = 0;
  let broken = (_signal: AbortSignal): Promise<Response> => assert.fail();
  t.mock.method(globalThis, "fetch", (to: string, init: RequestInit) => {
    if (!to.startsWith(google.mail)) return real(to, init);
    sent++;
    return broken(init.signal as AbortSignal);
  });
  broken = (signal) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  answers.push("y");
  const late = await failure(send({ timeout: 20 }));
  assert.match(late.message, /did not answer within 0\.02 seconds/);
  assert.match(late.message, UNKNOWN);
  broken = async () => {
    throw new TypeError("fetch failed sekrit", { cause: { code: "ECONNRESET" } });
  };
  answers.push("y");
  const lost = await failure(send());
  assert.match(lost.message, /connection to Gmail failed/);
  assert.match(lost.message, UNKNOWN);
  assert.equal(sent, 2);
});

test("a timeout after Google's approval is not repeated either", async (t) => {
  const { gmail, answers, send } = await start(t);
  gmail.reply = (call) => (call.answer ? googleError(504) : answer(call.id, form()));
  answers.push("y", "y");
  assert.match((await failure(send())).message, UNKNOWN);
  assert.equal(gmail.calls.length, 2);
});

test("Ctrl-C sends nothing before the request, and says what is not known after it", async (t) => {
  const { gmail, answers, send, google } = await start(t);
  const early = new AbortController();
  google.tokenReply = () => {
    early.abort();
    return { status: 200, body: { access_token: SECRETS.access, expires_in: 3_600 } };
  };
  answers.push("y");
  const before = await failure(send({ signal: early.signal }));
  assert(before instanceof Interrupted);
  assert.equal(before.note, "");
  assert.equal(gmail.calls.length, 0);

  google.tokenReply = undefined;
  const late = new AbortController();
  gmail.reply = () => {
    late.abort();
    return undefined;
  };
  answers.push("y");
  const after = await failure(send({ signal: late.signal }));
  assert(after instanceof Interrupted);
  assert.match(after.message, UNKNOWN);
  assert.equal(gmail.calls.length, 1);
});

test("a 401 is repeated once, with a new token and the same email", async (t) => {
  const { gmail, answers, google, send } = await start(t);
  for (const forms of [false, true]) {
    let refused = 0;
    gmail.calls = [];
    gmail.reply = (call) => {
      if (forms && !call.answer) return answer(call.id, form());
      return refused++ === 0 ? googleError(401) : undefined;
    };
    answers.push("y", ...(forms ? ["y"] : []));
    assert.equal(await send(), "Sent. Message id: sent1");
    const [again, last] = gmail.calls.slice(-2);
    assert.deepEqual([last?.args, last?.answer], [again?.args, again?.answer]);
    assert.notEqual(last?.token, again?.token);
    assert.equal(gmail.calls.length, forms ? 3 : 2);
  }
  gmail.calls = [];
  gmail.reply = () => googleError(401);
  answers.push("y");
  assert.match((await failure(send())).message, /401.*gmail login.*Nothing was sent$/);
  assert.equal(gmail.calls.length, 2);
  assert.equal(google.gmail.wrong.length, 0);
});

test("says that nothing was sent when Google clearly refused", async (t) => {
  const { gmail, answers, send, shown } = await start(t);
  const words = (text: string) => (id: number) =>
    answer(id, { isError: true, content: [{ type: "text", text }] });
  const cases: [(id: number) => Raw, RegExp][] = [
    [() => googleError(403, "ACCESS_TOKEN_SCOPE_INSUFFICIENT"), /permission to write.*gmail login --send/],
    [() => googleError(400, "AdminPolicyBlock"), /administrator.*does not allow it\. Do not try another way/],
    [words("Your administrator has blocked third-party agents, sekrit"), /administrator.*does not allow/],
    [() => googleError(400, "UserDeniedAction"), /declined\. Do not try another way/],
    [words("Action canceled. The user declined the confirmation request."), /declined/],
    [() => googleError(400), /error \(400/],
    [() => googleError(429, "RATE_LIMIT_EXCEEDED"), /quota/],
    [(id) => ({ status: 400, body: { id, error: { code: -32021, message: "sekrit" } } }), /cannot show/],
    [(id) => ({ body: { id, error: { code: -32602, message: "sekrit" } } }), /-32602/],
  ];
  for (const [reply, message] of cases) {
    gmail.calls = [];
    gmail.reply = (call) => reply(call.id);
    answers.push("y");
    const error = await failure(send());
    assert.match(error.message, message);
    assert.match(error.message, /[^.]\. Nothing was sent$/);
    assert.doesNotMatch(error.message, /NOT KNOWN/);
    assert.equal(gmail.calls.length, 1);
  }
  assertNoSecrets(shown());
});

test("a sign-in that Google ended sends nothing", async (t) => {
  const { gmail, answers, send, signIn } = await start(t);
  signIn.save({ ...CAN_SEND, refreshToken: "withdrawn-sekrit" });
  answers.push("y");
  assert.match((await failure(send())).message, /expired or was withdrawn/);
  assert.equal(gmail.calls.length, 0);
  assert(readFileSync(signIn.path, "utf8").includes(SEND_SCOPE));
});
