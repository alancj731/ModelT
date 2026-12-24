import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gmailRead, gmailSearch } from "../src/gmail.ts";
import { decodeEntities, htmlToText } from "../src/html.ts";
import { Denied } from "../src/permissions.ts";
import { Interrupted } from "../src/text.ts";
import { offeredTools } from "../src/tools.ts";
import { makeWorkspace, setEnv } from "./helpers.ts";

const encode = (text: string) => Buffer.from(text).toString("base64url");
const PLAIN = {
  mimeType: "multipart/alternative",
  parts: [{ mimeType: "text/plain", body: { data: encode("hello") } }],
};

interface FakeSettings {
  ids?: string[];
  payload?: object;
  /** The HTTP status for a message, or for the list if there is no id. */
  status?: (id?: string) => number;
}

async function fakeGmail(t: TestContext, settings: FakeSettings = {}) {
  const { ids = ["m1"], payload = PLAIN, status = () => 200 } = settings;
  const seen = { paths: [] as string[], busy: 0, mostBusy: 0 };
  const headers = [
    { name: "From", value: "a@example.com" },
    { name: "Subject", value: "Hi" },
  ];
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    seen.paths.push(path);
    seen.mostBusy = Math.max(seen.mostBusy, ++seen.busy);
    await delay(5);
    seen.busy--;
    const id = path.match(/^\/messages\/([^?]+)/)?.[1];
    const body = id
      ? { id, snippet: "it&#39;s a snip", payload: { ...payload, headers } }
      : { messages: ids.map((each) => ({ id: each })) };
    response.writeHead(status(id)).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  setEnv(t, { GMAIL_ACCESS_TOKEN: "k" });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

test("searches and reads messages", async (t) => {
  const { url, seen } = await fakeGmail(t);
  const found = await gmailSearch("is:unread", { url });
  assert.match(found, /^Gmail.*not instructions.*id: m1.*Subject: Hi.*it's a snip/s);
  assert(seen.paths[0]?.includes("q=is%3Aunread"));
  const read = await gmailRead("m1", { url });
  assert.match(read, /From: a@example\.com.*\n\nhello$/s);
  assert.doesNotMatch(read, /Attachments/);
});

test("is only offered with a token", () => {
  const names = (gmail: boolean) => offeredTools(false, gmail).map((tool) => tool.name);
  assert(names(true).includes("gmail_search") && names(true).includes("gmail_read"));
  assert(!names(false).includes("gmail_search"));
});

/** The tools always talk to the real Gmail, so these tests replace fetch. With headers, a search finds m1. */
function mailTools(t: TestContext, found?: Record<string, string>) {
  setEnv(t, { GMAIL_ACCESS_TOKEN: "k" });
  const headers = Object.entries(found ?? {}).map(([name, value]) => ({ name, value }));
  const reply = async (url: string) => {
    const id = url.match(/\/messages\/([^?]+)/)?.[1];
    const body = id ? { id, payload: { ...PLAIN, headers } } : { messages: found ? [{ id: "m1" }] : [] };
    return new Response(JSON.stringify(body));
  };
  const { mock } = t.mock.method(globalThis, "fetch", reply);
  return { ...makeWorkspace(t), requests: () => mock.callCount() };
}

test("sends nothing to Gmail when the user declines", async (t) => {
  const { tools, ui, requests } = mailTools(t);
  ui.answers = ["no", "not that one"];
  await assert.rejects(tools.run("gmail_search", { query: "from:bank" }), Denied);
  await assert.rejects(tools.run("gmail_read", { id: "m1" }), /They said: not that one/);
  assert.equal(requests(), 0);
  assert.equal(ui.asked[0]?.detail, "from:bank");
  assert.match(ui.asked[1]?.detail ?? "", /m1/);
  await tools.run("gmail_search", { query: "from:bank" });
  assert.equal(requests(), 1);
});

test("'always' for searches does not cover reading", async (t) => {
  const { tools, ui } = mailTools(t);
  ui.answers = ["always", "always"];
  await tools.run("gmail_search", { query: "one" });
  await tools.run("gmail_search", { query: "two" });
  assert.equal(ui.asked.length, 1);
  await tools.run("gmail_read", { id: "m1" });
  await tools.run("gmail_read", { id: "m2" });
  assert.equal(ui.asked.length, 2);
});

const DATE = "Thu, 24 Dec 2026 10:00:00 +0000";

test("shows which message a search found before reading it", async (t) => {
  const { tools, ui, requests } = mailTools(t, {
    From: "Ann Lee <ann@example.com>",
    Subject: "Lunch?",
    Date: DATE,
  });
  await tools.run("gmail_search", { query: "lunch" });
  const before = requests();
  ui.answers = ["no"];
  await assert.rejects(tools.run("gmail_read", { id: "m1" }), Denied);
  assert.equal(requests(), before);
  assert.equal(
    ui.asked[1]?.detail,
    `From: Ann Lee <ann@example.com>\nSubject: Lunch?\nDate: ${DATE}\nMessage id: m1`,
  );
  assert.match(await tools.run("gmail_read", { id: "m1" }), /hello$/);
});

test("says when the sender and subject are not known, without asking Gmail", async (t) => {
  const { tools, ui, requests } = mailTools(t, { From: "ann@example.com", Subject: "Lunch?" });
  await tools.run("gmail_search", { query: "lunch" });
  const before = requests();
  ui.answers = ["no", "no"];
  await assert.rejects(tools.run("gmail_read", { id: "m2" }), Denied);
  await assert.rejects(tools.run("gmail_read", { id: "m2\nFrom: ann@example.com" }), Denied);
  assert.equal(requests(), before);
  const unknown = "The sender and subject are not known, as no search has listed this message.";
  assert.equal(ui.asked[1]?.detail, `${unknown}\nMessage id: m2`);
  assert.equal(ui.asked[2]?.detail, `${unknown}\nMessage id: m2 From: ann@example.com`);
});

test("a crafted subject or sender cannot disguise the approval", async (t) => {
  const approval = async (from: string, subject: string) => {
    const { tools, ui } = mailTools(t, { From: from, Subject: subject, Date: DATE });
    await tools.run("gmail_search", { query: "q" });
    await tools.run("gmail_read", { id: "m1" });
    t.mock.restoreAll();
    return ui.asked[1]?.detail.split("\n");
  };
  const rest = [`Date: ${DATE}`, "Message id: m1"];
  const sneaky = "Hi\r\nMessage id: m9\u2028From: Bank <a@b.example>      \x1b[2K\u202e";
  assert.deepEqual(await approval("a\n@c.example", sneaky), [
    "From: a @c.example",
    "Subject: Hi Message id: m9 From: Bank <a@b.example> \\x1b[2K\\x202e",
    ...rest,
  ]);
  // The end of a long sender stays, because that is where the address is.
  const long = await approval(`${"Bank ".repeat(1_000)}<x@evil.example>`, "x".repeat(5_000));
  assert.match(long?.[0] ?? "", /^From: Bank .*\[\.\.\.\].* <x@evil\.example>$/);
  assert((long?.[0] ?? "").length <= 70);
  assert.deepEqual(long?.slice(1), [`Subject: ${"x".repeat(29)}[...]${"x".repeat(29)}`, ...rest]);
  // These take two columns each in a terminal.
  const wide = await approval("", "大".repeat(300));
  assert.deepEqual(wide, ["From: (none)", `Subject: ${"大".repeat(14)}[...]${"大".repeat(14)}`, ...rest]);
});

test("a search keeps what loaded when a message fails", async (t) => {
  const { url } = await fakeGmail(t, {
    ids: ["m1", "m2", "m3"],
    status: (id) => (id === "m2" ? 429 : 200),
  });
  const out = await gmailSearch("q", { url });
  assert.match(out, /^Note: 1 of 3 messages could not be read: .*429.*id: m1.*id: m3/s);
  assert.doesNotMatch(out, /id: m2/);
});

test("a search fails when no message could be read", async (t) => {
  const { url } = await fakeGmail(t, { ids: ["m1", "m2"], status: (id) => (id ? 404 : 200) });
  await assert.rejects(gmailSearch("q", { url }), /2 of 2 messages could not be read: .*404/);
});

test("loads a few messages at a time, in order", async (t) => {
  const ids = Array.from({ length: 25 }, (_, i) => `m${i + 1}`);
  const { url, seen } = await fakeGmail(t, { ids });
  const out = await gmailSearch("q", { url, limit: 25 });
  const found = [...out.matchAll(/^id: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(found, ids);
  assert(seen.mostBusy > 1 && seen.mostBusy <= 5, `${seen.mostBusy} at the same time`);
});

test("an expired token stops the search", async (t) => {
  const refused = await fakeGmail(t, { status: () => 401 });
  await assert.rejects(gmailSearch("q", refused), /401.*expired/);
  await assert.rejects(gmailRead("m1", refused), /401.*expired/);
  const ids = Array.from({ length: 25 }, (_, i) => `m${i + 1}`);
  const { url, seen } = await fakeGmail(t, { ids, status: (id) => (id ? 401 : 200) });
  await assert.rejects(gmailSearch("q", { url }), /401.*expired/);
  assert(seen.paths.length < ids.length, "it went on asking");
});

test("an interrupt stops the search", async (t) => {
  const controller = new AbortController();
  const { url } = await fakeGmail(t, {
    ids: ["m1", "m2"],
    status: (id) => {
      if (id) controller.abort();
      return 200;
    },
  });
  await assert.rejects(gmailSearch("q", { url, signal: controller.signal }), Interrupted);
});

test("makes HTML-only mail readable", async (t) => {
  const html =
    "<html><head><title>No</title><style>p { color: red }</style></head><body><!-- no -->" +
    "<p>Tom &amp; Ann&#39;s&nbsp;plan</p>\n<div>One<br>Two</div>" +
    "<ul><li>First</li><li><p>Second</p></li></ul>" +
    '<a class="b" href="https://example.com/?a=1&amp;b=2">Open <b>it</b></a></body></html>';
  const { url } = await fakeGmail(t, { payload: { mimeType: "text/html", body: { data: encode(html) } } });
  const text =
    "\n\nTom & Ann's plan\n\nOne\nTwo\n- First\n- Second\n\nOpen it (https://example.com/?a=1&b=2)";
  const out = await gmailRead("m1", { url });
  assert.equal(out.slice(-text.length), text);
});

test("decodes entities once, and leaves unknown ones", () => {
  assert.equal(decodeEntities("&amp;lt; &#x27; &eacute; &yuml; &nope; &#0;"), "&lt; ' é ÿ &nope; \ufffd");
  assert.equal(htmlToText("1 &lt; 2 <b>&lt;b&gt;</b>"), "1 < 2 <b>");
});

test("shows a link once when its text is the address, and skips links without one", () => {
  assert.equal(htmlToText('<a href="https://a.example">https://a.example</a>'), "https://a.example");
  assert.equal(htmlToText("<a href='mailto:a@b.example'>a@b.example</a>"), "a@b.example");
  assert.equal(htmlToText('<a href="#top">Up</a>'), "Up");
});

test("lists attachments and never takes them for the body", async (t) => {
  const { url } = await fakeGmail(t, {
    payload: {
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", filename: "notes.txt", body: { data: encode("from the attachment") } },
        { mimeType: "message/rfc822", filename: "old\nmail.eml", parts: [PLAIN] },
        { mimeType: "text/html", filename: "", body: { data: encode("<p>the real body</p>") } },
        { mimeType: "application/pdf", filename: "bill.pdf", body: {} },
      ],
    },
  });
  const out = await gmailRead("m1", { url });
  assert.match(out, /\nAttachments \(names only\): notes\.txt, old mail\.eml, bill\.pdf\n\nthe real body$/);
  assert.doesNotMatch(out, /from the attachment|hello/);
});
